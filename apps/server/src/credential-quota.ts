import type { CredentialDistributionMode, CredentialQuota } from "@ci-agent/shared";
import { credentialServerDir } from "./credential-dirs.ts";
import { readCodexPlanType } from "./credential-storage.ts";
import { KeyedLockSet } from "./merge-request-lock.ts";
import type { AgentCredentialRecord, AgentCredentialStore } from "./store.ts";

type Window = CredentialQuota["windows"][number];
const numeric = (value: unknown): number | undefined => {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)) value = Number(value);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
};

const PLAN_TYPE_PATTERN = /^[a-z0-9_-]{1,64}$/;
function normalizePlanType(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return PLAN_TYPE_PATTERN.test(normalized) ? normalized : undefined;
}

function windowOf(used: unknown, minutes: unknown, reset: unknown): Window | undefined {
  const percent = numeric(used), duration = numeric(minutes), seconds = numeric(reset);
  if (percent === undefined || percent > 100 || !duration || duration > 525600) return undefined;
  return { unit: "percent", remaining: 100 - percent, minutes: duration,
    ...(seconds && seconds < 4102444800 ? { resetsAt: seconds * 1000 } : {}) };
}

function snapshot(
  source: CredentialQuota["source"],
  values: (Window | undefined)[],
  meta?: { planType?: string; entitlement?: number },
): CredentialQuota | undefined {
  const windows = values.filter((value): value is Window => !!value);
  return windows.length
    ? {
      source,
      windows,
      observedAt: Date.now(),
      ...(meta?.planType ? { planType: meta.planType } : {}),
      ...(meta?.entitlement && meta.entitlement > 0 ? { entitlement: meta.entitlement } : {}),
    }
    : undefined;
}

export const CODEX_QUOTA_LINE = /^CODEX_QUOTA ([\[{].{1,384}[\]}])\s*$/gm;
export function probeQuota(stdout: string): CredentialQuota | undefined {
  const line = [...stdout.matchAll(CODEX_QUOTA_LINE)].at(-1);
  if (!line) return;
  try {
    const data: unknown = JSON.parse(line[1]!);
    if (Array.isArray(data)) {
      return snapshot("codex", data.slice(0, 2).map(row =>
        Array.isArray(row) ? windowOf(row[0], row[1], row[2]) : undefined));
    }
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const record = data as { windows?: unknown; planType?: unknown };
      if (!Array.isArray(record.windows)) return;
      const planType = normalizePlanType(record.planType);
      return snapshot("codex", record.windows.slice(0, 2).map(row =>
        Array.isArray(row) ? windowOf(row[0], row[1], row[2]) : undefined), planType ? { planType } : undefined);
    }
  } catch { /* Invalid telemetry never changes the login verdict. */ }
}

export function headerQuota(headers: Headers, source: "codex" | "copilot" | "api"): CredentialQuota | undefined {
  if (source === "codex") {
    const planType = normalizePlanType(headers.get("x-codex-plan-type"));
    return snapshot(source, ["primary", "secondary"].map(key => {
      const prefix = "x-codex-" + key;
      return windowOf(headers.get(prefix + "-used-percent"), headers.get(prefix + "-window-minutes"), headers.get(prefix + "-reset-at"));
    }), planType ? { planType } : undefined);
  }
  if (source === "copilot") {
    const raw = headers.get("x-quota-snapshot-premium_interactions");
    if (raw && raw.length <= 2048) {
      const params = new URLSearchParams(raw);
      const remaining = numeric(params.get("rem")), resetsAt = Date.parse(params.get("rst") ?? "");
      const entitlement = numeric(params.get("ent"));
      if (remaining !== undefined && remaining <= 100) return snapshot(source, [
        { unit: "percent", remaining, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) },
      ], entitlement && entitlement > 0 ? { entitlement } : undefined);
    }
  }
  const windows: Window[] = [];
  for (const unit of ["requests", "tokens"] as const) {
    for (const prefix of ["anthropic-ratelimit-", "x-ratelimit-"]) {
      const field = (key: string) => headers.get(prefix + (prefix.startsWith("x-") ? key + "-" + unit : unit + "-" + key));
      const remaining = numeric(field("remaining")), limit = numeric(field("limit"));
      if (remaining === undefined || !limit || remaining > limit) continue;
      const raw = field("reset") ?? "";
      const resetsAt = /^\d{4}-/.test(raw) ? Date.parse(raw) :
        /^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/.test(raw) ? [...raw.matchAll(/([\d.]+)(ms|s|m|h)/g)]
          .reduce((t, [, n, u]) => t + Number(n) * ({ ms: 1, s: 1000, m: 60000, h: 3600000 }[u!] ?? 0), Date.now()) : NaN;
      windows.push({ unit, remaining, limit, ...(Number.isFinite(resetsAt) && resetsAt < 4102444800000 ? { resetsAt } : {}) });
      break;
    }
  }
  return snapshot("api", windows);
}

const CODEX_PLAN_MULTIPLIERS: Record<string, number> = {
  free: 0.25,
  go: 0.25,
  plus: 1,
  team: 1,
  business: 1,
  edu: 1,
  edu_plus: 1,
  enterprise: 2,
  ent26: 2,
  enterprise_cbp_automation: 2,
  enterprise_cbp_usage_based: 2,
  prolite: 5,
  self_serve_business_prolite: 5,
  pro: 20,
  edu_pro: 20,
  promax: 40,
};

const COPILOT_BASELINE_ENTITLEMENT = 300;

/**
 * Relative capacity multiplier for subscription tiers so load distribution
 * accounts for plan size (e.g., Codex Pro 20x at 60% > Plus 1x at 80%;
 * Copilot Pro+ 1500 > Pro 300). Falls back to 1 when plan is unknown.
 */
export function quotaPlanMultiplier(quota?: CredentialQuota): number {
  if (!quota) return 1;
  if (quota.source === "codex" && quota.planType) {
    return CODEX_PLAN_MULTIPLIERS[quota.planType.toLowerCase()] ?? 1;
  }
  if (quota.source === "copilot" && quota.entitlement && quota.entitlement > 0) {
    return Math.max(0.1, quota.entitlement / COPILOT_BASELINE_ENTITLEMENT);
  }
  return 1;
}

export interface QuotaReserveConfig {
  shortPercent?: number;
  weeklyPercent?: number;
}

export type QuotaReserveInput = number | QuotaReserveConfig | undefined;

export function isWeeklyQuotaWindow(window: Pick<Window, "minutes">): boolean {
  return window.minutes !== undefined && window.minutes > 1440;
}

function reserveForWindow(window: Pick<Window, "minutes">, reserve: QuotaReserveInput): number {
  if (typeof reserve === "number") return Math.max(0, Math.min(99, reserve));
  if (!reserve) return 0;
  const value = isWeeklyQuotaWindow(window) ? reserve.weeklyPercent : reserve.shortPercent;
  return value !== undefined ? Math.max(0, Math.min(99, value)) : 0;
}

function activeSubscriptionWindows(quota?: CredentialQuota, now = Date.now()): Window[] {
  if (!quota || (quota.source !== "codex" && quota.source !== "copilot")) return [];
  return quota.windows.filter((w) =>
    w.unit === "percent" &&
    (quota.source === "codex"
      ? w.resetsAt !== undefined && w.resetsAt > now
      : w.resetsAt === undefined || w.resetsAt > now),
  );
}

/**
 * Lowest active remaining percentage across subscription windows (Codex / Copilot).
 * API rate limits are short-lived and model-specific, so they are excluded here.
 */
export function effectiveRemainingPercent(quota?: CredentialQuota, now = Date.now()): number | undefined {
  const active = activeSubscriptionWindows(quota, now);
  if (active.length === 0) return undefined;
  return Math.max(0, Math.min(100, Math.min(...active.map((w) => w.remaining))));
}

function blockingWindows(quota: CredentialQuota | undefined, reserve: QuotaReserveInput, now: number) {
  return activeSubscriptionWindows(quota, now).filter(window => {
    const floor = reserveForWindow(window, reserve);
    return window.remaining <= 0 || (floor > 0 && window.remaining <= floor);
  });
}

/** Every blocking window must reset before this credential is usable. Unknown means no time estimate. */
export function quotaRetryAt(quota: CredentialQuota | undefined, reserve: QuotaReserveInput, now: number): string | undefined {
  const blocked = blockingWindows(quota, reserve, now);
  if (!blocked.length) return;
  let retryAt = now;
  for (const { resetsAt } of blocked) {
    if (resetsAt === undefined || !Number.isSafeInteger(resetsAt) || !Number.isFinite(new Date(resetsAt).getTime())) return;
    retryAt = Math.max(retryAt, resetsAt);
  }
  return new Date(retryAt).toISOString();
}

/** Skip a credential on exhaustion or when a window reaches its owner's reserve floor. */
export function quotaUnavailableReason(
  quota?: CredentialQuota,
  reserve?: QuotaReserveInput,
  now = Date.now(),
): "exhausted" | "reserved" | undefined {
  const blocked = blockingWindows(quota, reserve, now);
  if (blocked.length === 0) return undefined;
  return blocked.some(w => w.remaining <= 0) ? "exhausted" : "reserved";
}

// API rate limits can be model-specific. Only a fresh, explicitly exhausted
// or reserve-capped subscription window may change the order of new tasks.
export function exhausted(quota?: CredentialQuota, now = Date.now(), reserve?: QuotaReserveInput): boolean {
  return quotaUnavailableReason(quota, reserve, now) !== undefined;
}

/**
 * Effective remaining capacity above the owner's reserve floor, weighted by plan tier.
 * Unknown-quota credentials receive `(100 - maxReserve) * planMultiplier` so newly added
 * bindings still receive traffic and observe real usage.
 */
export function usableRemainingCapacity(
  quota?: CredentialQuota,
  reserve: QuotaReserveInput = 0,
  now = Date.now(),
): number {
  const active = activeSubscriptionWindows(quota, now);
  let headroom: number;
  if (active.length > 0) {
    headroom = Math.min(...active.map((w) => Math.max(0, w.remaining - reserveForWindow(w, reserve))));
  } else {
    const maxReserve = typeof reserve === "number"
      ? Math.max(0, Math.min(99, reserve))
      : Math.max(0, Math.min(99, Math.max(reserve?.shortPercent ?? 0, reserve?.weeklyPercent ?? 0)));
    headroom = Math.max(1, 100 - maxReserve);
  }
  return headroom * quotaPlanMultiplier(quota);
}

export interface DistributableCandidate {
  quota?: CredentialQuota;
  credential?: { reserveQuotaPercent?: number; reserveQuotaWeeklyPercent?: number };
  reserveQuotaPercent?: number;
  reserveQuotaWeeklyPercent?: number;
}

/**
 * Orders same-layer eligible candidates according to the scope's load distribution mode.
 * - `priority`: preserves original priority/fallback order.
 * - `highest_quota`: sorts descending by `usableRemainingCapacity` (ties keep original order).
 * - `weighted_quota`: weighted permutation without replacement proportional to `max(1, usableRemainingCapacity)`.
 */
export function orderCandidatesByDistribution<T extends DistributableCandidate>(
  candidates: readonly T[],
  mode: CredentialDistributionMode = "priority",
  now = Date.now(),
  random: () => number = Math.random,
): T[] {
  if (mode === "priority" || candidates.length <= 1) return [...candidates];
  const scored = candidates.map((item, index) => ({
    item,
    index,
    capacity: usableRemainingCapacity(item.quota, {
      shortPercent: item.reserveQuotaPercent ?? item.credential?.reserveQuotaPercent,
      weeklyPercent: item.reserveQuotaWeeklyPercent ?? item.credential?.reserveQuotaWeeklyPercent,
    }, now),
  }));
  if (mode === "highest_quota") {
    return scored
      .sort((a, b) => (b.capacity - a.capacity) || (a.index - b.index))
      .map((entry) => entry.item);
  }
  const pool = [...scored];
  const ordered: T[] = [];
  while (pool.length > 0) {
    const weights = pool.map((entry) => Math.max(1, entry.capacity));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const r = Math.min(0.999999999999, Math.max(0, random())) * total;
    let acc = 0;
    let pick = pool.length - 1;
    for (let i = 0; i < pool.length; i += 1) {
      acc += weights[i]!;
      if (r < acc) {
        pick = i;
        break;
      }
    }
    ordered.push(pool.splice(pick, 1)[0]!.item);
  }
  return ordered;
}

export type QuotaObserver = (id: string, headers: Headers, source: "codex" | "copilot" | "api") => void;
export interface QuotaTracker extends QuotaObserver {
  flush(id: string): Promise<void>;
}

/**
 * Backfills `planType` on a Codex OAuth credential from its local `auth.json`
 * JWT claims when the stored quota snapshot predates plan detection or when
 * upstream headers did not include `x-codex-plan-type`.
 */
export async function enrichCodexQuotaPlanType(
  credential: AgentCredentialRecord,
  config: { credentialsRoot?: string } | undefined,
  store?: Pick<AgentCredentialStore, "updateCredential">,
): Promise<CredentialQuota | undefined> {
  if (credential.quota?.planType) return credential.quota;
  if (credential.agent !== "codex" || credential.method !== "oauth" || !config?.credentialsRoot) {
    return credential.quota;
  }
  let dir: string;
  try {
    dir = credentialServerDir({ credentialsRoot: config.credentialsRoot }, credential.storageDir ?? credential.id);
  } catch {
    return credential.quota;
  }
  const planType = await readCodexPlanType(dir);
  if (!planType) return credential.quota;
  const enriched: CredentialQuota = credential.quota
    ? { ...credential.quota, planType }
    : { source: "codex", observedAt: 0, planType, windows: [] };
  if (store) {
    void store.updateCredential(credential.id, { quota: enriched }, credential).catch(() => undefined);
  }
  return enriched;
}

export function quotaObserver(
  store: Pick<AgentCredentialStore, "getCredential" | "updateCredential">,
  config?: { credentialsRoot?: string },
): QuotaTracker {
  // Gateway observations and the worker's final flush share this tracker, including same-ms responses.
  const writes = new KeyedLockSet();
  const recorded = new Map<string, {
    at: number;
    reserve: QuotaReserveConfig;
    reason: ReturnType<typeof quotaUnavailableReason>;
    pending?: CredentialQuota;
  }>();
  const persist = (id: string, incoming?: CredentialQuota) => writes.run(id, async () => {
    const previous = recorded.get(id);
    const quota = incoming ?? previous?.pending;
    if (!quota) return;
    if (incoming && previous && quota.observedAt - previous.at < 30000 &&
        quotaUnavailableReason(quota, previous.reserve, quota.observedAt) === previous.reason) {
      previous.pending = quota;
      return;
    }
    recorded.delete(id);
    const row = await store.getCredential(id);
    if (!row || (row.quota?.observedAt ?? 0) > quota.observedAt) return;
    let planType = quota.planType ?? (row.quota?.source === quota.source ? row.quota.planType : undefined);
    if (!planType && quota.source === "codex" && row.agent === "codex" && row.method === "oauth" && config?.credentialsRoot) {
      try {
        planType = await readCodexPlanType(credentialServerDir({ credentialsRoot: config.credentialsRoot }, row.storageDir ?? row.id));
      } catch { /* ignore */ }
    }
    const merged: CredentialQuota = {
      ...quota,
      ...(planType ? { planType } : {}),
      ...(quota.entitlement === undefined && row.quota?.source === quota.source && row.quota.entitlement
        ? { entitlement: row.quota.entitlement }
        : {}),
    };
    const updated = await store.updateCredential(id, { quota: merged }, row);
    if (!updated) return;
    const reserve = { shortPercent: updated.reserveQuotaPercent, weeklyPercent: updated.reserveQuotaWeeklyPercent };
    if (recorded.size > 4096) recorded.clear();
    recorded.set(id, { at: quota.observedAt, reserve, reason: quotaUnavailableReason(quota, reserve, quota.observedAt) });
  }).catch(() => undefined);
  return Object.assign((id: string, headers: Headers, source: "codex" | "copilot" | "api") => {
    const quota = headerQuota(headers, source);
    if (quota) void persist(id, quota);
  }, { flush: (id: string) => persist(id) });
}

export function createTaskCredentialQuotaRefresher(deps: {
  store: Pick<AgentCredentialStore, "getCredential">;
  observeQuota: Pick<QuotaTracker, "flush">;
  verifyCredential?: (credential: AgentCredentialRecord) => Promise<unknown>;
  freshWindowMs?: number;
}): (credentialId: string, runStartedAt?: number) => Promise<void> {
  const inflight = new Map<string, Promise<void>>();
  const freshWindowMs = deps.freshWindowMs ?? 60_000;
  return (credentialId, runStartedAt) => {
    const existing = inflight.get(credentialId);
    if (existing) return existing;
    const run = (async () => {
      await deps.observeQuota.flush(credentialId);
      if (!deps.verifyCredential) return;
      const credential = await deps.store.getCredential(credentialId);
      if (!credential || credential.agent !== "codex" || credential.method !== "oauth" || credential.disabledReason !== undefined) return;
      const observedAt = credential.quota?.observedAt ?? 0;
      const cutoff = runStartedAt ?? (Date.now() - freshWindowMs);
      if (observedAt >= cutoff) return;
      await deps.verifyCredential(credential);
    })().finally(() => {
      if (inflight.get(credentialId) === run) inflight.delete(credentialId);
    });
    inflight.set(credentialId, run);
    return run;
  };
}
