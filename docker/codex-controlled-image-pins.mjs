import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const DIRECTORY = "/opt/ci-agent";
const PACKAGE = "/pnpm/global/5/node_modules/@openai/codex";
const HELPERS = Object.freeze({
  bridgeModuleHash: "codex-controlled-bridge.mjs",
  censusModuleHash: "codex-controlled-quiescence.mjs",
  environmentModuleHash: "codex-controlled-environment.mjs",
  executeModuleHash: "ax-execute.mjs",
});
const TARGETS = Object.freeze({
  amd64: { triple: "x86_64-unknown-linux-musl", package: "@openai/codex-linux-x64", machine: 62 },
  arm64: { triple: "aarch64-unknown-linux-musl", package: "@openai/codex-linux-arm64", machine: 183 },
});
function fail(code) { throw new Error(code); }
function target(arch) { return TARGETS[arch] ?? fail("unsupported_image_architecture"); }
function inside(directory, filename) { return filename.startsWith(`${directory}/`); }

/** Hash an opened canonical file, not a CLI wrapper or a census observation.
 * The file is never executed. A changed inode/content invalidates the build. */
function identity(filename, arch) {
  if (typeof filename !== "string" || !path.isAbsolute(filename) || filename.includes("\0")) fail("invalid_image_file");
  const canonical = fs.realpathSync(filename);
  const fd = fs.openSync(canonical, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size < 1 || (arch ? !(before.mode & 0o111) : before.size > 1024 * 1024)) fail("invalid_image_file");
    if (arch) {
      const header = Buffer.alloc(64), count = fs.readSync(fd, header, 0, header.length, 0);
      if (count !== 64 || header.subarray(0, 4).toString("hex") !== "7f454c46" || header[4] !== 2 || header[5] !== 1 || header[6] !== 1
        || ![2, 3].includes(header.readUInt16LE(16)) || header.readUInt16LE(18) !== target(arch).machine || header.readUInt32LE(20) !== 1) fail("native_elf_required");
    }
    const digest = createHash("sha256"), buffer = Buffer.alloc(1024 * 1024);
    let offset = 0, count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, offset))) { digest.update(buffer.subarray(0, count)); offset += count; }
    const after = fs.fstatSync(fd), current = fs.lstatSync(canonical);
    if (offset !== before.size || [after, current].some(info => info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size
      || info.mtimeMs !== before.mtimeMs || info.ctimeMs !== before.ctimeMs)) fail("image_file_changed");
    return Object.freeze({ path: canonical, sha256: digest.digest("hex") });
  } finally { fs.closeSync(fd); }
}

/** Mirrors Codex's bounded package/vendor layout. PATH, shell wrappers and
 * arbitrary executable discovery cannot supply controlled native authority. */
export function resolveCodexControlledNative(packageDirectory, arch) {
  const specification = target(arch), directory = fs.realpathSync(packageDirectory);
  const metadata = fs.readFileSync(path.join(directory, "package.json"));
  if (metadata.length > 64 * 1024 || JSON.parse(metadata).name !== "@openai/codex") fail("invalid_codex_package");
  const roots = [directory];
  try {
    const require = createRequire(path.join(directory, "package.json"));
    roots.push(fs.realpathSync(path.dirname(require.resolve(`${specification.package}/package.json`))));
  } catch (error) {
    if (!["MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"].includes(error.code)) throw error;
  }
  const candidates = new Set();
  for (const root of roots) {
    // Published Codex packages use either the legacy codex/codex leaf or the
    // current bin/codex leaf. Both stay under the fixed platform vendor root.
    const filenames = ["codex", "bin"].map(leaf => path.join(root, "vendor", specification.triple, leaf, "codex"));
    for (const filename of filenames) {
      let canonical;
      try { canonical = fs.realpathSync(filename); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
      if (!inside(root, canonical)) fail("native_outside_package");
      if (!filenames.includes(canonical)) fail("native_unexpected_layout");
      candidates.add(canonical);
    }
  }
  if (candidates.size !== 1) fail(candidates.size ? "ambiguous_native_binary" : "native_binary_missing");
  const filename = [...candidates][0];
  identity(filename, arch);
  return filename;
}

/** Build-time content evidence only. Trusted backend creation must separately
 * bind this manifest to an immutable image and exclusive sandbox receipt. */
export function createCodexControlledImagePins(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some(key => !["backend", "platform", "arch", "codexPath", "codeModeHostPath", "nodePath", "guestPath", "gitPath", "sttyPath", "helperDirectory", "pairedSession"].includes(key))) fail("invalid_image_scope");
  const { backend, arch, codexPath, codeModeHostPath, nodePath, guestPath, helperDirectory } = input;
  if (!["ax", "docker"].includes(backend) || input.platform !== "linux" || (backend === "ax" ? !guestPath : guestPath !== undefined)) fail("invalid_image_scope");
  target(arch);
  const directory = fs.realpathSync(helperDirectory), helpers = {};
  for (const [field, name] of Object.entries(HELPERS)) {
    const value = identity(path.join(directory, name));
    if (!inside(directory, value.path)) fail("helper_outside_image_directory");
    helpers[field] = value.sha256;
  }
  if (input.gitPath && !inside(directory, identity(path.join(directory, "ax-workspace.mjs")).path)) fail("helper_outside_image_directory");
  if (input.sttyPath && (backend !== "ax" || !inside(directory, identity(path.join(directory, "ax-session-pty.mjs")).path))) fail("invalid_session_pty_image_scope");
  const pairedPins = {};
  if (input.pairedSession !== undefined) {
    if (backend !== "ax" || input.pairedSession !== true) fail("invalid_paired_session_image_scope");
    for (const [field, name] of [["sessionAppServer", "ax-codex-session-server.mjs"], ["sessionExecutorRelay", "ax-codex-session-relay.mjs"]]) {
      const value = identity(path.join(directory, name));
      if (!inside(directory, value.path)) fail("helper_outside_image_directory");
      pairedPins[field] = value.sha256;
    }
  }
  const codex = identity(codexPath, arch);
  // Codex keeps this resident tool host next to its native binary; the
  // controlled census accepts it only as the native's child with this hash.
  const codeModeHost = codeModeHostPath === undefined ? undefined : identity(codeModeHostPath, arch);
  if (codeModeHost && codeModeHost.path !== path.join(path.dirname(codex.path), "codex-code-mode-host")) fail("code_mode_host_outside_native_directory");
  return Object.freeze({ version: 1, backend, platform: "linux", arch, ...pairedPins, executables: Object.freeze({
    codex, ...(codeModeHost ? { codeModeHost } : {}), node: identity(nodePath, arch), ...(backend === "ax" ? { guest: identity(guestPath, arch) } : {}),
  }), helpers: Object.freeze(helpers), ...(input.gitPath ? { gitProof: Object.freeze({
    workspaceModuleHash: identity(path.join(directory, "ax-workspace.mjs")).sha256,
    gitExecutableHash: identity(input.gitPath, arch).sha256,
  }) } : {}), ...(input.sttyPath ? { sessionPty: Object.freeze({
    moduleHash: identity(path.join(directory, "ax-session-pty.mjs")).sha256,
    sttyHash: identity(input.sttyPath, arch).sha256,
  }) } : {}) });
}

export function writeCodexControlledImagePins(filename, manifest) {
  const directory = fs.realpathSync(path.dirname(filename));
  if (path.join(directory, path.basename(filename)) !== filename) fail("invalid_manifest_path");
  try { if (!fs.lstatSync(filename).isFile()) fail("unsafe_manifest_file"); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const temporary = path.join(directory, `.controlled-image-pins-${process.pid}.tmp`);
  const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(manifest) + "\n"); fs.fchmodSync(fd, 0o444); fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, filename);
  const parent = fs.openSync(directory, fs.constants.O_RDONLY);
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== "--backend" || process.platform !== "linux") fail("invalid_image_pins_command");
    const arch = ({ x64: "amd64", arm64: "arm64" })[process.arch];
    const backend = process.argv[3];
    const codexPath = resolveCodexControlledNative(PACKAGE, arch), codeModeHostPath = path.join(path.dirname(codexPath), "codex-code-mode-host");
    const manifest = createCodexControlledImagePins({ backend, platform: "linux", arch,
      codexPath, ...(fs.existsSync(codeModeHostPath) ? { codeModeHostPath } : {}), nodePath: process.execPath,
      ...(backend === "ax" ? { guestPath: "/usr/local/bin/ax-task-runner", gitPath: "/usr/bin/git", sttyPath: "/usr/bin/stty", pairedSession: true } : {}), helperDirectory: DIRECTORY });
    writeCodexControlledImagePins(path.join(DIRECTORY, "codex-controlled-image-pins.json"), manifest);
  } catch (error) {
    // Image metadata carries no auth; errors still avoid echoing file contents.
    process.stderr.write(`controlled_image_pins_failed: ${error.code ?? error.message}\n`); process.exitCode = 1;
  }
}
