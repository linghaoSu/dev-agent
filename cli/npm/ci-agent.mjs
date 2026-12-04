#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const target = { "darwin/arm64": "darwin_arm64", "darwin/x64": "darwin_amd64", "linux/x64": "linux_amd64", "linux/arm64": "linux_arm64" }[`${process.platform}/${process.arch}`];
if (!target) {
  console.error("ci-agent: supported platforms are macOS and Linux on arm64 and x64.");
  process.exit(1);
}
try {
  const manifest = JSON.parse(readFileSync(path.join(root, "integrity.json"), "utf8"));
  const entry = manifest.targets[target];
  const executable = path.join(root, "bin", target, "ci-agent");
  const info = lstatSync(executable);
  if (manifest.version !== JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version ||
      !entry || !info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size !== entry.bytes ||
      realpathSync(executable) !== executable || info.size > 32 * 1024 * 1024 ||
      createHash("sha256").update(readFileSync(executable)).digest("hex") !== entry.sha256) {
    throw new Error("invalid packaged binary");
  }
  // The wrapper neither reads input nor intercepts output or grants. The native
  // client retains all watch/control semantics and handles terminal signals.
  const child = spawn(executable, process.argv.slice(2), { stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => { if (child.exitCode === null && child.signalCode === null) child.kill(signal); });
  }
  child.once("error", () => { console.error("ci-agent: cannot start the packaged binary."); process.exitCode = 1; });
  child.once("close", (code, signal) => {
    process.exitCode = code ?? ({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal] ?? 1);
  });
} catch {
  console.error("ci-agent: packaged binary verification failed; reinstall this exact package version.");
  process.exitCode = 1;
}
