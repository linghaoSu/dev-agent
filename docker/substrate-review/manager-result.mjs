import { createHash, sign } from "node:crypto";
import { poll, request } from "./actor-io.mjs";

export async function deliverManagerResult(runPath, key, input, result, cancellation) {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(60_000)]);
  const { status, ...candidate } = result;
  const kind = status === "git-candidate" ? "git-candidate" : "result";
  const body = JSON.stringify(kind === "git-candidate" ? candidate : result);
  const context = Buffer.from(`ci-agent.substrate.review.${kind}.v1\n${input.runId}\n${input.actorUid}\n`);
  const signature = sign(null, Buffer.concat([context, createHash("sha256").update(body).digest()]), key).toString("base64url");

  // A detached task has no live Worker lease until reclaim. Its intake intentionally
  // returns the same 404 as a missing run. Retry only this immutable signed PUT.
  await poll(() => request(`${runPath}/${kind}`, {
    method: "PUT", body, signature, signal, codeOnly: true, pending: [404],
  }), signal);
}
