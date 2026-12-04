#!/usr/bin/env node
// Bundle fake-codex + scenarios.mjs into ONE self-contained executable.
//
// Why: the e2e server bind-mounts a SINGLE file into the runner container
// (apps/server/src/runner-options.ts optionalMount(codexExecutableHost,
// codexExecutable)), so fake-codex's `import ... from "./scenarios.mjs"`
// cannot resolve inside the container — node exits 1 before main() and every
// task ends BLOCKED_AUTH ("codex auth check failed with exit code 1").
//
// The bundle inlines scenarios.mjs (with `export ` prefixes stripped) in
// place of the import block. Run by CI before rsyncing tests/ to the e2e
// host; deploy/e2e.env.mock points CODEX_EXECUTABLE_HOST at the output.
//
// Usage: node scripts/e2e-bundle-fake-codex.mjs [outputPath]

import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = path.join(rootDir, "tests/e2e/fixtures/fake-agent");
const sourcePath = path.join(fixtureDir, "fake-codex");
const scenariosPath = path.join(fixtureDir, "scenarios.mjs");
const outputPath = process.argv[2] ?? path.join(fixtureDir, "fake-codex-bundled");

const source = readFileSync(sourcePath, "utf8");
const scenarios = readFileSync(scenariosPath, "utf8");

const importPattern = /import\s*\{[^}]*\}\s*from\s*["']\.\/scenarios\.mjs["'];?/;
if (!importPattern.test(source)) {
  console.error(`bundle: could not find the scenarios.mjs import block in ${sourcePath}`);
  process.exit(1);
}

const inlined = scenarios
  .split("\n")
  .map((line) => line.replace(/^export\s+(const|let|var|function|class)\s/, "$1 "))
  .join("\n");

const bundled = source.replace(
  importPattern,
  `// --- inlined from scenarios.mjs by scripts/e2e-bundle-fake-codex.mjs ---\n${inlined}\n// --- end of inlined scenarios.mjs ---`,
);

writeFileSync(outputPath, bundled, "utf8");
chmodSync(outputPath, 0o755);

// Self-check: the bundle must at minimum pass the auth-check contract
// (`login status` exits 0) standalone, with no sibling files.
try {
  execFileSync(process.execPath, [outputPath, "login", "status"], { stdio: "pipe" });
} catch (error) {
  console.error(`bundle self-check failed: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

console.log(`bundled fake-codex written to ${outputPath}`);
