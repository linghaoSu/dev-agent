/**
 * Layered agent-credential resolution (#82 P2-1).
 *
 * Layer order is explicit > project > group (nearest namespace first) > system.
 * Every candidate is re-validated against GitLab before it can win, and any
 * check that cannot reach a verdict fails closed: the resolver refuses rather
 * than falling through to a broader-scoped credential, because "unknown" is
 * not "denied" and silently widening scope is the one outcome this epic must
 * never produce.
 *
 * Prerequisite for group bindings: the bot account behind GITLAB_FE_PR_TOKEN
 * must itself be a member of the group, otherwise `/groups/:id/members/all/:uid`
 * answers 404 for everyone and every binding under that group reads as invalid.
 */

import type { AgentName, CredentialDistributionMode, TaskAuthCredentialSource } from "@ci-agent/shared";
import { addonCredentialIssue, type CodingAgentAddon } from "./coding-agent-addons.ts";

import type { CredentialAttribution } from "./credential-attribution.ts";
import { orderCandidatesByDistribution, quotaRetryAt } from "./credential-quota.ts";
import { credentialCandidatesForAgent } from "./credential-system-fallback.ts";
import type {
  CredentialBindingTarget,
  CredentialBindingWithCredential,
  CredentialMethod,
  CredentialTargetKind,
  GroupSettingsRecord,
  ProjectSettingsRecord,
} from "./store.ts";

/** Hit layer. Same set as P1-8's attribution source, reused rather than re-spelled. */
export type CredentialResolutionSource = TaskAuthCredentialSource;

export type CredentialDeniedReason =
  | "explicit_not_allowed"
  | "access_check_unavailable"
  | "owner_inactive"
  | "owner_lost_access"
  /** system layer only: the owner is absent from agentAuthManagerUsers (a deployment config cause, not a GitLab one). */
  | "owner_not_manager"
  | "quota_exhausted"
  | "no_binding";

/** A skipped candidate, for P2-3 logs and audit detail; never for GitLab notes. */
export interface CredentialExclusion {
  bindingId: string;
  credentialId: string;
  targetKind: CredentialTargetKind;
  targetRef?: string;
  reason: CredentialDeniedReason;
}

export interface CredentialResolutionOk {
  ok: true;
  credentialId: string;
  bindingId: string;
  ownerGitlabUserId: number;
  ownerUsername: string;
  /** Task detail only; must never reach worker logs or GitLab notes (P1-8 §2.2). */
  label: string;
  method: CredentialMethod;
  /** Provider model slots stored on the winning runner binding. */
  modelMapping?: Record<string, string>;
  source: CredentialResolutionSource;
  /** targetRef of the winning binding: project id string, group path, or undefined for system. */
  layerRef?: string;
  exclusions: CredentialExclusion[];
}

export interface CredentialResolutionDenied {
  ok: false;
  reason: CredentialDeniedReason;
  /** Provider observation for manual retry only. It never schedules a worker retry. */
  quotaRetryAt?: string;
  /** True means transient: P2-3 should retry instead of recording BLOCKED_CREDENTIAL_SCOPE. */
  retryable: boolean;
  exclusions: CredentialExclusion[];
}

export type CredentialResolution = CredentialResolutionOk | CredentialResolutionDenied;

/** Only the store methods the resolver needs, so tests need not build a TaskStore. */
export interface CredentialResolverStore {
  listCredentialBindingsForTargets(
    targets: readonly CredentialBindingTarget[],
  ): Promise<CredentialBindingWithCredential[]>;
  getProjectSettings?(projectId: number): Promise<Pick<ProjectSettingsRecord, "credentialDistribution">>;
  listGroupSettings?(groupPaths: readonly string[]): Promise<Array<Pick<GroupSettingsRecord, "groupPath" | "credentialDistribution">>>;
}

/** Bot client seam; both group/user methods are structural so no concrete client is imported. */
export interface CredentialResolverGitLab {
  /** Required when a project would inherit a group binding. */
  getProject?(projectId: number | string): Promise<{ id: number; path_with_namespace: string }>;
  getUser(userId: number): Promise<{ id?: number; username?: string; state?: string } | undefined>;
  getProjectMemberAll(
    projectId: number | string,
    userId: number,
  ): Promise<{ access_level?: number } | undefined>;
  getGroupMemberAll(
    groupPath: number | string,
    userId: number,
  ): Promise<{ access_level?: number } | undefined>;
}

export const OWNER_ACTIVE_TTL_MS = 5 * 60_000;
/** Freshness window for a binding's membership; inside it no request is made at all. */
export const BINDING_VALID_TTL_MS = 10 * 60_000;
/**
 * How stale a cached verdict may be before it stops covering a GitLab outage.
 * Must stay well above both TTLs: if it equalled a TTL the two conditions would
 * never overlap and the degradation window promised by v3 §3.2 would not exist.
 */
export const STALE_FALLBACK_MAX_AGE_MS = 60 * 60_000;

const MIN_ACCESS_LEVEL = 30;

declare const credentialResolverCacheBrand: unique symbol;

export interface CredentialResolverCache {
  /**
   * Nominal brand. The resolver reaches into the cache's private storage, so a
   * hand-written fake that only implements the invalidate methods would type-check
   * and then crash inside the resolver. The brand cannot be produced outside this
   * module, which turns that mistake into a compile error at the call site.
   */
  readonly [credentialResolverCacheBrand]: true;
  /** Whole-owner invalidation (owner blocked, credential disabled, P2-11 sweep). */
  invalidateOwner(ownerGitlabUserId: number): void;
  /** Drops the binding entry for one target across every owner bucket; owner entries stay. */
  invalidateTarget(targetKind: CredentialTargetKind, targetRef?: string): void;
  invalidateAll(): void;
}

interface CacheEntry {
  value: boolean;
  at: number;
}

interface OwnerBucket {
  owner?: CacheEntry;
  bindings: Map<string, CacheEntry>;
}

/**
 * The cache holds no clock of its own: both writes and expiry comparisons use
 * the `now` handed to `resolveCredential`, so a test that advances an injected
 * clock actually expires entries.
 */
interface ResolverCacheInternal extends Omit<CredentialResolverCache, typeof credentialResolverCacheBrand> {
  readonly buckets: Map<number, OwnerBucket>;
}

function bindingKey(targetKind: CredentialTargetKind, targetRef?: string): string {
  return `${targetKind}:${targetRef ?? ""}`;
}

export function createCredentialResolverCache(): CredentialResolverCache {
  const buckets = new Map<number, OwnerBucket>();
  const cache: ResolverCacheInternal = {
    buckets,
    invalidateOwner(ownerGitlabUserId) {
      buckets.delete(ownerGitlabUserId);
    },
    invalidateTarget(targetKind, targetRef) {
      const key = bindingKey(targetKind, targetRef);
      for (const bucket of buckets.values()) {
        bucket.bindings.delete(key);
      }
    },
    invalidateAll() {
      buckets.clear();
    },
  };
  // The brand is type-only; it exists to stop hand-written fakes, not at runtime.
  return cache as unknown as CredentialResolverCache;
}

function bucketOf(cache: CredentialResolverCache, ownerGitlabUserId: number): OwnerBucket {
  const { buckets } = cache as unknown as ResolverCacheInternal;
  let bucket = buckets.get(ownerGitlabUserId);
  if (!bucket) {
    bucket = { bindings: new Map() };
    buckets.set(ownerGitlabUserId, bucket);
  }
  return bucket;
}

/**
 * Reads a GitLab HTTP status off an arbitrary thrown value, the same duck-typed
 * way `isGitLabNotFoundError` does. `instanceof GitLabRequestError` is avoided
 * on purpose: the DI seam above is structural, and errors thrown by fakes would
 * all land in the "network failure" branch and turn fail-closed assertions green.
 */
function gitlabStatusOf(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null) {
    const raw = (error as { statusCode?: unknown; status?: unknown }).statusCode ??
      (error as { statusCode?: unknown; status?: unknown }).status;
    if (typeof raw === "number") return raw;
  }
  return undefined;
}

/** Rate limiting gives no verdict on the owner's access. */
function isDeterministicFailure(error: unknown): boolean {
  const status = gitlabStatusOf(error);
  return status !== undefined && status >= 400 && status < 500 && status !== 429;
}

/** Internal signal: the check could not reach a verdict, so the caller must fail closed. */
class AccessCheckUnavailable extends Error {
  constructor() {
    super("credential access check unavailable");
    this.name = "AccessCheckUnavailable";
  }
}

export interface ResolveCredentialInput {
  agent: AgentName;
  projectId: number | string;
  /** ProjectRef.pathWithNamespace (project segment included); group candidates strip it tail-first. */
  projectPath: string;
  /** The credential id the trigger asked for. Ignored when `actorless` (see below). */
  explicitCredentialId?: string;
  /** auto-fix-decider / OAuth-less deployments: system layer only (v3 decision 11). */
  actorless?: boolean;
  /** Settings-only exact-scope lookup; task resolution leaves this unset. */
  onlyTarget?: CredentialBindingTarget;
  /** Settings preview starting at this group, then its ancestors and system. */
  groupScope?: string;
  /** Settings-only validation of one binding before it is prioritized. */
  onlyBindingId?: string;
  /** A retained task may reuse its original grant only while it remains an eligible candidate. */
  retainedBindingId?: string;
  /** Explicit AGY Issue plans require the account login, even when the same addon also accepts keys for reviews. */
  requireAgyOAuth?: boolean;
  /** Settings-only deterministic lookup: ignore weighted/quota shuffling during preview. */
  ignoreDistribution?: boolean;
  agentAuthManagerUsers?: readonly string[];
  codingAgentAddons?: CodingAgentAddon[];
  store: CredentialResolverStore;
  gitlab: CredentialResolverGitLab;
  cache: CredentialResolverCache;
  /** At execution, do not reuse a membership verdict from before the task was queued. */
  refreshMembership?: boolean;
  /** Single clock for this resolution; shared with the cache. */
  now?: () => number;
  /** Optional RNG for weighted_quota distribution; defaults to Math.random. */
  random?: () => number;
  logger?: { warn(obj: unknown, msg: string): void };
}

/** Private callers may explicitly opt out of cached and stale decisions. */
type LiveCredentialResolution = Omit<ResolveCredentialInput, "cache"> & { cache?: never; requireLiveAccess: true };

interface ResolveContext {
  input: ResolveCredentialInput | LiveCredentialResolution;
  now: () => number;
  managers?: readonly string[];
  exclusions: CredentialExclusion[];
  currentGroups?: Promise<readonly string[] | undefined>;
}

function normalizeUsername(value: string): string {
  return value.trim().toLowerCase();
}

/** `a/b/c` → `["a/b", "a"]`; blank segments are dropped because the store rejects empty targetRefs. */
export function groupPathsOf(projectPath: string): string[] {
  const segments = projectPath.split("/").filter((segment) => segment.trim() !== "");
  const paths: string[] = [];
  for (let end = segments.length - 1; end > 0; end -= 1) {
    paths.push(segments.slice(0, end).join("/"));
  }
  return paths;
}

async function ownerActive(context: ResolveContext, ownerGitlabUserId: number): Promise<boolean> {
  const bucket = context.input.cache && bucketOf(context.input.cache, ownerGitlabUserId);
  const now = context.now();
  const cached = bucket?.owner;
  if (cached && now - cached.at <= OWNER_ACTIVE_TTL_MS) {
    return cached.value;
  }
  try {
    const user = await context.input.gitlab.getUser(ownerGitlabUserId);
    const value = user?.state === "active";
    if (bucket) bucket.owner = { value, at: now };
    return value;
  } catch (error) {
    if (isDeterministicFailure(error)) {
      if (bucket) bucket.owner = { value: false, at: now };
      return false;
    }
    if (cached && now - cached.at <= STALE_FALLBACK_MAX_AGE_MS) {
      context.input.logger?.warn({ ownerGitlabUserId }, "凭证 owner 状态查询失败，沿用陈旧缓存");
      return cached.value;
    }
    throw new AccessCheckUnavailable();
  }
}

async function bindingStillValid(
  context: ResolveContext,
  binding: CredentialBindingWithCredential,
  ownerGitlabUserId: number,
): Promise<boolean> {
  // System bindings have no GitLab target; the owner gate is agentAuthManagerUsers instead.
  if (binding.targetKind === "system") return true;

  const bucket = context.input.cache && bucketOf(context.input.cache, ownerGitlabUserId);
  const key = bindingKey(binding.targetKind, binding.targetRef);
  const now = context.now();
  const cached = context.input.refreshMembership ? undefined : bucket?.bindings.get(key);
  if (cached && now - cached.at <= BINDING_VALID_TTL_MS) {
    return cached.value;
  }
  try {
    const member = binding.targetKind === "project"
      ? await context.input.gitlab.getProjectMemberAll(binding.targetRef ?? "", ownerGitlabUserId)
      : await context.input.gitlab.getGroupMemberAll(binding.targetRef ?? "", ownerGitlabUserId);
    const value = (member?.access_level ?? 0) >= MIN_ACCESS_LEVEL;
    bucket?.bindings.set(key, { value, at: now });
    return value;
  } catch (error) {
    if (isDeterministicFailure(error)) {
      bucket?.bindings.set(key, { value: false, at: now });
      return false;
    }
    if (cached && now - cached.at <= STALE_FALLBACK_MAX_AGE_MS) {
      context.input.logger?.warn(
        { ownerGitlabUserId, targetKind: binding.targetKind, targetRef: binding.targetRef },
        "凭证绑定成员资格查询失败，沿用陈旧缓存",
      );
      return cached.value;
    }
    throw new AccessCheckUnavailable();
  }
}

function exclusionOf(
  binding: CredentialBindingWithCredential,
  reason: CredentialDeniedReason,
): CredentialExclusion {
  return {
    bindingId: binding.id,
    credentialId: binding.credentialId,
    targetKind: binding.targetKind,
    ...(binding.targetRef === undefined ? {} : { targetRef: binding.targetRef }),
    reason,
  };
}

function okOf(
  binding: CredentialBindingWithCredential,
  source: CredentialResolutionSource,
  exclusions: CredentialExclusion[],
): CredentialResolutionOk {
  return {
    ok: true,
    credentialId: binding.credentialId,
    bindingId: binding.id,
    ownerGitlabUserId: binding.credential.ownerGitlabUserId,
    ownerUsername: binding.credential.ownerUsername,
    label: binding.credential.label,
    method: binding.credential.method,
    ...(binding.modelMapping ? { modelMapping: { ...binding.modelMapping } } : {}),
    source,
    ...(binding.targetRef === undefined ? {} : { layerRef: binding.targetRef }),
    exclusions,
  };
}

type CandidateVerdict = "ok" | "excluded" | "unavailable";

/** Resolve by immutable ID, once per resolution. A task can predate a transfer. */
export async function currentProjectGroups({ gitlab, projectId }: {
  gitlab: Pick<CredentialResolverGitLab, "getProject">;
  projectId: number | string;
}) {
  const project = await gitlab.getProject?.(projectId).catch(() => undefined);
  const path = project?.path_with_namespace;
  if (String(project?.id) !== String(projectId) || typeof path !== "string" || !path.includes("/") ||
      path.split("/").some(part => !part.trim())) return;
  return groupPathsOf(path);
}

/** Runs the fail-closed checks for one candidate and records the exclusion it produced. */
async function evaluateCandidate(
  context: ResolveContext,
  binding: CredentialBindingWithCredential,
): Promise<CandidateVerdict> {
  const ownerId = binding.credential.ownerGitlabUserId;
  try {
    // A direct group settings lookup has no project. For inherited grants,
    // the owner's role in an old group cannot prove the project is still there.
    if (binding.targetKind === "group" && !context.input.onlyTarget && !context.input.groupScope) {
      const groups = await (context.currentGroups ??= currentProjectGroups(context.input));
      if (!groups) throw new AccessCheckUnavailable();
      if (!groups.includes(binding.targetRef ?? "")) return "excluded";
    }
    if (!(await ownerActive(context, ownerId))) {
      context.exclusions.push(exclusionOf(binding, "owner_inactive"));
      return "excluded";
    }
    if (binding.targetKind === "system" && context.managers !== undefined) {
      const owner = normalizeUsername(binding.credential.ownerUsername);
      if (!context.managers.includes(owner)) {
        context.exclusions.push(exclusionOf(binding, "owner_not_manager"));
        return "excluded";
      }
    }
    if (!(await bindingStillValid(context, binding, ownerId))) {
      context.exclusions.push(exclusionOf(binding, "owner_lost_access"));
      return "excluded";
    }
    return "ok";
  } catch (error) {
    if (error instanceof AccessCheckUnavailable) {
      context.exclusions.push(exclusionOf(binding, "access_check_unavailable"));
      return "unavailable";
    }
    throw error;
  }
}

const DENIED_PRIORITY: readonly CredentialDeniedReason[] = [
  "explicit_not_allowed",
  "access_check_unavailable",
  "owner_not_manager",
  "owner_inactive",
  "owner_lost_access",
  "quota_exhausted",
  "no_binding",
];

function aggregateDenied(exclusions: CredentialExclusion[]): CredentialResolutionDenied {
  // Traces without a bindingId (the ignored actorless `explicitCredentialId`) are
  // diagnostics, not verdicts, and must not outrank a real candidate's reason.
  const present = new Set(
    exclusions.filter((exclusion) => exclusion.bindingId !== "").map((exclusion) => exclusion.reason),
  );
  const reason = DENIED_PRIORITY.find((candidate) => present.has(candidate)) ?? "no_binding";
  return { ok: false, reason, retryable: reason === "access_check_unavailable", exclusions };
}

export async function resolveCredential(input: ResolveCredentialInput | LiveCredentialResolution): Promise<CredentialResolution> {
  const now = input.now ?? Date.now;
  const actorless = input.actorless === true;
  const managerList = input.agentAuthManagerUsers?.map(normalizeUsername).filter((name) => name !== "") ?? [];
  const context: ResolveContext = {
    input,
    now,
    // An unset or empty AGENT_AUTH_MANAGER_USERS means this deployment never opted
    // into the allowlist, so system bindings pass on the owner check alone.
    managers: managerList.length > 0 ? managerList : undefined,
    exclusions: [],
  };

  const groupPaths = actorless || input.onlyTarget ? [] : input.groupScope
    ? [input.groupScope, ...groupPathsOf(input.groupScope)]
    : groupPathsOf(input.projectPath);
  const targets: CredentialBindingTarget[] = input.onlyTarget
    ? [input.onlyTarget]
    : actorless
      ? [{ targetKind: "system" }]
      : [
        ...(input.groupScope ? [] : [{ targetKind: "project" as const, targetRef: String(input.projectId) }]),
        ...groupPaths.map((path): CredentialBindingTarget => ({ targetKind: "group", targetRef: path })),
        { targetKind: "system" },
      ];

  const bindings = (await input.store.listCredentialBindingsForTargets(targets))
    .filter(binding => !addonCredentialIssue(input, binding.credential));
  const currentNow = now();
  const depleted: CredentialBindingWithCredential[] = [];
  // Filter the existing routes after fallback expansion so personal and shared
  // pools, suspension and retained binding eligibility stay authoritative.
  const matchesRequest = (binding: CredentialBindingWithCredential) =>
    (input.retainedBindingId === undefined || binding.id === input.retainedBindingId) &&
    (!input.requireAgyOAuth || (binding.credential.agent === "addon-agy" && binding.credential.method === "oauth" &&
      binding.credential.addonLoginMethod === "interactive"));
  const candidates = credentialCandidatesForAgent(bindings, input.agent, input.onlyBindingId, depleted, currentNow)
    .filter((binding) => matchesRequest(binding) && (input.onlyBindingId === undefined || binding.id === input.onlyBindingId));

  const explicitId = actorless ? undefined : input.explicitCredentialId;
  if (actorless && input.explicitCredentialId !== undefined) {
    // Rerun/approve pass the inherited credentialId through unconditionally (v3 §3.1);
    // leaving a trace beats denying a run that simply has no trigger actor this time.
    context.exclusions.push({
      bindingId: "",
      credentialId: input.explicitCredentialId,
      targetKind: "system",
      reason: "explicit_not_allowed",
    });
  }

  if (explicitId !== undefined) {
    const explicitCandidates = candidates.filter((binding) => binding.credentialId === explicitId);
    if (explicitCandidates.length === 0) {
      context.exclusions.push({
        bindingId: "",
        credentialId: explicitId,
        targetKind: "system",
        reason: "explicit_not_allowed",
      });
      return { ok: false, reason: "explicit_not_allowed", retryable: false, exclusions: context.exclusions };
    }
    // The same credential may be bound at several layers; an explicit request is
    // about the credential, not about one binding, so every binding gets a chance.
    // Denying because the newest (say, group) binding lost membership while a valid
    // project binding exists would be an unretryable false negative.
    let sawUnavailable = false;
    for (const binding of explicitCandidates) {
      const verdict = await evaluateCandidate(context, binding);
      if (verdict === "ok") return okOf(binding, "explicit", context.exclusions);
      if (verdict === "unavailable") sawUnavailable = true;
    }
    if (sawUnavailable) {
      return { ok: false, reason: "access_check_unavailable", retryable: true, exclusions: context.exclusions };
    }
    return { ok: false, reason: "explicit_not_allowed", retryable: false, exclusions: context.exclusions };
  }

  const projectTarget = targets.find((target) => target.targetKind === "project" && target.targetRef !== undefined);
  const groupTargetRefs = targets
    .filter((target): target is { targetKind: "group"; targetRef: string } => target.targetKind === "group" && typeof target.targetRef === "string")
    .map((target) => target.targetRef);
  const projectNumericId = projectTarget?.targetRef !== undefined && /^\d+$/.test(projectTarget.targetRef)
    ? Number(projectTarget.targetRef)
    : undefined;
  const [projectSettings, groupSettingsRows] = await Promise.all([
    projectNumericId !== undefined && input.store.getProjectSettings
      ? input.store.getProjectSettings(projectNumericId)
      : Promise.resolve(undefined),
    groupTargetRefs.length > 0 && input.store.listGroupSettings
      ? input.store.listGroupSettings(groupTargetRefs)
      : Promise.resolve([]),
  ]);
  const groupDistributionByPath = new Map(
    groupSettingsRows.map((row) => [row.groupPath, row.credentialDistribution]),
  );

  const distributionModeFor = (target: CredentialBindingTarget): CredentialDistributionMode => {
    if (input.ignoreDistribution) return "priority";
    if (target.targetKind === "project") {
      return projectSettings?.credentialDistribution?.[input.agent] ?? "priority";
    }
    if (target.targetKind === "group" && target.targetRef) {
      return groupDistributionByPath.get(target.targetRef)?.[input.agent] ?? "priority";
    }
    return "priority";
  };

  const layers = targets.map((target) => ({
    source: target.targetKind,
    mode: distributionModeFor(target),
    matches: (binding: CredentialBindingWithCredential) => binding.targetKind === target.targetKind &&
      binding.targetRef === target.targetRef,
  }));

  for (const layer of layers) {
    let sawUnavailable = false;
    const layerCandidates = orderCandidatesByDistribution(
      candidates.filter(layer.matches),
      layer.mode,
      currentNow,
      input.random,
    );
    for (const binding of layerCandidates) {
      const verdict = await evaluateCandidate(context, binding);
      if (verdict === "ok") return okOf(binding, layer.source, context.exclusions);
      // An unavailable check does not abort the layer: one owner's 502 must not
      // take down a second, perfectly usable credential bound to the same project.
      if (verdict === "unavailable") sawUnavailable = true;
    }
    if (sawUnavailable) {
      // Across layers it does abort: descending would pick a broader-scoped
      // credential while a nearer one's validity is merely unknown.
      return { ok: false, reason: "access_check_unavailable", retryable: true, exclusions: context.exclusions };
    }
  }

  // Diagnose only after all usable routes fail. A depleted owner must never
  // delay a healthy fallback or disclose quota status after losing access.
  if (depleted.length && input.onlyBindingId === undefined && aggregateDenied(context.exclusions).reason === "no_binding") {
    for (const binding of depleted) {
      if (!matchesRequest(binding)) continue;
      if (await evaluateCandidate(context, binding) === "ok") {
        context.exclusions.push(exclusionOf(binding, "quota_exhausted"));
        const reset = quotaRetryAt(binding.quota, {
          shortPercent: binding.credential.reserveQuotaPercent, weeklyPercent: binding.credential.reserveQuotaWeeklyPercent,
        }, now());
        return { ok: false, reason: "quota_exhausted", retryable: false, exclusions: context.exclusions,
          ...(reset && { quotaRetryAt: reset }) };
      }
    }
  }
  return aggregateDenied(context.exclusions);
}

/** Projection into P1-8's attribution shape; drops method / layerRef / exclusions. */
export function credentialAttributionOf(result: CredentialResolutionOk): CredentialAttribution {
  return {
    credentialId: result.credentialId,
    ownerUsername: result.ownerUsername,
    label: result.label,
    source: result.source,
  };
}
