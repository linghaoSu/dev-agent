import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseIndexDependencyScanInput, SYMBOL_SCAN_INDEX_MAX_BYTES, SYMBOL_SCAN_MIXED_MAX_BYTES } from "./dependency-go-refs.ts";
import { analyzeGo, runScanner, sendReceipt } from "./scan.mjs";

const exec = promisify(execFile);
const analysis = process.env.CI_AGENT_SCAN_ANALYSIS;
if (analysis !== "typescript" && analysis !== "mixed") throw new Error("Invalid symbol index analysis");
const failure = ({ targetSha }) => ({ targetSha, analysis, status: "failed" });

await runScanner(
  (input, origin) => parseIndexDependencyScanInput(input, origin, analysis),
  async (input, work, checkout, signal) => {
    const files = analysis === "mixed" ? await analyzeGo(input, work, checkout).catch(() => undefined) : undefined;
    const output = join(work, "index.json.gz");
    const index = await exec(process.execPath, ["--max-old-space-size=3072", "/opt/scan/extract-index.mjs", checkout, output],
      { signal, maxBuffer: 64 * 1024 }).then(() => stat(output)).catch(() => undefined);
    const summary = { targetSha: input.targetSha, analysis, status: "completed", index: "ready", ...(files ? { files } : {}) };
    if (index && index.size > 0 && index.size <= SYMBOL_SCAN_INDEX_MAX_BYTES
      && index.size + Buffer.byteLength(JSON.stringify(summary)) <= SYMBOL_SCAN_MIXED_MAX_BYTES) {
      const uploaded = await sendReceipt(input.runId, "index", await readFile(output), {
        "content-type": "application/gzip", "x-dev-agent-target-sha": input.targetSha,
      }).then(() => true, () => false);
      if (uploaded) return summary;
    }
    return files ? { ...summary, index: "failed" } : failure(input);
  }, failure,
).catch(() => { console.error("Symbol scan could not report a result"); process.exitCode = 1; });
