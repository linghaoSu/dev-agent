import { createHash, sign } from "node:crypto";
import { poll, request } from "./actor-io.mjs";

export async function deliverManagerResult(runPath, key, input, result, cancellation) {
  const { status, ...candidate } = result;
  const kind = status === "git-candidate" ? "git-candidate" : "result";
  const body = JSON.stringify(kind === "git-candidate" ? candidate : result);
  return deliverSigned(runPath, key, input, kind, body, cancellation);
}

export async function deliverBrowserArtifacts(runPath, key, input, cancellation, { finalizationMs } = {}) {
  const { browserBundle, browserRecordingBundle, finalizeBrowserRecording } = await import("./browser-artifacts.mjs");
  if (input.supportsBrowserRecording !== true) {
    const bundle = await browserBundle(input.targetSha);
    if (bundle) await deliverSigned(runPath, key, input, "browser-artifacts", JSON.stringify(bundle), cancellation);
    return;
  }
  const finalization = finalizationMs === undefined ? cancellation
    : AbortSignal.any([cancellation, AbortSignal.timeout(finalizationMs)]);
  const finalized = finalizationMs !== 0 &&
    await finalizeBrowserRecording(finalization, finalizationMs !== undefined).catch(() => false);
  if (finalized === false) console.error("Native browser recording did not finalize");
  const bundle = await browserRecordingBundle(input.targetSha, finalized, {
    operationScreenshots: input.supportsBrowserOperationScreenshots === true,
    testResources: input.supportsBrowserTestResources === true,
  });
  if (!bundle) return;
  await deliverSigned(runPath, key, input, "browser-artifacts", JSON.stringify(bundle.payload), cancellation);
  if (bundle.video) {
    try {
      await deliverSigned(runPath, key, input, "browser-recording", bundle.video, cancellation,
        { deadlineMs: 20_000, contentType: "video/webm", timeoutMs: 12_000 });
    } catch {
      console.error("Native browser recording could not be saved");
    }
  } else if (finalized === true) {
    console.error("Native browser recording is unavailable");
  }
}

async function deliverSigned(runPath, key, input, kind, body, cancellation, { deadlineMs = 120_000, contentType, timeoutMs } = {}) {
  // Allow one 60 s reclaim sweep after the 28 s shutdown budget and normal startup.
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(deadlineMs)]);
  const signature = signManagerBody(key, input, kind, body);

  // A detached task has no live Worker lease until reclaim. Its intake intentionally
  // returns the same 404 as a missing run. Retry only this immutable signed PUT.
  await poll(() => request(`${runPath}/${kind}`, {
    method: "PUT", body, signature, signal, codeOnly: true, pending: [404], contentType, timeoutMs,
  }), signal);
}

export function signManagerBody(key, input, kind, body) {
  const context = Buffer.from(`ci-agent.substrate.review.${kind}.v1\n${input.runId}\n${input.actorUid}\n`);
  return sign(null, Buffer.concat([context, createHash("sha256").update(body).digest()]), key).toString("base64url");
}
