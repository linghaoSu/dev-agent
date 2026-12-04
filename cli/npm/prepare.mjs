#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2), values = {};
for (let i = 0; i < args.length; i += 2) {
  if (!["--scope", "--version", "--release-dir"].includes(args[i]) || !args[i + 1] || values[args[i]]) throw new Error("Usage: node prepare.mjs --scope <npm-user> --version <version> --release-dir <built release>");
  values[args[i]] = args[i + 1];
}
const scope = values["--scope"], version = values["--version"];
if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(scope ?? "") || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(version ?? "") || version.length > 64 || !values["--release-dir"]) throw new Error("Invalid npm scope, release version, or release directory");
const here = path.dirname(fileURLToPath(import.meta.url));
const release = path.resolve(values["--release-dir"]);
const output = path.join(here, "dist", `${scope}-${version}`);
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.mkdirSync(output); // Existing release content is never silently replaced.
const hashes = new Map();
for (const line of fs.readFileSync(path.join(release, "SHA256SUMS"), "utf8").trim().split("\n")) {
  const match = /^([0-9a-f]{64})  ([A-Za-z0-9_.-]+)$/.exec(line);
  if (!match || hashes.has(match[2])) throw new Error("Invalid release checksum manifest");
  hashes.set(match[2], match[1]);
}
const integrity = { version, targets: {} };
for (const target of ["darwin_arm64", "darwin_amd64", "linux_amd64", "linux_arm64"]) {
  const name = `ci-agent_${version}_${target}.tar.gz`, archive = path.join(release, name);
  const bytes = fs.readFileSync(archive);
  if (bytes.length > 32 * 1024 * 1024 || createHash("sha256").update(bytes).digest("hex") !== hashes.get(name)) throw new Error("Release archive checksum mismatch");
  const members = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trim();
  const metadata = execFileSync("tar", ["-tvzf", archive], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();
  if (members !== "ci-agent" || !metadata.startsWith("-") || metadata.includes(" link to ") || metadata.includes(" -> ")) throw new Error("Expected exactly one regular release binary");
  const directory = path.join(output, "bin", target);
  fs.mkdirSync(directory, { recursive: true });
  execFileSync("tar", ["-xzf", archive, "-C", directory]);
  const executable = path.join(directory, "ci-agent"), info = fs.lstatSync(executable);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 32 * 1024 * 1024) throw new Error("Invalid release binary");
  fs.chmodSync(executable, 0o755);
  integrity.targets[target] = { bytes: info.size, sha256: createHash("sha256").update(fs.readFileSync(executable)).digest("hex") };
}
fs.copyFileSync(path.join(here, "ci-agent.mjs"), path.join(output, "bin", "ci-agent.mjs"));
fs.chmodSync(path.join(output, "bin", "ci-agent.mjs"), 0o755);
fs.writeFileSync(path.join(output, "integrity.json"), JSON.stringify(integrity, null, 2) + "\n");
const name = `@${scope}/ci-agent`;
const notices = fs.readFileSync(path.join(here, "..", "THIRD_PARTY_LICENSES.txt"), "utf8");
fs.writeFileSync(path.join(output, "package.json"), JSON.stringify({
  name, version, description: "Standalone CI Agent Session terminal, task watcher and controlled task connection",
  type: "module", bin: { "ci-agent": "bin/ci-agent.mjs" },
  files: ["bin/", "integrity.json", "README.md"], engines: { node: ">=18" },
  os: ["darwin", "linux"], cpu: ["arm64", "x64"], license: "UNLICENSED",
  publishConfig: { access: "public", registry: "https://registry.npmjs.org/" },
}, null, 2) + "\n");
fs.writeFileSync(path.join(output, "README.md"), `# CI Agent command line\n\nRun \`npx ${name}@${version} --help\` or install with \`npm install -g ${name}@${version}\`.\n\nThe package carries independent Go binaries for macOS and Linux on arm64 and x64 (every os/cpu pair the manifest declares). It has no dependencies, postinstall scripts, or runtime downloads. Node.js only starts the packaged binary.\n\n\`ci-agent remote add test https://ci-agent.example.com\` saves an address; \`ci-agent remote use test\` selects it. \`ci-agent attach TASK_ID\` watches an existing task without reading input. \`ci-agent connect TASK_ID\` watches until actual input requests independent control approval. Neither creates a task. A Session command, \`CI_AGENT_SESSION_TOKEN=SESSION_TOKEN ci-agent attach TASK_ID --url WS_URL\` (or \`--token-file FILE\`), connects to the existing writable Session after Ready. Ctrl-] detaches and restores local terminal mode without stopping the process.\n\nBlank input and EOF keep automatic execution running. \`/return\` explicitly returns control; \`/detach\` and Ctrl-C only disconnect. Control requires a supported, enabled server runtime.\n\nConfiguration saves only remote addresses. GitLab and provider secrets stay on the server, and browser grants stay in native-client memory.\n\n## Third-party notices\n\n${notices}\n`);
console.log(JSON.stringify({ name, version, directory: output, targets: integrity.targets, dependencies: 0, lifecycleScripts: 0 }));
