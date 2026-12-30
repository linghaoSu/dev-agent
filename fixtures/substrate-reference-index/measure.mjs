import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const options = JSON.parse(process.argv[3]);
const { buildCodeIndex, buildBundledCodeIndex } = await import("./" + process.argv[2] + ".mjs");
const ts = createRequire(join(options.fallbackTypescript, "package.json"))("typescript");
const read = ts.sys.readFile;
let reads = 0;
ts.sys.readFile = (file, encoding) => {
  if (file.startsWith(options.dir + "/") && file.endsWith(".ts")) reads++;
  return read(file, encoding);
};
const rounds = [];
let digest;
for (let i = 0; i < 4; i++) {
  reads = 0;
  global.gc();
  const before = process.memoryUsage().heapUsed;
  const start = performance.now();
  const result = options.expectedSources ? buildBundledCodeIndex(options) : buildCodeIndex(options);
  const ms = Math.round(performance.now() - start);
  const after = process.memoryUsage().heapUsed;
  global.gc();
  const retained = process.memoryUsage().heapUsed;
  const peakKiB = process.resourceUsage().maxRSS;
  const hash = createHash("sha256").update(gunzipSync(readFileSync(options.out))).digest("hex");
  digest ??= hash;
  assert.equal(hash, digest);
  assert.equal(result.stats.files, 132);
  assert.equal(result.stats.walked, options.expectedSources ? 132 : 1);
  rounds.push({ reads, ms, before, after, retained, peakKiB });
}
process.stdout.write(JSON.stringify({ digest, rounds }));
