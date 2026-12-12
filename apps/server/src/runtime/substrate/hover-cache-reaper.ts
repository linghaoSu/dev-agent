import { SubstrateControlError, type SubstrateControlClient } from "@ci-agent/runner/src/substrate/control.ts";
import type { SubstrateHoverPreparedCache } from "./hover-prepared-cache.ts";

const BATCH = 10;
type Cache = Pick<SubstrateHoverPreparedCache, "expired" | "beginRetirement" | "confirmRetirement">;
type Control = Pick<SubstrateControlClient, "getTag" | "deleteTag">;

export function createSubstrateHoverCacheSweep(cache: Cache, control: Control, atespace: string,
  onCleanupError: (key: string) => void) {
  let after = "";
  return async (signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    const now = new Date();
    const keys = await cache.expired(atespace, now, after, BATCH);
    for (const key of keys) {
      if (signal.aborted) return;
      after = key;
      try {
        // This transition and new borrower reservations take the same row lock.
        const saved = await cache.beginRetirement(key, now);
        if (!saved || signal.aborted) continue;
        const current = await control.getTag(saved, signal);
        if (current) {
          const metadata = current.metadata;
          if (metadata.uid !== saved.uid || metadata.atespace !== saved.atespace || metadata.name !== saved.name
            || current.scope !== 1 || (metadata.version !== saved.version && !metadata.deleteTime)) {
            throw new Error("Substrate dependency cache Tag changed before retirement");
          }
          try { await control.deleteTag(metadata, signal); }
          catch (error) {
            if (!(error instanceof SubstrateControlError) || error.code !== 5) throw error;
          }
          if (await control.getTag(saved, signal)) continue;
        }
        await cache.confirmRetirement(key, saved.uid);
      } catch {
        if (!signal.aborted) onCleanupError(key);
      }
    }
    if (keys.length < BATCH) after = "";
  };
}
