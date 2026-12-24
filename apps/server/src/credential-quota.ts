import type { CredentialQuota } from "@ci-agent/shared";
import type { AgentCredentialRecord, AgentCredentialStore } from "./store.ts";

type Window = CredentialQuota["windows"][number];
const numeric = (value: unknown): number | undefined => {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)) value = Number(value);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
};

function windowOf(used: unknown, minutes: unknown, reset: unknown): Window | undefined {
  const percent = numeric(used), duration = numeric(minutes), seconds = numeric(reset);
  if (percent === undefined || percent > 100 || !duration || duration > 525600) return undefined;
  return { unit: "percent", remaining: 100 - percent, minutes: duration,
    ...(seconds && seconds < 4102444800 ? { resetsAt: seconds * 1000 } : {}) };
}

function snapshot(source: CredentialQuota["source"], values: (Window | undefined)[]): CredentialQuota | undefined {
  const windows = values.filter((value): value is Window => !!value);
  return windows.length ? { source, windows, observedAt: Date.now() } : undefined;
}

export const CODEX_QUOTA_LINE = /^CODEX_QUOTA (\[.{1,256}\])\s*$/gm;
export function probeQuota(stdout: string): CredentialQuota | undefined {
  const line = [...stdout.matchAll(CODEX_QUOTA_LINE)].at(-1);
  if (!line) return;
  try {
    const data: unknown = JSON.parse(line[1]!);
    if (Array.isArray(data)) return snapshot("codex", data.slice(0, 2).map(row =>
      Array.isArray(row) ? windowOf(row[0], row[1], row[2]) : undefined));
  } catch { /* Invalid telemetry never changes the login verdict. */ }
}

export function headerQuota(headers: Headers, source: "codex" | "copilot" | "api"): CredentialQuota | undefined {
  if (source === "codex") {
    return snapshot(source, ["primary", "secondary"].map(key => {
      const prefix = "x-codex-" + key;
      return windowOf(headers.get(prefix + "-used-percent"), headers.get(prefix + "-window-minutes"), headers.get(prefix + "-reset-at"));
    }));
  }
  if (source === "copilot") {
    const raw = headers.get("x-quota-snapshot-premium_interactions");
    if (raw && raw.length <= 2048) {
      const params = new URLSearchParams(raw);
      const remaining = numeric(params.get("rem")), resetsAt = Date.parse(params.get("rst") ?? "");
      if (remaining !== undefined && remaining <= 100) return snapshot(source, [
        { unit: "percent", remaining, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) },
      ]);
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

// API rate limits can be model-specific. Only a fresh, explicitly exhausted
// subscription window with a known reset may change the order of new tasks.
export function exhausted(quota?: CredentialQuota, now = Date.now()): boolean {
  return !!quota && quota.source === "codex" && now - quota.observedAt < 900_000 &&
    quota.windows.some(w => w.remaining === 0 && w.resetsAt !== undefined && w.resetsAt > now);
}

export type QuotaObserver = (id: string, headers: Headers, source: "codex" | "copilot" | "api") => void;
export interface QuotaTracker extends QuotaObserver {
  flush(id: string): Promise<void>;
}

export function quotaObserver(store: Pick<AgentCredentialStore, "getCredential" | "updateCredential">): QuotaTracker {
  const recorded = new Map<string, { at: number; depleted: boolean }>();
  const pending = new Map<string, CredentialQuota>();
  const persist = (id: string, quota: CredentialQuota): Promise<void> => {
    const depleted = exhausted(quota);
    if (recorded.size > 4096) recorded.clear();
    recorded.set(id, { at: quota.observedAt, depleted });
    if (pending.get(id) === quota) pending.delete(id);
    return store.getCredential(id).then(async row => {
      if (row && (row.quota?.observedAt ?? 0) <= quota.observedAt) await store.updateCredential(id, { quota }, row);
    }).catch(() => {
      if (recorded.get(id)?.at === quota.observedAt) recorded.delete(id);
    });
  };
  return Object.assign((id: string, headers: Headers, source: "codex" | "copilot" | "api") => {
    const quota = headerQuota(headers, source);
    if (!quota) return;
    const previous = recorded.get(id);
    const depleted = exhausted(quota);
    if (previous?.depleted === depleted && quota.observedAt - previous.at < 30000) {
      if (pending.size > 4096) pending.clear();
      pending.set(id, quota);
      return;
    }
    void persist(id, quota);
  }, {
    flush: async (id: string) => {
      const quota = pending.get(id);
      if (!quota) return;
      await persist(id, quota);
    },
  });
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
