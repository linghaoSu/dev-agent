/**
 * Which system-bound credentials actually act as the deployment fallback, and
 * the operator text for a disabled row.
 *
 * Two eligibility rules live here because two different questions are asked of
 * system bindings, and conflating them was a real bug: `systemFallbackCredentialIds`
 * answers "which row does the auth-source card display for this agent" (newest
 * wins, copilot excluded), `systemFallbackCandidateIds` answers "could a task
 * still land on this row" (the resolver's own filter). Warnings about losing
 * the fallback must use the latter, or they silently skip rows tasks do use.
 */

import type { AgentName, CredentialQuota } from "@ci-agent/shared";

import { quotaUnavailableReason } from "./credential-quota.ts";
import { credentialSupportsRunner, isCustomProviderMethod } from "./custom-provider.ts";
import type { CredentialMethod } from "./store.ts";

/** Both project and group scopes share a multi-member fallback pool; only system remains admin-managed. */
export function isSharedFallbackTarget(targetKind?: string): targetKind is "project" | "group" {
  return targetKind === "project" || targetKind === "group";
}

/** A binding row as far as the eligibility rule is concerned. */
export interface SystemFallbackCandidate {
  id?: string;
  suspendedFor?: string[];
  targetKind?: string;
  targetRef?: string;
  projectFallback?: boolean;
  fallbackIds?: string[];
  exhausted?: boolean;
  quota?: CredentialQuota;
  credentialId: string;
  runnerAgent?: AgentName;
  modelMapping?: Record<string, string>;
  boundAt?: string;
  credential: {
    ownerGitlabUserId?: number;
    agent?: AgentName;
    method: CredentialMethod;
    disabledReason?: string;
    reserveQuotaPercent?: number;
    reserveQuotaWeeklyPercent?: number;
  };
}

/**
 * The shared route-candidate rule used by task resolution and system settings.
 * An exact runner binding outranks a rolling-deploy wildcard; within the same
 * shape the newest binding wins. Custom providers join the route only after
 * their required model has been mapped.
 */
export function credentialCandidatesForAgent<T extends SystemFallbackCandidate>(
  bindings: readonly T[],
  agent: AgentName,
  reselectId?: string,
  skippedForQuota?: T[],
  now = Date.now(),
): T[] {
  const primaries = bindings
    .filter((binding) =>
      (!binding.suspendedFor?.includes(agent) || (reselectId !== undefined && binding.id === reselectId)) &&
      credentialBindingMatchesAgent(binding, agent)
    )
    .sort((a, b) => {
      if ((a.runnerAgent === undefined) !== (b.runnerAgent === undefined)) {
        return a.runnerAgent === undefined ? 1 : -1;
      }
      const byTime = (b.boundAt ?? "").localeCompare(a.boundAt ?? "");
      return byTime || (b.id ?? "").localeCompare(a.id ?? "");
    });
  const byId = new Map(bindings.map(row => [row.id, row]));
  const withPersonalFallbacks = (primary: T): T[] => {
    const order = [primary];
    for (const id of primary.fallbackIds ?? []) {
      const row = byId.get(id);
      if (row && !row.projectFallback && row.runnerAgent === agent && row.targetKind === primary.targetKind && row.targetRef === primary.targetRef &&
          row.credential.ownerGitlabUserId === primary.credential.ownerGitlabUserId && row.suspendedFor?.includes(agent)) order.push(row);
    }
    return order;
  };
  // The shared scope queue is opt-in. Ordinary suspended rows remain inactive.
  // Resolution still visits each target separately before widening scope.
  const contributed = bindings.filter(row =>
    row.projectFallback && isSharedFallbackTarget(row.targetKind) && row.runnerAgent === agent &&
    row.suspendedFor?.includes(agent) && row.id !== reselectId && credentialBindingMatchesAgent(row, agent)
  ).sort((a, b) => (a.boundAt ?? "").localeCompare(b.boundAt ?? "") || (a.id ?? "").localeCompare(b.id ?? ""));
  return [...primaries, ...contributed].flatMap(withPersonalFallbacks).filter(row => {
    if (row.credential.disabledReason !== undefined ||
        (isCustomProviderMethod(row.credential.method) && !row.modelMapping?.model)) return false;
    const quotaBlocked = row.quota !== undefined
      ? quotaUnavailableReason(row.quota, {
        shortPercent: row.credential.reserveQuotaPercent,
        weeklyPercent: row.credential.reserveQuotaWeeklyPercent,
      }, now) !== undefined
      : row.exhausted === true;
    if (!quotaBlocked || (reselectId !== undefined && row.id === reselectId)) return true;
    skippedForQuota?.push(row);
    return false;
  });

}

/** New rows name their runner; legacy Copilot rows remain wildcard-compatible. */
export function credentialBindingMatchesAgent(
  binding: Pick<SystemFallbackCandidate, "runnerAgent" | "credential">,
  agent: AgentName,
): boolean {
  return binding.runnerAgent !== undefined
    ? binding.runnerAgent === agent && credentialSupportsRunner(binding.credential, agent)
    : binding.credential.method === "copilot"
      ? credentialSupportsRunner(binding.credential, agent)
      : binding.credential.agent === agent;
}

/**
 * Newest-eligible-row rule for system fallback credentials: per agent only the most
 * recently bound row counts, and copilot or disabled rows never do.
 *
 * `bindings` must arrive in `boundAt`-descending order — the store's own
 * ordering for binding lists — because "newest wins" is expressed as "first
 * one seen wins".
 */
export function systemFallbackCredentialIds(bindings: readonly SystemFallbackCandidate[]): Set<string> {
  const seen = new Set<string>();
  const ids = new Set<string>();
  for (const { credentialId, credential, runnerAgent, suspendedFor } of bindings) {
    const agent = runnerAgent ?? credential.agent;
    if (!agent || suspendedFor?.includes(agent) || (credential.method !== "apikey" && credential.method !== "oauth") || credential.disabledReason !== undefined) continue;
    if (seen.has(agent)) continue;
    seen.add(agent);
    ids.add(credentialId);
  }
  return ids;
}

/**
 * Every system binding a task could still resolve to, mirroring the candidate
 * filter in `credential-resolver.ts` (`disabledReason == null`, then copilot
 * matches any agent and the rest match their own). Deliberately wider than
 * `systemFallbackCredentialIds`: the resolver walks the whole boundAt-ordered
 * list and falls through to an older row when the newest one is excluded at
 * evaluation time, and a copilot row is a candidate for Codex and Claude. Answers
 * "is deleting this row going to take the deployment fallback away", which is
 * not the same question as "which row does the auth-source card display".
 */
export function systemFallbackCandidateIds(bindings: readonly SystemFallbackCandidate[]): Set<string> {
  const ids = new Set<string>();
  for (const { credentialId, credential, runnerAgent, modelMapping, suspendedFor } of bindings) {
    const runner = runnerAgent ?? credential.agent;
    if (runner ? suspendedFor?.includes(runner) : ["codex", "claude"].every((a) => suspendedFor?.includes(a))) continue;
    if (credential.disabledReason !== undefined) continue;
    if (!runnerAgent && credential.method !== "copilot" && !credential.agent) continue;
    if (isCustomProviderMethod(credential.method) && !modelMapping?.model) continue;
    ids.add(credentialId);
  }
  return ids;
}

export const AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC = "ax_backend_stopped_without_auth_sync";

/** The enum stored in `AgentCredential.disabledReason` (schema.prisma). */
const DISABLED_REASON_TEXT: Record<string, string> = {
  [AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC]: "沙箱已停止，认证同步未确认；请验证或重新登录",
  owner_blocked: "所有者已被停用",
  owner_deleted: "所有者已注销",
  manual: "管理员手动停用",
  migration_owner_missing: "迁移时未能确定所有者",
  migration_pending_cutover: "已登记，待启用",
  copilot_pending: "待完成 GitHub 授权",
};

/** Unknown values fall through verbatim: a new enum value must not blank the column. */
export function disabledReasonTextFor(reason: string): string {
  return DISABLED_REASON_TEXT[reason] ?? reason;
}
