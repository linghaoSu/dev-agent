import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { buildBundledCodeIndex } from "./ci-agent-code-index.mjs";
import { SYMBOL_SCAN_INDEX_MAX_CLEAR_BYTES } from "./dependency-go-refs.ts";

async function removeSymlinks(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isSymbolicLink()) await unlink(file);
    else if (entry.isDirectory() && entry.name !== ".git") await removeSymlinks(file);
  }
}

const [directory, output] = process.argv.slice(2);
await removeSymlinks(directory);
const summary = buildBundledCodeIndex({ dir: directory, out: output, fallbackTypescript: "/opt/ci-agent-hover" });
if (!summary.ok || summary.stats.bytes > SYMBOL_SCAN_INDEX_MAX_CLEAR_BYTES) process.exitCode = 1;
