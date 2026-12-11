import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

const module = await import(new URL("../docker/codex-controlled-image-pins.mjs", import.meta.url).href);
const roots = new Set<string>();
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const helperNames = ["codex-controlled-bridge.mjs", "codex-controlled-quiescence.mjs", "codex-controlled-environment.mjs", "ax-execute.mjs"];
// Synthetic ELF fixtures exercise file identity/header checks. They are never
// executed and do not prove an image build, actual Codex or Linux isolation.
function elf(machine = 62, marker = "synthetic-only") {
  const bytes = Buffer.alloc(96); bytes.write("7f454c46", 0, "hex"); bytes[4] = 2; bytes[5] = 1; bytes[6] = 1;
  bytes.writeUInt16LE(3, 16); bytes.writeUInt16LE(machine, 18); bytes.writeUInt32LE(1, 20); bytes.write(marker, 64);
  return bytes;
}
function fixture(arch: "amd64" | "arm64" = "amd64") {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "controlled-image-pins-")); roots.add(root);
  fs.chmodSync(root, 0o700);
  const write = (filename: string, content: string | Buffer, mode = 0o644) => {
    fs.mkdirSync(path.dirname(filename), { recursive: true }); fs.writeFileSync(filename, content, { mode }); return filename;
  };
  const directory = path.join(root, "helpers"), machine = arch === "amd64" ? 62 : 183;
  for (const name of helperNames) write(path.join(directory, name), `// synthetic asset: ${name}\n`);
  const codex = write(path.join(root, "codex"), elf(machine, "synthetic-codex"), 0o755);
  const node = write(path.join(root, "node"), elf(machine, "synthetic-node22"), 0o755);
  const guest = write(path.join(root, "guest"), elf(machine, "synthetic-ax-guest"), 0o755);
  const input = { backend: "docker", platform: "linux", arch, codexPath: codex, nodePath: node, helperDirectory: directory };
  const packageDirectory = path.join(root, "node_modules/@openai/codex");
  write(path.join(packageDirectory, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.160.0" }));
  const triple = arch === "amd64" ? "x86_64-unknown-linux-musl" : "aarch64-unknown-linux-musl";
  const vendor = (directory: string, leaf = "codex/codex") => path.join(directory, "vendor", triple, leaf);
  return { root, write, input, codex, node, guest, packageDirectory, vendor };
}
afterEach(() => { for (const root of roots) { fs.rmSync(root, { recursive: true, force: true }); roots.delete(root); } });

describe("controlled image content pins", () => {
  it("pins Codex's code-mode host only from the native binary's own directory", () => {
    const f = fixture(), host = f.write(path.join(f.root, "codex-code-mode-host"), elf(62, "synthetic-code-mode-host"), 0o755);
    const pinned = module.createCodexControlledImagePins({ ...f.input, codeModeHostPath: host });
    expect(pinned.executables.codeModeHost).toEqual({ path: host, sha256: sha(fs.readFileSync(host)) });
    expect(module.createCodexControlledImagePins(f.input).executables).not.toHaveProperty("codeModeHost");
    const elsewhere = f.write(path.join(f.root, "other", "codex-code-mode-host"), elf(62, "synthetic-code-mode-host"), 0o755);
    expect(() => module.createCodexControlledImagePins({ ...f.input, codeModeHostPath: elsewhere })).toThrow("code_mode_host_outside_native_directory");
    const script = f.write(path.join(f.root, "renamed", "codex-code-mode-host"), "#!/bin/sh\n", 0o755);
    expect(() => module.createCodexControlledImagePins({ ...f.input, codeModeHostPath: script })).toThrow("native_elf_required");
  });
  it("pins optional AX Session PTY helper and stty without changing Docker manifests", () => {
    const f = fixture(), helper = f.write(path.join(f.input.helperDirectory, "ax-session-pty.mjs"), "// readonly bind and held-FD resize\n");
    const stty = f.write(path.join(f.root, "stty"), elf(62, "synthetic-stty"), 0o755);
    const ax = module.createCodexControlledImagePins({ ...f.input, backend: "ax", guestPath: f.guest, sttyPath: stty });
    expect(ax.sessionPty).toEqual({ moduleHash: sha(fs.readFileSync(helper)), sttyHash: sha(fs.readFileSync(stty)) });
    expect(module.createCodexControlledImagePins(f.input)).not.toHaveProperty("sessionPty");
    expect(() => module.createCodexControlledImagePins({ ...f.input, sttyPath: stty })).toThrow("invalid_session_pty_image_scope");
  });
  it("pins both paired helpers inside the AX image directory", () => {
    const f = fixture();
    const appServer = f.write(path.join(f.input.helperDirectory, "ax-codex-session-server.mjs"), "// synthetic app-server\n");
    const relay = f.write(path.join(f.input.helperDirectory, "ax-codex-session-relay.mjs"), "// synthetic relay\n");
    const input = { ...f.input, backend: "ax", guestPath: f.guest, pairedSession: true };
    expect(module.createCodexControlledImagePins(input)).toMatchObject({
      sessionAppServer: sha(fs.readFileSync(appServer)), sessionExecutorRelay: sha(fs.readFileSync(relay)),
    });
    expect(module.createCodexControlledImagePins(f.input)).not.toHaveProperty("sessionAppServer");
    fs.unlinkSync(relay);
    fs.symlinkSync(f.codex, relay);
    expect(() => module.createCodexControlledImagePins(input)).toThrow("helper_outside_image_directory");
  });
  it("freezes optional Git proof content at image build time without changing legacy manifests", () => {
    const f = fixture(), workspace = f.write(path.join(f.input.helperDirectory, "ax-workspace.mjs"), "// trusted readonly Git helper\n");
    const git = f.write(path.join(f.root, "git"), elf(62, "synthetic-git"), 0o755);
    const result = module.createCodexControlledImagePins({ ...f.input, backend: "ax", guestPath: f.guest, gitPath: git });
    expect(result.gitProof).toEqual({ workspaceModuleHash: sha(fs.readFileSync(workspace)), gitExecutableHash: sha(fs.readFileSync(git)) });
    expect(module.createCodexControlledImagePins(f.input)).not.toHaveProperty("gitProof");
    fs.unlinkSync(workspace); fs.symlinkSync(f.codex, workspace);
    expect(() => module.createCodexControlledImagePins({ ...f.input, backend: "ax", guestPath: f.guest, gitPath: git })).toThrow("helper_outside_image_directory");
  });
  it.each(["amd64", "arm64"] as const)("hashes the actual %s canonical ELF bytes and all four fixed helper files", arch => {
    const f = fixture(arch), alias = path.join(f.root, "codex-alias"); fs.symlinkSync(f.codex, alias);
    const result = module.createCodexControlledImagePins({ ...f.input, codexPath: alias });
    expect(Object.keys(result).sort()).toEqual(["version", "backend", "platform", "arch", "executables", "helpers"].sort());
    expect(result).toMatchObject({ version: 1, backend: "docker", platform: "linux", arch });
    expect(result.executables).toEqual({ codex: { path: f.codex, sha256: sha(fs.readFileSync(f.codex)) }, node: { path: f.node, sha256: sha(fs.readFileSync(f.node)) } });
    expect(result.helpers).toEqual(Object.fromEntries(["bridgeModuleHash", "censusModuleHash", "environmentModuleHash", "executeModuleHash"]
      .map((key, index) => [key, sha(fs.readFileSync(path.join(f.input.helperDirectory, helperNames[index]!)))])));
    expect(result).not.toHaveProperty("isolationReceiptHash"); expect(result).not.toHaveProperty("capabilities");
  });
  it("recomputes AX Node and Guest pins after extending a Docker CLI image", () => {
    const f = fixture(), docker = module.createCodexControlledImagePins(f.input);
    f.write(f.node, elf(62, "synthetic-node24"), 0o755);
    const ax = module.createCodexControlledImagePins({ ...f.input, backend: "ax", guestPath: f.guest });
    expect(ax.executables.node.sha256).not.toBe(docker.executables.node.sha256);
    expect(ax.executables.guest).toEqual({ path: f.guest, sha256: sha(fs.readFileSync(f.guest)) });
    expect(ax.executables.codex).toEqual(docker.executables.codex); expect(ax.helpers).toEqual(docker.helpers);
    expect(() => module.createCodexControlledImagePins({ ...f.input, backend: "ax" })).toThrow("invalid_image_scope");
    expect(() => module.createCodexControlledImagePins({ ...f.input, guestPath: f.guest })).toThrow("invalid_image_scope");
  });
  it.each(["wrapper", "wrong-machine", "not-executable", "truncated"])("rejects %s in place of actual native ELF", kind => {
    const f = fixture();
    if (kind === "wrapper") f.write(f.codex, "#!/bin/sh\nexec /pnpm/codex\n", 0o755);
    if (kind === "wrong-machine") f.write(f.codex, elf(183), 0o755);
    if (kind === "not-executable") fs.chmodSync(f.codex, 0o644);
    if (kind === "truncated") f.write(f.codex, elf().subarray(0, 20), 0o755);
    expect(() => module.createCodexControlledImagePins(f.input)).toThrow();
  });
  it("resolves both pinned embedded vendor and optional native package layouts without PATH or launching wrappers", () => {
    const old = fixture(); old.write(old.vendor(old.packageDirectory), elf(), 0o755);
    expect(module.resolveCodexControlledNative(old.packageDirectory, "amd64")).toBe(old.vendor(old.packageDirectory));
    const current = fixture(), optional = path.join(current.root, "node_modules/@openai/codex-linux-x64");
    // npm alias packages may preserve the upstream package's metadata name.
    current.write(path.join(optional, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.160.0-linux-x64" }));
    current.write(current.vendor(optional), elf(), 0o755);
    expect(module.resolveCodexControlledNative(current.packageDirectory, "amd64")).toBe(current.vendor(optional));
  });
  it.each(["amd64", "arm64"] as const)("resolves the official Codex 0.161.0 %s bin/codex optional package layout", arch => {
    const f = fixture(arch), suffix = arch === "amd64" ? "x64" : "arm64";
    f.write(path.join(f.packageDirectory, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.161.0" }));
    const optional = path.join(f.root, `node_modules/@openai/codex-linux-${suffix}`);
    f.write(path.join(optional, "package.json"), JSON.stringify({ name: "@openai/codex", version: `0.161.0-linux-${suffix}` }));
    const native = f.vendor(optional, "bin/codex"); f.write(native, elf(arch === "amd64" ? 62 : 183), 0o755);
    expect(module.resolveCodexControlledNative(f.packageDirectory, arch)).toBe(native);
    expect(module.createCodexControlledImagePins({ ...f.input, codexPath: native }).executables.codex)
      .toEqual({ path: native, sha256: sha(fs.readFileSync(native)) });
  });
  it("resolves the current embedded bin/codex layout and deduplicates a legacy alias to the same fixed leaf", () => {
    const f = fixture(), native = f.vendor(f.packageDirectory, "bin/codex"); f.write(native, elf(), 0o755);
    expect(module.resolveCodexControlledNative(f.packageDirectory, "amd64")).toBe(native);
    fs.mkdirSync(path.dirname(f.vendor(f.packageDirectory)), { recursive: true });
    fs.symlinkSync(native, f.vendor(f.packageDirectory));
    expect(module.resolveCodexControlledNative(f.packageDirectory, "amd64")).toBe(native);
  });
  it.each(["wrapper", "escape", "internal-indirection", "ambiguous", "unrecognized-leaf"])("rejects a malicious current native layout: %s", kind => {
    const f = fixture(), native = f.vendor(f.packageDirectory, "bin/codex");
    fs.mkdirSync(path.dirname(native), { recursive: true });
    if (kind === "wrapper") f.write(native, "#!/bin/sh\nexec codex\n", 0o755);
    if (kind === "escape") fs.symlinkSync(f.codex, native);
    if (kind === "internal-indirection") {
      const arbitrary = f.write(path.join(f.packageDirectory, "other/codex"), elf(), 0o755); fs.symlinkSync(arbitrary, native);
    }
    if (kind === "ambiguous") { f.write(native, elf(), 0o755); f.write(f.vendor(f.packageDirectory), elf(), 0o755); }
    if (kind === "unrecognized-leaf") f.write(f.vendor(f.packageDirectory, "other/codex"), elf(), 0o755);
    const error = { wrapper: "native_elf_required", escape: "native_outside_package", "internal-indirection": "native_unexpected_layout",
      ambiguous: "ambiguous_native_binary", "unrecognized-leaf": "native_binary_missing" }[kind];
    expect(() => module.resolveCodexControlledNative(f.packageDirectory, "amd64")).toThrow(error);
  });
  it("fails closed for missing/ambiguous native package files and vendor escape", () => {
    const f = fixture(); expect(() => module.resolveCodexControlledNative(f.packageDirectory, "amd64")).toThrow("native_binary_missing");
    const optional = path.join(f.root, "node_modules/@openai/codex-linux-x64");
    f.write(path.join(optional, "package.json"), JSON.stringify({ name: "@openai/codex-linux-x64" }));
    f.write(f.vendor(optional), elf(), 0o755); f.write(f.vendor(f.packageDirectory), elf(), 0o755);
    expect(() => module.resolveCodexControlledNative(f.packageDirectory, "amd64")).toThrow("ambiguous_native_binary");
    fs.unlinkSync(f.vendor(f.packageDirectory)); fs.unlinkSync(f.vendor(optional));
    fs.symlinkSync(f.codex, f.vendor(f.packageDirectory));
    expect(() => module.resolveCodexControlledNative(f.packageDirectory, "amd64")).toThrow("native_outside_package");
  });
  it("rejects missing or escaped helpers rather than inheriting stale pins", () => {
    const f = fixture(), filename = path.join(f.input.helperDirectory, helperNames[0]!);
    fs.unlinkSync(filename); expect(() => module.createCodexControlledImagePins(f.input)).toThrow();
    fs.symlinkSync(f.codex, filename); expect(() => module.createCodexControlledImagePins(f.input)).toThrow("helper_outside_image_directory");
  });
  it("writes deterministic readable metadata atomically and replaces inherited Docker pins with actual AX pins", () => {
    const f = fixture(), filename = path.join(f.root, "codex-controlled-image-pins.json"), docker = module.createCodexControlledImagePins(f.input);
    module.writeCodexControlledImagePins(filename, docker);
    expect(fs.statSync(filename).mode & 0o777).toBe(0o444);
    expect(JSON.parse(fs.readFileSync(filename, "utf8"))).toEqual(docker);
    const ax = module.createCodexControlledImagePins({ ...f.input, backend: "ax", guestPath: f.guest });
    module.writeCodexControlledImagePins(filename, ax);
    expect(JSON.parse(fs.readFileSync(filename, "utf8"))).toEqual(ax);
    expect(fs.readdirSync(f.root).filter(name => name.endsWith(".tmp"))).toEqual([]);
    fs.unlinkSync(filename); fs.symlinkSync(f.codex, filename);
    expect(() => module.writeCodexControlledImagePins(filename, docker)).toThrow("unsafe_manifest_file");
    fs.unlinkSync(filename); fs.symlinkSync(path.join(f.root, "missing-target"), filename);
    expect(() => module.writeCodexControlledImagePins(filename, docker)).toThrow("unsafe_manifest_file");
  });
});

describe("controlled helper image packaging", () => {
  it("preserves the default Compose entrypoint while generating native content pins after CLI installation", () => {
    const dockerfile = fs.readFileSync(new URL("../docker/runner.Dockerfile", import.meta.url), "utf8");
    for (const name of [...helperNames, "codex-controlled-image-pins.mjs"]) expect(dockerfile).toContain(`docker/${name}`);
    // ax-execute loads these fixed siblings even when SOCKS/history is absent.
    const execute = fs.readFileSync(new URL("../docker/ax-execute.mjs", import.meta.url), "utf8");
    for (const match of execute.matchAll(/from "\.\/(.+\.mjs)"/g)) expect(dockerfile).toContain(`docker/${match[1]}`);
    expect(dockerfile.indexOf("--backend docker")).toBeGreaterThan(dockerfile.indexOf("@openai/codex@${CODEX_CLI_VERSION}"));
    const runner = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    expect(runner).toMatch(/^\nFROM [^\n]+ AS runner\n/);
    expect(runner.match(/^ENTRYPOINT .+$/gm)).toEqual(['ENTRYPOINT ["/usr/local/bin/ci-agent-runner-entrypoint"]']);
    expect(runner.match(/^CMD .+$/gm)).toEqual(['CMD ["sleep", "infinity"]']);
  });
  it("packages server imported MJS and declarations under the exact /app/docker relative import directory", () => {
    const dockerfile = fs.readFileSync(new URL("../docker/server.Dockerfile", import.meta.url), "utf8");
    for (const name of ["codex-controlled-environment.mjs", "codex-controlled-environment.d.mts", "codex-controlled-quiescence.mjs", "codex-controlled-quiescence.d.mts"])
      expect(dockerfile).toContain(`docker/${name}`);
    expect(dockerfile).toContain("/app/docker/");
    expect(dockerfile.match(/^CMD .+$/gm)).toEqual(['CMD ["pnpm", "--filter", "@ci-agent/server", "start"]']);
  });
});
