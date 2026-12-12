import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REVIEW_INDEX_MAX_GZIP_BYTES, REVIEW_INDEX_MAX_RESULT_BYTES, parseSubstrateReviewIndexInput,
} from "./substrate-review-index.ts";
import { poll, request } from "./actor-io.mjs";
import { extractIndex } from "./extract.mjs";

const signal = AbortSignal.timeout(4 * 60_000);
function origin(value) {
  const url = URL.parse(value ?? "");
  if (!url || url.protocol !== "https:" || url.origin !== value) throw new Error("Invalid review index origin");
  return url.origin;
}

async function readInput(server) {
  const response = await fetch(server + "/internal/substrate/review-index/input", {
    headers: { authorization: "Bearer substrate-egress-placeholder" }, redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  if ([404, 429, 502, 503, 504].includes(response.status)) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.ok || !response.body) throw new Error("Review index input unavailable");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 8 * 1024) throw new Error("Review index input exceeds limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
}

try {
  const server = origin(process.env.CI_AGENT_REVIEW_INDEX_ORIGIN);
  const gitlab = origin(process.env.CI_AGENT_REVIEW_INDEX_REPOSITORY_ORIGIN);
  const input = parseSubstrateReviewIndexInput(await poll(() => readInput(server), signal), gitlab);
  if (!input) throw new Error("Invalid review index input");
  const work = await mkdtemp(join(tmpdir(), "ci-review-index-"));
  try {
    const extraction = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
    let stage = "fetch";
    const result = await extractIndex({
      input, work, signal: extraction, onStage: value => { stage = value; },
      extractor: "/opt/review-index/ci-agent-code-index.mjs", compiler: "/opt/ci-agent-hover", maxBytes: REVIEW_INDEX_MAX_GZIP_BYTES,
    }).then(indexes => ({ status: "completed", headSha: input.headSha, indexes }),
      () => ({ status: "failed", headSha: input.headSha, stage: extraction.aborted ? "timeout" : stage }));
    const body = JSON.stringify(result);
    if (Buffer.byteLength(body) > REVIEW_INDEX_MAX_RESULT_BYTES) throw new Error("Review index result exceeds limit");
    await poll(() => request(server + "/internal/substrate/review-index/" + input.runId + "/result", {
      signal, method: "PUT", body, codeOnly: true,
    }), signal);
  } finally { await rm(work, { recursive: true, force: true }); }
} catch { console.error("Review index could not report a verified result"); process.exitCode = 1; }
