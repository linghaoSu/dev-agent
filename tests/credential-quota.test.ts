import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createTaskCredentialQuotaRefresher,
  enrichCodexQuotaPlanType,
  exhausted,
  headerQuota,
  orderCandidatesByDistribution,
  probeQuota,
  quotaObserver,
  quotaPlanMultiplier,
  quotaRetryAt,
  quotaUnavailableReason,
  usableRemainingCapacity,
} from "../apps/server/src/credential-quota.ts";
import { readCodexPlanType } from "../apps/server/src/credential-storage.ts";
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
    expect(quotaRetryAt(rate, undefined, Date.now())).toBeUndefined();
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
    expect(exhausted(current, current.observedAt + 900000)).toBe(true);
    expect(exhausted(current, resetsAt * 1000)).toBe(false);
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

  it("publishes reserve crossings immediately and never flushes older usage over same-ms exhaustion", async () => {
    const store = new InMemoryStore();
    const { id } = await store.createCredential({ agent: "codex", method: "oauth", label: "Shared",
      ownerGitlabUserId: 7, ownerUsername: "alice", reserveQuotaWeeklyPercent: 20 });
    const observer = quotaObserver(store);
    const now = Date.now();
    const observe = (used: number) => observer(id, new Headers({
      "x-codex-secondary-used-percent": String(used),
      "x-codex-secondary-window-minutes": "10080",
      "x-codex-secondary-reset-at": String(Math.ceil(now / 1000) + 3600),
    }), "codex");
    const remaining = async () => (await store.getCredential(id))?.quota?.windows[0]?.remaining;
    observe(50);
    await observer.flush(id);
    expect(await remaining()).toBe(50);
    observe(80);
    await expect.poll(remaining).toBe(20);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      observe(90);
      observe(100);
    } finally {
      clock.mockRestore();
    }
    await observer.flush(id);
    expect(await remaining()).toBe(0);
  });

  it("parses Codex planType and Copilot entitlement, preserves planType across header refreshes, and weights capacity", async () => {
    const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
    const probed = probeQuota(`CODEX_QUOTA {"windows":[[40,300,${resetsAt}]],"planType":"pro"}\n`);
    expect(probed?.planType).toBe("pro");
    expect(probed?.windows[0]?.remaining).toBe(60);
    expect(quotaPlanMultiplier(probed)).toBe(20);

    const copilotProPlus = headerQuota(
      new Headers({ "x-quota-snapshot-premium_interactions": "rem=50&ent=1500&rst=2030-01-01T00:00:00Z" }),
      "copilot",
    );
    expect(copilotProPlus?.entitlement).toBe(1500);
    expect(quotaPlanMultiplier(copilotProPlus)).toBe(5);

    const store = new InMemoryStore();
    const codex = await store.createCredential({ agent: "codex", method: "oauth", label: "Pro", ownerGitlabUserId: 7, ownerUsername: "alice" });
    await store.updateCredential(codex.id, { quota: probed! });
    const observer = quotaObserver(store);
    observer(codex.id, new Headers({
      "x-codex-primary-used-percent": "45",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-at": String(resetsAt),
    }), "codex");
    await expect.poll(async () => (await store.getCredential(codex.id))?.quota?.windows[0]?.remaining).toBe(55);
    expect((await store.getCredential(codex.id))?.quota?.planType).toBe("pro");

    // Pro (20x) at 60% remaining = 1200 capacity > Plus (1x) at 80% remaining = 80 capacity
    const now = Date.now();
    const plusQuota = { source: "codex" as const, planType: "plus", observedAt: now, windows: [{ unit: "percent" as const, remaining: 80, minutes: 300, resetsAt: now + 60_000 }] };
    const proQuota = { source: "codex" as const, planType: "pro", observedAt: now, windows: [{ unit: "percent" as const, remaining: 60, minutes: 300, resetsAt: now + 60_000 }] };
    expect(usableRemainingCapacity(proQuota, 0, now)).toBe(1200);
    expect(usableRemainingCapacity(plusQuota, 0, now)).toBe(80);
    const items = [
      { id: "plus", quota: plusQuota },
      { id: "pro", quota: proQuota },
    ];
    expect(orderCandidatesByDistribution(items, "priority", now).map((i) => i.id)).toEqual(["plus", "pro"]);
    expect(orderCandidatesByDistribution(items, "highest_quota", now).map((i) => i.id)).toEqual(["pro", "plus"]);
    // With random=0.5, cumulative weight for plus is 80/1280 (~6.25%), so 0.5 lands on pro first
    expect(orderCandidatesByDistribution(items, "weighted_quota", now, () => 0.5).map((i) => i.id)).toEqual(["pro", "plus"]);
    expect(orderCandidatesByDistribution(items, "weighted_quota", now, () => 0.01).map((i) => i.id)).toEqual(["plus", "pro"]);
  });

  it("enforces personal reserveQuotaPercent and Copilot exhaustion until reset", () => {
    const now = Date.now();
    const codexQuota = {
      source: "codex" as const,
      observedAt: now,
      windows: [
        { unit: "percent" as const, remaining: 70, minutes: 300, resetsAt: now + 3600_000 },
        { unit: "percent" as const, remaining: 20, minutes: 10080, resetsAt: now + 86400_000 },
      ],
    };
    expect(quotaUnavailableReason(codexQuota, undefined, now)).toBeUndefined();
    expect(quotaUnavailableReason(codexQuota, 15, now)).toBeUndefined();
    expect(quotaUnavailableReason(codexQuota, 20, now)).toBe("reserved");
    expect(exhausted(codexQuota, now, 20)).toBe(true);
    // Independent 5h vs weekly reserves: short=30% doesn't trigger (5h=70%), weekly=20% triggers (weekly=20%)
    expect(quotaUnavailableReason(codexQuota, { shortPercent: 30 }, now)).toBeUndefined();
    expect(quotaUnavailableReason(codexQuota, { shortPercent: 30, weeklyPercent: 20 }, now)).toBe("reserved");
    expect(quotaUnavailableReason(codexQuota, { shortPercent: 70, weeklyPercent: 10 }, now)).toBe("reserved");
    expect(quotaRetryAt(codexQuota, { shortPercent: 70, weeklyPercent: 10 }, now)).toBe(new Date(now + 3600_000).toISOString());
    expect(quotaRetryAt(codexQuota, { shortPercent: 70, weeklyPercent: 20 }, now)).toBe(new Date(now + 86400_000).toISOString());
    expect(quotaRetryAt(codexQuota, 20, now + 86400_000)).toBeUndefined();
    // Once both windows reset, it becomes available again
    expect(quotaUnavailableReason(codexQuota, 20, now + 86400_001)).toBeUndefined();

    const copilotEmpty = {
      source: "copilot" as const,
      observedAt: now,
      windows: [{ unit: "percent" as const, remaining: 0, resetsAt: now + 3600_000 }],
    };
    expect(quotaUnavailableReason(copilotEmpty, undefined, now)).toBe("exhausted");
    expect(exhausted(copilotEmpty, now)).toBe(true);
    expect(quotaRetryAt({ ...copilotEmpty, windows: [
      ...copilotEmpty.windows, { unit: "percent", remaining: 0 },
    ] }, undefined, now)).toBeUndefined();
    expect(quotaUnavailableReason(undefined, 20, now)).toBeUndefined();
  });

  it("reads chatgpt_plan_type from Codex auth.json JWT and backfills existing quota snapshots", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "codex-plan-jwt-"));
    try {
      const store = new InMemoryStore();
      const cred = await store.createCredential({
        agent: "codex",
        method: "oauth",
        label: "ProExisting",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
        storageDir: "cred-pro-dir",
      });
      const dir = path.join(root, "cred-pro-dir");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(dir, { recursive: true });
      const payload = Buffer.from(JSON.stringify({
        "https://api.openai.com/auth": { chatgpt_plan_type: "pro" },
        email: "secret@example.invalid",
      })).toString("base64url");
      writeFileSync(path.join(dir, "auth.json"), JSON.stringify({
        tokens: { id_token: `hdr.${payload}.sig`, access_token: "opaque", refresh_token: "rt" },
      }));

      expect(await readCodexPlanType(dir)).toBe("pro");

      const now = Date.now();
      const existingQuota = {
        source: "codex" as const,
        observedAt: now,
        windows: [{ unit: "percent" as const, remaining: 60, minutes: 10080, resetsAt: now + 3600_000 }],
      };
      const seeded = (await store.updateCredential(cred.id, { quota: existingQuota }))!;
      const enriched = await enrichCodexQuotaPlanType(seeded, { credentialsRoot: root }, store);
      expect(enriched?.planType).toBe("pro");
      expect(enriched?.windows[0]?.remaining).toBe(60);
      await expect.poll(async () => (await store.getCredential(cred.id))?.quota?.planType).toBe("pro");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
