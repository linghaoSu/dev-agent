import { describe, expect, it, vi } from "vitest";
import { createTaskCredentialQuotaRefresher, exhausted, headerQuota, probeQuota, quotaObserver } from "../apps/server/src/credential-quota.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { credentialCandidatesForAgent } from "../apps/server/src/credential-system-fallback.ts";

describe("per-credential quota", () => {
  it("does not confuse request limits, billing and unknown values", () => {
    const rate = headerQuota(new Headers({
      "x-ratelimit-limit-requests": "50", "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "1m3s",
      "anthropic-ratelimit-tokens-limit": "10000", "anthropic-ratelimit-tokens-remaining": "3000",
    }), "api");
    expect(rate?.windows).toMatchObject([{ unit: "requests", remaining: 0 }, { unit: "tokens", remaining: 3000 }]);
    expect(exhausted(rate)).toBe(false);
    expect(headerQuota(new Headers(), "api")).toBeUndefined();
    expect(probeQuota("CODEX_QUOTA [[-1,300,123]]")).toBeUndefined();
    const snapshot = headerQuota(new Headers({ "x-quota-snapshot-premium_interactions": "rem=32.5&rst=2030-01-01T00:00:00Z&note=private" }), "copilot");
    expect(snapshot?.windows[0]?.remaining).toBe(32.5);
    expect(JSON.stringify(snapshot)).not.toContain("private");
  });

  it("observes a real response shape and skips a primary only during a fresh exhausted window", async () => {
    const store = new InMemoryStore();
    const add = async (label: string) => {
      const row = await store.createCredential({ agent: "codex", method: "oauth", label, ownerGitlabUserId: 7, ownerUsername: "alice" });
      return store.createCredentialBinding({ targetKind: "system", runnerAgent: "codex", credentialId: row.id, boundByUserId: 7 }, true);
    };
    const fallback = await add("A"), main = await add("B");
    const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
    quotaObserver(store)(main.credentialId, new Headers({
      "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-at": String(resetsAt),
    }), "codex");
    const quota = (await store.getCredential(main.credentialId))?.quota;
    await expect.poll(async () => (await store.getCredential(main.credentialId))?.quota?.source).toBe("codex");
    const current = quota ?? (await store.getCredential(main.credentialId))!.quota!;
    expect(exhausted(current)).toBe(true);
    expect(exhausted(current, current.observedAt + 900000)).toBe(false);
    expect(exhausted({ ...current, observedAt: resetsAt * 1000 }, resetsAt * 1000)).toBe(false);
    const rows = await store.listCredentialBindingsByTarget("system");
    expect(credentialCandidatesForAgent(rows, "codex").map(row => row.id)).toEqual([fallback.id]);
  });

  it("flushes throttled gateway quota snapshots at task end and probes stale native Codex OAuth once", async () => {
    const store = new InMemoryStore();
    const codex = await store.createCredential({ agent: "codex", method: "oauth", label: "Codex", ownerGitlabUserId: 7, ownerUsername: "alice" });
    const observer = quotaObserver(store);
    const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
    const headers = (used: string) => new Headers({
      "x-codex-primary-used-percent": used,
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-at": String(resetsAt),
    });
    const runStartedAt = Date.now();
    observer(codex.id, headers("10"), "codex");
    await expect.poll(async () => (await store.getCredential(codex.id))?.quota?.windows[0]?.remaining).toBe(90);
    // Throttled within 30s window, buffered until flush
    observer(codex.id, headers("25"), "codex");
    expect((await store.getCredential(codex.id))?.quota?.windows[0]?.remaining).toBe(90);

    const verifyCredential = vi.fn(async () => undefined);
    const refresh = createTaskCredentialQuotaRefresher({ store, observeQuota: observer, verifyCredential });
    await refresh(codex.id, runStartedAt);
    expect((await store.getCredential(codex.id))?.quota?.windows[0]?.remaining).toBe(75);
    expect(verifyCredential).not.toHaveBeenCalled();

    // When no gateway response was observed during the next run, Codex OAuth falls back to live probe once (deduped)
    const futureStart = Date.now() + 10_000;
    await Promise.all([refresh(codex.id, futureStart), refresh(codex.id, futureStart)]);
    expect(verifyCredential).toHaveBeenCalledTimes(1);
  });
});
