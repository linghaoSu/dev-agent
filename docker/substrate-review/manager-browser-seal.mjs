import { poll, request } from "./actor-io.mjs";
import { browserRecordingStarted } from "./browser-artifacts.mjs";
import { deliverBrowserArtifacts, signManagerBody } from "./manager-result.mjs";

const sealHeader = "x-dev-agent-browser-seal-ms";
const sealLimitMs = 30_000;
const stopLimitMs = 7_000; // The local supervisor escalates to SIGKILL after 5 s.
const uploadReserveMs = 8_000; // Keep time to submit the signed manifest and media.

export function startBrowserSealWatch(runPath, key, input, cancellation) {
  const queued = new AbortController();
  const closed = new AbortController();
  const signal = AbortSignal.any([cancellation, closed.signal]);
  const body = JSON.stringify({ targetSha: input.targetSha, started: true });
  const signature = signManagerBody(key, input, "browser-seal", body);
  let expiresAt = 0;
  let started = false;
  const observer = poll(async () => {
    started ||= await browserRecordingStarted().catch(() => false);
    if (!started) return;
    const sentAt = performance.now();
    const response = await request(runPath + "/browser-seal", {
      method: "PUT", body, signature, signal, codeOnly: true, pending: [404],
      responseHeader: sealHeader, timeoutMs: 750,
    });
    if (response?.status !== 202) return;
    const milliseconds = /^\d{1,5}$/.test(response.value ?? "") ? Number(response.value) : 0;
    if (milliseconds > 0 && milliseconds <= sealLimitMs) expiresAt = sentAt + milliseconds;
    queued.abort();
    return true;
  }, signal).catch(() => undefined);

  return {
    requested: queued.signal,
    async close() {
      closed.abort();
      await observer;
    },
    async finish(runUrl, token) {
      const stop = AbortSignal.any([cancellation, AbortSignal.timeout(stopLimitMs)]);
      // The 202 from Runner confirms the signal was sent. Its terminal receipt
      // confirms execution has stopped before asking Chromium to close.
      try {
        const stopped = await poll(() => request(runUrl, {
          method: "DELETE", token, signal: stop, codeOnly: true, timeoutMs: 750,
        }), stop);
        if (stopped !== 202) return;
        await poll(async () => {
          const receipt = await request(runUrl, { token, signal: stop, maxJsonBytes: 16 * 1024, timeoutMs: 750 });
          if (!receipt) return;
          if (receipt.runId !== input.runId || receipt.targetSha !== input.targetSha) throw new Error("Runner identity changed");
          if (receipt.state === "running") return;
          if (!["cancelled", "exited", "failed"].includes(receipt.state)) throw new Error("Runner cancellation was not confirmed");
          return true;
        }, stop);
        const remaining = Math.floor(expiresAt - performance.now());
        if (remaining > 0) {
          const media = AbortSignal.any([cancellation, AbortSignal.timeout(remaining)]);
          await deliverBrowserArtifacts(runPath, key, input, media, { finalizationMs: Math.max(0, remaining - uploadReserveMs) });
        }
      } catch {
        console.error("Cancelled Issue browser recording could not be saved");
      }
    },
  };
}
