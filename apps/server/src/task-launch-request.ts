/**
 * Creation-time credential pre-resolution gate (#82 P2-2).
 *
 * The gate runs BEFORE the task exists. That ordering is the whole design:
 * every plan-chain site commits irreversible side effects (status-note
 * takeover, artifact implementation binding, approval transitions) around
 * `tryCreateTask`, so a gate placed after creation could only ever reject by
 * leaving a half-applied plan behind. Running first means a rejection leaves
 * nothing to roll back — the user binds a credential and re-sends the command.
 *
 * The consequence is that `providerPreResolved` cannot be written by the gate
 * itself: it is returned to the call site and written once, together with the
 * rest of `CreateTaskInput.payload`. A second write after creation would race
 * the auto-fix source aggregation and silently drop sources.
 *
 * The mode only labels audit rows and memo keys here: every deployment runs
 * enforce, so the gate always resolves.
 */

import type { AgentName, ActorIdentity, IssueRef, MergeRequestRef, ProjectRef, Task, TriggerType } from "@ci-agent/shared";

import { agyIssueLoginRequired, isAgyIssuePlan } from "./coding-agent-addons.ts";
import type { AppConfig } from "./config.ts";
import { credentialDeniedNoteText, quotaExhaustedMessage } from "./credential-attribution.ts";
import { credentialCandidatesForAgent } from "./credential-system-fallback.ts";
import {
  resolveCredential,
  type CredentialDeniedReason,
  type CredentialResolverCache,
  type CredentialResolverGitLab,
  type CredentialResolution,
  type CredentialResolutionSource,
} from "./credential-resolver.ts";
import { isAgentName } from "./default-agent.ts";
import {
  explicitFromSourceTask,
  groupPathFromProjectPath,
  resolveRunPreference,
  type ResolvedRunPreference,
} from "./preference-resolver.ts";
import type { LaunchRunnerSupport, LaunchRunnerSupportInput } from "./launch-runner-support.ts";
import { providerRequestFromTask, type ProviderLaunchRequest } from "./provider-config.ts";
import { createTerminalStatusNote, type StatusReporter } from "./status-note.ts";
import type { CredentialBindingTarget, CredentialMethod, TaskStore } from "./store.ts";
import type { TaskAuthCredentialSource } from "@ci-agent/shared";

/** How long the whole credential pre-resolution may take before it counts as denied. */
export const PRE_RESOLVE_TIMEOUT_MS = 5_000;
/**
 * Window in which the same (project, agent, actor, explicit credential) reuses
 * its preflight verdict. Deliberately small: it only absorbs redeliveries of a
 * single event, and must never be load-bearing for credential-change
 * visibility.
 */
export const PREFLIGHT_MEMO_TTL_MS = 10_000;
/** One denied record task and one note per (project, mr/issue, agent) per window. */
export const DENIED_RECORD_THROTTLE_MS = 30 * 60_000;

/** What the trigger explicitly asked for. A resolved default must never land here. */
export interface ExplicitLaunchRequest {
  agent?: AgentName;
  model?: string;
  effort?: string;
  credentialId?: string;
}

export interface ProviderPreResolved {
  agent: AgentName;
  model?: string;
  effort?: string;
  credentialId?: string;
  ownerUsername?: string;
  method?: CredentialMethod;
  source?: TaskAuthCredentialSource;
  /** Set when the preference layer names a different agent than the one being created (see below). */
  preferenceAgentMismatch?: AgentName;
  /** The concrete reason stays in the payload and the audit log; it never reaches GitLab. */
  denied?: { reason: CredentialDeniedReason; retryable: boolean };
  resolvedAt: string;
}

export interface LaunchIntent {
  project: ProjectRef;
  mergeRequest?: MergeRequestRef;
  issue?: IssueRef;
  /** The value the site is about to write to `CreateTaskInput.agent`, defaults already applied. */
  agent: AgentName;
  /**
   * True when `intent.agent` is itself the product of a resolution — an open
   * session's `askAgent`, or an agent this gate already obeyed at reservation
   * time — so the gate must not re-obey the preference layer and resolves for
   * `intent.agent` verbatim.
   */
  lockAgent?: boolean;
  trigger: TriggerType;
  command?: Task["command"];
  explicit: ExplicitLaunchRequest;
  triggerActor?: ActorIdentity;
  mrApproval?: LaunchRunnerSupportInput["mrApproval"];
  /** The site's `headSha`; part of the denied record's stable dedupe dimension. */
  headSha?: string;
  /**
   * 任务将带的 payload 里入队前已知的部分（阶段二 2.0 E2a）：带上一次上下文的续接要给，运行环境判定据此细分支持情况、
   * 决定是否跟随上一个任务的运行环境。不给按没有续接判定。
   */
  payload?: unknown;
}

export type PreflightResult =
  | {
    admit: true;
    payload: { providerPreResolved?: ProviderPreResolved };
  }
  | {
    admit: false;
    blockedTaskId?: string;
    noteText: string;
    quotaRetryAt?: string;
    /** 运行环境拒绝（阶段二 2.0 E2a）：这种任务在它会路由到的运行环境下不支持；noteText 是给用户的说明，不建任何任务行。 */
    runnerUnsupported?: true;
  };

export interface TaskLaunchGateDeps {
  config: Pick<AppConfig, "agentAuthManagerUsers" | "codingAgentAddons">;
  store: TaskStore;
  gitlab: CredentialResolverGitLab;
  /** Must come from `createCredentialResolverCache()`; the brand makes fakes a compile error. */
  cache: CredentialResolverCache;
  statusReporter?: StatusReporter;
  logger?: { info(msg: string): void; warn(obj: unknown, msg: string): void };
  now?: () => number;
  timeoutMs?: number;
  /** 0 disables the preflight memo. */
  memoTtlMs?: number;
  /**
   * 运行环境判定（阶段二 2.0 E2a，launch-runner-support.ts）：在凭证判定之前调用，拒绝时直接返回、不建任务行。
   * 不给时不判定（测试装配）；生产由 index.ts 交按路由决定函数判定的实现。
   */
  runnerSupport?: LaunchRunnerSupport;
}

export interface TaskLaunchGate {
  preflight(intent: LaunchIntent): Promise<PreflightResult>;
  /** Check an already selected agent before reserving a review, without resolving credentials or creating audit tasks. */
  runnerRefusal?(intent: LaunchIntent): Promise<Extract<PreflightResult, { admit: false }> | undefined>;
  /** System settings must show and mutate the same eligible binding a task would use. */
  resolveSystemCredential?(
    agent: AgentName,
    methods?: readonly CredentialMethod[],
  ): Promise<CredentialResolution>;
  /** Credential routing pages use the same owner/scope eligibility as task launch. */
  resolveTargetCredential?(
    agent: AgentName,
    target: CredentialBindingTarget,
    bindingId?: string,
  ): Promise<CredentialResolution>;
  /** Inherited routes. A retained task may check only its original grant, with live owner access. */
  resolveScopeCredential?(
    agent: AgentName,
    target: CredentialBindingTarget,
    projectPath?: string,
    retainedBindingId?: string,
  ): Promise<CredentialResolution>;
  /**
   * The effective agent for a launch whose task does not exist yet. The main
   * review path reserves its store row BEFORE any preflight could run, so it
   * must learn the obeyed agent up front in order to reserve — and later
   * create — the task with the agent that will actually run.
   *
   * Returns the preference layer's agent only when the obey branch of
   * `preflight` would apply it (no explicit agent, no `lockAgent`)
   * AND it differs from `intent.agent`. Every other outcome — an explicit agent, a locked agent, a failed or timed-out resolution, or a
   * preference equal to the launch agent — is `undefined`, meaning "proceed
   * with `intent.agent`".
   *
   * Deliberately not memoized: the call site runs it once per review task and
   * then goes through `preflight` with `lockAgent`, so there is no redelivery
   * burst for a cache here to absorb.
   */
  resolvePreferredAgent(intent: LaunchIntent): Promise<AgentName | undefined>;
}

function nonBlank(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Explicit intent → payload fragment, spread by the caller as
 * `...buildProviderRequest(explicit)`. An all-empty request produces no key at
 * all rather than an empty object, so a label-triggered task's payload stays
 * byte-identical to what it is today.
 */
export function buildProviderRequest(
  explicit: ExplicitLaunchRequest,
): { providerRequest?: ProviderLaunchRequest } {
  const request: ProviderLaunchRequest = {};
  if (explicit.agent !== undefined && isAgentName(explicit.agent)) request.agent = explicit.agent;
  const model = nonBlank(explicit.model);
  if (model !== undefined) request.model = model;
  const effort = nonBlank(explicit.effort);
  if (effort !== undefined) request.effort = effort;
  const credentialId = nonBlank(explicit.credentialId);
  if (credentialId !== undefined) request.credentialId = credentialId;
  return Object.keys(request).length > 0 ? { providerRequest: request } : {};
}

/**
 * `buildProviderRequest` for a rerun, preserving the source task's legacy
 * `provider` field.
 *
 * `provider` predates this rollout and is not part of `ExplicitLaunchRequest`,
 * so a plain `buildProviderRequest(explicit)` would drop it and silently move
 * a task off the copilot channel the first time someone clicks "run again".
 */
export function buildRerunProviderRequest(
  sourceTask: { payload?: unknown },
  explicit: ExplicitLaunchRequest,
): { providerRequest?: ProviderLaunchRequest } {
  const built = buildProviderRequest(explicit);
  const provider = providerRequestFromTask({ payload: sourceTask.payload })?.provider;
  if (provider === undefined) {
    return built;
  }
  return { providerRequest: { ...built.providerRequest, provider } };
}

export function providerPreResolvedFromTask(task: { payload: unknown }): ProviderPreResolved | undefined {
  const payload = task.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const raw = (payload as { providerPreResolved?: unknown }).providerPreResolved;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const agent = record["agent"];
  const resolvedAt = nonBlank(record["resolvedAt"]);
  if (typeof agent !== "string" || !isAgentName(agent) || resolvedAt === undefined) return undefined;
  const result: ProviderPreResolved = { agent, resolvedAt };
  for (const key of ["model", "effort", "credentialId", "ownerUsername"] as const) {
    const value = nonBlank(record[key]);
    if (value !== undefined) result[key] = value;
  }
  const method = nonBlank(record["method"]);
  if (method !== undefined) result.method = method as CredentialMethod;
  const source = nonBlank(record["source"]);
  if (source !== undefined) result.source = source as TaskAuthCredentialSource;
  const mismatch = record["preferenceAgentMismatch"];
  if (typeof mismatch === "string" && isAgentName(mismatch)) result.preferenceAgentMismatch = mismatch;
  const denied = record["denied"];
  if (denied && typeof denied === "object" && !Array.isArray(denied)) {
    const reason = nonBlank((denied as Record<string, unknown>)["reason"]);
    if (reason !== undefined) {
      result.denied = {
        reason: reason as CredentialDeniedReason,
        retryable: (denied as Record<string, unknown>)["retryable"] === true,
      };
    }
  }
  return result;
}

/**
 * rerun: derive the explicit four-tuple from the source task.
 *
 * `agent`/`model`/`effort` are delegated to P1b-2 so the "switching agent drops
 * model/effort" rule stays in one place. `credentialId` is read independently
 * and is NOT subject to that rule: an explicit credential follows the person,
 * not the CLI, and whether it is still usable is the resolver's call.
 */
export function explicitLaunchFromSourceTask(
  sourceTask: { agent?: unknown; payload?: unknown },
  overrides?: ExplicitLaunchRequest,
): ExplicitLaunchRequest {
  const base = explicitFromSourceTask(sourceTask, {
    ...(overrides?.agent !== undefined ? { agent: overrides.agent } : {}),
    ...(overrides?.model !== undefined ? { model: overrides.model } : {}),
    ...(overrides?.effort !== undefined ? { effort: overrides.effort } : {}),
  });
  const explicit: ExplicitLaunchRequest = { ...base };
  const credentialId = nonBlank(overrides?.credentialId) ??
    providerRequestFromTask({ payload: sourceTask.payload })?.credentialId;
  if (credentialId !== undefined) explicit.credentialId = credentialId;
  return explicit;
}

interface MemoEntry {
  at: number;
  /** Only the resolution product is memoized; audits and record tasks are not. */
  resolution: { preResolved: ProviderPreResolved } | { denied: DeniedOutcome };
}

interface DeniedOutcome {
  reason: CredentialDeniedReason;
  retryable: boolean;
  quotaRetryAt?: string;
  preResolved: ProviderPreResolved;
}

function throttleKeyOf(intent: LaunchIntent, agent: AgentName): string {
  const target = intent.mergeRequest ? `mr:${intent.mergeRequest.iid}` : intent.issue ? `issue:${intent.issue.iid}` : "-";
  return `${intent.project.id}|${target}|${agent}`;
}

function memoKeyOf(intent: LaunchIntent): string {
  // Keyed on the ORIGINAL intent, deliberately. Within the TTL window the
  // resolution product — including the obeyed agent — is a deterministic
  // function of the intent (same scope chain, same preference rows), so the
  // pre-obey intent is already a complete cache key. Deriving the key from the
  // effective agent would mean running the very resolution the memo exists to
  // skip.
  //
  // The lock state is its own axis, and leaving it out once let a locked
  // intent consume a neighbouring obey verdict: an unlocked `/review` caches
  // `preResolved.agent = <preferred>` under (…|codex|…), and a `/ask` that
  // locked codex 10s later hit that entry and was handed the preferred
  // agent's pre-resolution — exactly what `lockAgent` exists to prevent. The
  // reverse leak (a locked verdict denying an obey launch that would have
  // admitted) is the same bug mirrored, so both directions key separately.
  return [
    intent.project.id,
    intent.project.pathWithNamespace, // A transfer changes group inheritance without changing the ID.
    intent.agent,
    intent.explicit.agent ?? "-", // Explicit selection bypasses preference-agent resolution.
    intent.triggerActor?.gitlabUserId ?? "-",
    intent.explicit.credentialId ?? "-",
    intent.lockAgent === true ? "locked" : "open",
    isAgyIssuePlan(intent) ? "agy-issue" : "default",
  ].join("|");
}

/**
 * Rejects with a sentinel rather than resolving so a real resolution that
 * happens to return `undefined` cannot be mistaken for a timeout.
 */
const TIMED_OUT = Symbol("pre-resolve-timeout");

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createTaskLaunchGate(deps: TaskLaunchGateDeps): TaskLaunchGate {
  const now = deps.now ?? Date.now;
  const memoTtlMs = deps.memoTtlMs ?? PREFLIGHT_MEMO_TTL_MS;
  const timeoutMs = deps.timeoutMs ?? PRE_RESOLVE_TIMEOUT_MS;
  const memo = new Map<string, MemoEntry>();
  /** Last time a denied record task + note was produced for a (project, target, agent). */
  const throttle = new Map<string, number>();

  const log = deps.logger;

  /**
   * Both maps are keyed by (project × agent × actor × credential × target), an
   * unbounded product on a long-lived server. Entries are only useful inside
   * their own window, so a sweep on every miss keeps them bounded without a
   * timer: a miss is exactly when new keys are about to be added.
   */
  function sweepExpired(): void {
    const at = now();
    for (const [key, entry] of memo) {
      if (at - entry.at >= memoTtlMs) memo.delete(key);
    }
    for (const [key, lastAt] of throttle) {
      if (at - lastAt >= DENIED_RECORD_THROTTLE_MS) throttle.delete(key);
    }
  }

  /**
   * The exact condition under which the preference agent is obeyed: the
   * trigger did not name an agent, and the site has not already
   * resolved one (`lockAgent`). Shared by `resolveOnce`'s serial branch and
   * `resolvePreferredAgent` so the two can never disagree about when obeying
   * applies.
   */
  function obeysPreferredAgent(intent: LaunchIntent): boolean {
    return intent.explicit.agent === undefined && intent.lockAgent !== true;
  }

  /**
   * The preference lookup the obey flow runs, shared by `resolveOnce`'s serial
   * branch and `resolvePreferredAgent` so both construct the IDENTICAL
   * resolution — same explicit fields, same scope chain, same fallback, same
   * failure swallowing — and can never drift. The parallel path keeps its own
   * inline copy: its structure is byte-stable, and the preference-agent
   * mismatch recording hangs off it.
   */
  function obeyPreferenceLookup(intent: LaunchIntent): Promise<ResolvedRunPreference | undefined> {
    const groupPath = groupPathFromProjectPath(intent.project.pathWithNamespace);
    return resolveRunPreference({
      store: deps.store,
      explicit: {
        ...(intent.explicit.agent !== undefined ? { agent: intent.explicit.agent } : {}),
        ...(intent.explicit.model !== undefined ? { model: intent.explicit.model } : {}),
        ...(intent.explicit.effort !== undefined ? { effort: intent.explicit.effort } : {}),
      },
      scope: {
        projectId: String(intent.project.id),
        ...(groupPath !== undefined ? { groupPath } : {}),
      },
      fallbackAgent: intent.agent,
    }).catch((error: unknown) => {
      // Fail-open: a preference failure costs the layering (and model/effort)
      // and falls back to `intent.agent` rather than changing the credential verdict.
      log?.warn({ err: error }, "run preference resolution failed during launch preflight");
      return undefined;
    });
  }

  /**
   * The serial (obey) half of `resolveOnce`.
   *
   * The preference layer's agent is obeyed, which forces the order: the
   * credential lookup's `agent` argument IS the preference result, so it can
   * only start once the preference has settled. The total budget is therefore
   * two `timeoutMs` (one per stage) instead of the parallel path's one — no
   * new constant; the second window is only ever spent on this branch.
   *
   * The preference side fails OPEN, deliberately unlike the credential side
   * below: a preference that throws, hangs, or names an unknown agent falls
   * back to `intent.agent` instead of blocking a launch over preference-layer
   * data. `preferenceAgentMismatch` is never set here — the preference agent
   * was obeyed, so there is no disagreement left to record.
   */
  async function preferredRun(intent: LaunchIntent): Promise<ResolvedRunPreference | undefined> {
    if (!obeysPreferredAgent(intent)) return;
    // Serial worst case is 2x `timeoutMs` — 10s at the 5s default, which
    // already brushes GitLab's ~10s webhook delivery deadline, so a doubly
    // slow preflight can cost the delivery's reply (the task still resolves
    // and the redelivery hits the memo). A preference hang is not randomly
    // distributed either: it clusters at DB-pressure moments, exactly when
    // the credential stage below will also be at its slowest, so the two
    // windows realistically stack rather than alternate. Accepted only on
    // this obey branch; the parallel path (explicit or locked agent) stays
    // bounded by one window.
    const racedPreference = await withTimeout(obeyPreferenceLookup(intent), timeoutMs);
    if (racedPreference === TIMED_OUT) {
      log?.warn({ projectId: intent.project.id }, "run preference resolution timed out during launch preflight");
    }
    const preference = racedPreference === TIMED_OUT ? undefined : racedPreference;
    if (preference && !isAgentName(preference.agent)) {
      log?.warn(
        { preferenceAgent: preference.agent, taskAgent: intent.agent, projectId: intent.project.id },
        "run preference resolved an unknown agent during launch preflight; keeping the launch agent",
      );
      return;
    }
    return preference;
  }

  async function resolveObeying(
    intent: LaunchIntent,
    actorUserId: number | undefined,
    preference: ResolvedRunPreference | undefined,
  ): Promise<MemoEntry["resolution"]> {
    const effective = preference?.agent ?? intent.agent;
    // Second window of the serial budget above: this stage gets a FULL
    // `timeoutMs` of its own, not the remainder, which is what makes the 2x
    // worst case real — after a preference hang burned the first window, the
    // credential query may still legitimately need most of its own (a just-
    // recovered DB drains slowly).
    const raced = await withTimeout(resolveCredential({
      agent: effective,
      requireAgyOAuth: isAgyIssuePlan(intent),
      codingAgentAddons: deps.config.codingAgentAddons,
      projectId: intent.project.id,
      projectPath: intent.project.pathWithNamespace,
      ...(intent.explicit.credentialId !== undefined ? { explicitCredentialId: intent.explicit.credentialId } : {}),
      actorless: actorUserId === undefined,
      ...(deps.config.agentAuthManagerUsers ? { agentAuthManagerUsers: deps.config.agentAuthManagerUsers } : {}),
      store: deps.store,
      gitlab: deps.gitlab,
      cache: deps.cache,
      now,
      ...(log ? { logger: log } : {}),
    }), timeoutMs);

    const resolvedAt = new Date(now()).toISOString();
    const base: ProviderPreResolved = {
      // The obeyed agent, not `intent.agent`: this snapshot is what the task
      // detail view and every denied-record key below are named after.
      agent: effective,
      ...(preference?.model !== undefined ? { model: preference.model } : {}),
      ...(preference?.effort !== undefined ? { effort: preference.effort } : {}),
      resolvedAt,
    };

    if (raced === TIMED_OUT) {
      // Same as the parallel branch: the timer stops a hang from pinning the
      // webhook handler, and the verdict is a retryable denial that
      // `preflight` hands to the worker gate rather than recording as BLOCKED.
      const denied: DeniedOutcome = {
        reason: "access_check_unavailable",
        retryable: true,
        preResolved: { ...base, denied: { reason: "access_check_unavailable", retryable: true } },
      };
      return { denied };
    }

    if (raced.ok) {
      return {
        preResolved: {
          ...base,
          credentialId: raced.credentialId,
          ownerUsername: raced.ownerUsername,
          method: raced.method,
          source: raced.source as CredentialResolutionSource,
        },
      };
    }
    return {
      denied: {
        reason: raced.reason,
        retryable: raced.retryable,
        quotaRetryAt: raced.quotaRetryAt,
        preResolved: { ...base, denied: { reason: raced.reason, retryable: raced.retryable } },
      },
    };
  }

  async function resolveOnce(
    intent: LaunchIntent,
    preferred: ResolvedRunPreference | undefined,
  ): Promise<MemoEntry["resolution"]> {
    const groupPath = groupPathFromProjectPath(intent.project.pathWithNamespace);
    const actorUserId = intent.triggerActor?.gitlabUserId;

    if (obeysPreferredAgent(intent)) {
      // Obey branch: the preference agent IS the agent this launch will run,
      // so the credential cannot be resolved in parallel with it.
      return await resolveObeying(intent, actorUserId, preferred);
    }

    // Both queries are started together: the preference lookup contributes only
    // display fields, so making it serial would add latency to the webhook path
    // for data nothing branches on.
    const preferencePromise = resolveRunPreference({
      store: deps.store,
      explicit: {
        ...(intent.explicit.agent !== undefined ? { agent: intent.explicit.agent } : {}),
        ...(intent.explicit.model !== undefined ? { model: intent.explicit.model } : {}),
        ...(intent.explicit.effort !== undefined ? { effort: intent.explicit.effort } : {}),
      },
      scope: {
        projectId: String(intent.project.id),
        ...(groupPath !== undefined ? { groupPath } : {}),
      },
      fallbackAgent: intent.agent,
    }).catch((error: unknown) => {
      // Display-only: a failure costs model/effort in the task detail view and
      // must not change the credential verdict.
      log?.warn({ err: error }, "run preference resolution failed during launch preflight");
      return undefined;
    });

    const credentialPromise = resolveCredential({
      agent: intent.agent,
      requireAgyOAuth: isAgyIssuePlan(intent),
      codingAgentAddons: deps.config.codingAgentAddons,
      projectId: intent.project.id,
      projectPath: intent.project.pathWithNamespace,
      ...(intent.explicit.credentialId !== undefined ? { explicitCredentialId: intent.explicit.credentialId } : {}),
      actorless: actorUserId === undefined,
      ...(deps.config.agentAuthManagerUsers ? { agentAuthManagerUsers: deps.config.agentAuthManagerUsers } : {}),
      store: deps.store,
      gitlab: deps.gitlab,
      cache: deps.cache,
      now,
      ...(log ? { logger: log } : {}),
    });

    // Both timers are armed here, before the first await, so the whole
    // preflight is bounded by one `timeoutMs` rather than two sequential ones.
    const racedCredential = withTimeout(credentialPromise, timeoutMs);
    const racedPreferenceP = withTimeout(preferencePromise, timeoutMs);

    const raced = await racedCredential;
    // Timed independently rather than admitted as display-only: both queries
    // share one connection pool, so a pool that hangs (rather than throws)
    // leaves this promise pending forever and pins the webhook handler — the
    // exact failure the credential timeout above exists to prevent. Losing the
    // preference costs model/effort in the task detail view and nothing else.
    const racedPreference = await racedPreferenceP;
    if (racedPreference === TIMED_OUT) {
      log?.warn({ projectId: intent.project.id }, "run preference resolution timed out during launch preflight");
    }
    const preference = racedPreference === TIMED_OUT ? undefined : racedPreference;
    const resolvedAt = new Date(now()).toISOString();
    const base: ProviderPreResolved = {
      agent: intent.agent,
      ...(preference?.model !== undefined ? { model: preference.model } : {}),
      ...(preference?.effort !== undefined ? { effort: preference.effort } : {}),
      resolvedAt,
    };
    if (preference && preference.agent !== intent.agent) {
      // The credential is always resolved for the agent that will actually run,
      // so a preference row naming another agent is recorded, not obeyed.
      base.preferenceAgentMismatch = preference.agent;
      log?.warn(
        { preferenceAgent: preference.agent, taskAgent: intent.agent, projectId: intent.project.id },
        "run preference agent differs from the agent the task will run",
      );
    }

    if (raced === TIMED_OUT) {
      // The timer exists so a half-dead GitLab members API cannot pin the
      // webhook handler. Reported as a retryable `access_check_unavailable`
      // rather than admitted outright, so enforce admits with the denial
      // recorded in the payload; the worker gate re-resolves and is the actual
      // enforcement point.
      const denied: DeniedOutcome = {
        reason: "access_check_unavailable",
        retryable: true,
        preResolved: { ...base, denied: { reason: "access_check_unavailable", retryable: true } },
      };
      return { denied };
    }

    if (raced.ok) {
      return {
        preResolved: {
          ...base,
          credentialId: raced.credentialId,
          ownerUsername: raced.ownerUsername,
          method: raced.method,
          source: raced.source as CredentialResolutionSource,
        },
      };
    }
    return {
      denied: {
        reason: raced.reason,
        retryable: raced.retryable,
        quotaRetryAt: raced.quotaRetryAt,
        preResolved: { ...base, denied: { reason: raced.reason, retryable: raced.retryable } },
      },
    };
  }

  async function writeDeniedAudit(intent: LaunchIntent, denied: DeniedOutcome, taskId?: string): Promise<void> {
    await deps.store.createAuditEvent({
      action: "credential_denied",
      source: "system",
      // Same JSON-object shape as the worker gate's `credentialDeniedAuditRecord`,
      // so P4-1 can parse one format for every `credential_denied` row. `source`
      // is a closed union and cannot name the trigger path, hence `via`.
      result: JSON.stringify({
        reason: denied.reason,
        retryable: denied.retryable,
        // The agent the launch was actually denied for. Under enforce-obey
        // this is the preference agent, not the site default — an operator
        // deciding which credential to bind needs to know which agent came up
        // short.
        requestedAgent: denied.preResolved.agent,
        ...(intent.explicit.credentialId !== undefined
          ? { explicitCredentialId: intent.explicit.credentialId }
          : {}),
        via: "pre-resolve",
      }),
      projectId: intent.project.id,
      // The actor is what tells an operator WHO to bind a credential for.
      // `ownerUsername` is deliberately absent: `AuditEvent` has no such
      // column, and a denial never has a winning owner to name anyway — the
      // skipped candidates live in the resolver's `exclusions`, which P2-11
      // owns.
      ...(intent.triggerActor ? { actor: intent.triggerActor } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      ...(intent.mergeRequest ? { mergeRequestIid: intent.mergeRequest.iid } : {}),
      ...(intent.issue ? { issueIid: intent.issue.iid } : {}),
      ...(intent.explicit.credentialId !== undefined ? { credentialId: intent.explicit.credentialId } : {}),
    }).catch((error: unknown) => {
      log?.warn({ err: error }, "failed to record credential_denied audit event");
      return undefined;
    });
  }

  /**
   * Enforce-mode rejection bookkeeping.
   *
   * The one invariant this function exists to hold: the gate may only ever
   * touch a task it created itself. That is now structural rather than
   * defensive — the `credential-denied:` dedupe suffix cannot collide with any
   * real site's key, and a `terminalStatus` input skips the merge-request
   * exclusivity check entirely, so `tryCreateTask` can only ever hand back a
   * previous record of this same gate.
   */
  async function recordDenied(intent: LaunchIntent, denied: DeniedOutcome, noteText: string): Promise<string | undefined> {
    // The effective agent: under enforce-obey the credential was resolved for
    // the preference agent, so the record task, the throttle window, the
    // dedupe key and the operator log must all name THAT agent. Keying any of
    // them on `intent.agent` would let two different preferred agents on the
    // same merge request collide on one record, one note and one window.
    const agent = denied.preResolved.agent;
    const throttleKey = throttleKeyOf(intent, agent);
    const lastAt = throttle.get(throttleKey);
    if (lastAt !== undefined && now() - lastAt < DENIED_RECORD_THROTTLE_MS) {
      await writeDeniedAudit(intent, denied, undefined);
      return undefined;
    }

    let result;
    try {
      result = await deps.store.tryCreateTask({
        trigger: intent.trigger,
        project: intent.project,
        ...(intent.mergeRequest ? { mergeRequest: intent.mergeRequest } : {}),
        ...(intent.issue ? { issue: intent.issue } : {}),
        agent,
        ...(intent.command ? { command: intent.command } : {}),
        payload: {
          ...buildProviderRequest(intent.explicit),
          providerPreResolved: denied.preResolved,
        },
        ...(intent.triggerActor ? { triggerActor: intent.triggerActor } : {}),
        ...(intent.headSha !== undefined ? { headSha: intent.headSha } : {}),
        // Terminal from the very first write. A PENDING record — even for the
        // few milliseconds between create and a follow-up status update —
        // is visible to `listRecoverableProcessTasks`, which enqueues every
        // PENDING task unconditionally every 60s; the reclaim sweep would then
        // run the very launch this gate just refused, on a payload that has no
        // webhook body.
        terminalStatus: "BLOCKED_CREDENTIAL_SCOPE",
        errorMessage: noteText,
        statusNoteState: "CREATING",
        // Stable, timestamp-free: repeat deliveries for the same head collide
        // with the BLOCKED record they already produced instead of minting a
        // new task and a new merge-request discussion per webhook.
        dedupeSuffix: `credential-denied:${agent}:${intent.headSha ?? "-"}`,
      });
    } catch (error) {
      log?.warn({ err: error }, "failed to create credential denial record task");
      await writeDeniedAudit(intent, denied, undefined);
      return undefined;
    }

    if (!result.created) {
      await writeDeniedAudit(intent, denied, result.task.id);
      return undefined;
    }

    const taskId = result.task.id;
    throttle.set(throttleKey, now());
    // Not exported to GitLab, so this is the one place the concrete reason is
    // visible to an operator before the task-detail work lands downstream.
    // The agent is spelled out because under obey it can differ from every
    // default the operator sees in the console.
    await deps.store.addLog(
      taskId,
      "system",
      `Credential scope denied before launch: agent=${agent} reason=${denied.reason} retryable=${denied.retryable}`,
    ).catch(() => undefined);

    const noteWritten = await createTerminalStatusNote(
      result.task,
      "BLOCKED_CREDENTIAL_SCOPE",
      [noteText],
      deps.store,
      deps.statusReporter,
    );
    if (noteWritten) {
      // Clears the `CREATING` marker seeded at creation. Failing here is
      // harmless — the task is already terminal, so the worst case is one
      // redundant pass of the terminal-note recovery sweep.
      await deps.store.updateTask(taskId, { reportStatus: "SUPPRESSED" }).catch((error: unknown) => {
        log?.warn({ err: error }, "failed to mark credential denial note as reported");
        return undefined;
      });
    }

    await writeDeniedAudit(intent, denied, taskId);
    return taskId;
  }

  async function runnerRefusal(intent: LaunchIntent): Promise<Extract<PreflightResult, { admit: false }> | undefined> {
    const support = await deps.runnerSupport?.(intent);
    if (support?.status === "rejected") return { admit: false, noteText: support.reason, runnerUnsupported: true };
  }

  return {
    runnerRefusal,
    async preflight(intent: LaunchIntent): Promise<PreflightResult> {
      const memoKey = memoKeyOf(intent);
      const cached = memoTtlMs > 0 ? memo.get(memoKey) : undefined;
      let resolution = cached && now() - cached.at < memoTtlMs ? cached.resolution : undefined;
      const preference = resolution ? undefined : await preferredRun(intent);
      // Only the credential requirement is memoized. Recheck each operation
      // and context against the same agent the credential lookup will use.
      const effective = resolution
        ? ("denied" in resolution ? resolution.denied : resolution).preResolved.agent
        : preference?.agent ?? intent.agent;
      const refusal = await runnerRefusal({ ...intent, agent: effective });
      if (refusal) return refusal;
      if (!resolution) {
        if (cached) memo.delete(memoKey);
        sweepExpired();
        try {
          resolution = await resolveOnce(intent, preference);
        } catch (error) {
          // Deliberately the opposite of the timeout branch: a thrown error is
          // a definite "resolution did not happen", usually transient, and
          // turning a database blip into a user-visible BLOCKED task plus a
          // merge-request note costs far more than admitting. The worker gate
          // (P2-3) re-resolves and is the actual enforcement point.
          log?.warn({ err: error }, "credential pre-resolution failed; admitting task");
          if (effective !== intent.agent) {
            const fallbackRefusal = await runnerRefusal(intent);
            if (fallbackRefusal) return fallbackRefusal;
          }
          return { admit: true, payload: {} };
        }
        // An exhausted window can reset before this memo expires, and denied launches never reach the worker.
        if (memoTtlMs > 0 && !("denied" in resolution && resolution.denied.reason === "quota_exhausted")) {
          memo.set(memoKey, { at: now(), resolution });
        }
      }

      if ("preResolved" in resolution) {
        return { admit: true, payload: { providerPreResolved: resolution.preResolved } };
      }

      const denied = resolution.denied;
      if (denied.retryable) {
        // "Could not check" is not "not allowed": a cold resolver cache right
        // after a restart, or a slow GitLab members API, used to turn into a
        // permanent BLOCKED record plus a "no credential bound" note on a
        // project that has one. The worker gate (P2-3) re-resolves with its
        // own bounded retry and still blocks if the check never recovers, so
        // admitting here hands the verdict to the enforcement point instead of
        // deciding it on a transient. No audit row: the gate writes the one
        // that matters if it ends up denying.
        log?.warn(
          { projectId: intent.project.id, agent: denied.preResolved.agent, reason: denied.reason },
          "credential pre-resolution could not be completed; admitting task for the worker gate to decide",
        );
        return { admit: true, payload: { providerPreResolved: denied.preResolved } };
      }

      const noteText = denied.reason === "quota_exhausted" ? quotaExhaustedMessage(denied.quotaRetryAt)
        : denied.reason === "no_binding" && isAgyIssuePlan(intent) ? agyIssueLoginRequired : credentialDeniedNoteText();
      const blockedTaskId = await recordDenied(intent, denied, noteText);
      return {
        admit: false,
        ...(blockedTaskId !== undefined ? { blockedTaskId } : {}),
        ...(denied.quotaRetryAt && { quotaRetryAt: denied.quotaRetryAt }),
        noteText,
      };
    },

    async resolvePreferredAgent(intent: LaunchIntent): Promise<AgentName | undefined> {
      const preference = await preferredRun(intent);
      return preference?.agent !== intent.agent ? preference?.agent : undefined;
    },

    async resolveSystemCredential(
      agent: AgentName,
      methods?: readonly CredentialMethod[],
    ): Promise<CredentialResolution> {
      const allowed = methods === undefined ? undefined : new Set(methods);
      return resolveCredential({
        agent,
        codingAgentAddons: deps.config.codingAgentAddons,
        projectId: "system",
        projectPath: "",
        actorless: true,
        ...(deps.config.agentAuthManagerUsers !== undefined
          ? { agentAuthManagerUsers: deps.config.agentAuthManagerUsers }
          : {}),
        store: allowed === undefined
          ? deps.store
          : {
            listCredentialBindingsForTargets: async (targets) => {
              const candidates = credentialCandidatesForAgent(
                await deps.store.listCredentialBindingsForTargets(targets),
                agent,
              );
              const exact = candidates.filter((binding) => binding.runnerAgent !== undefined);
              return (exact.length > 0 ? exact : candidates)
                .filter((binding) => allowed.has(binding.credential.method));
            },
          },
        gitlab: deps.gitlab,
        cache: deps.cache,
        now,
        ...(log ? { logger: log } : {}),
      });
    },

    async resolveScopeCredential(agent, target, projectPath = "", retainedBindingId): Promise<CredentialResolution> {
      return resolveCredential({
        agent,
        codingAgentAddons: deps.config.codingAgentAddons,
        projectId: target.targetRef ?? "system",
        projectPath,
        ...(target.targetKind === "group" ? { groupScope: target.targetRef! } : {}),
        ...(target.targetKind === "system" ? { actorless: true } : {}),
        ...(deps.config.agentAuthManagerUsers !== undefined
          ? { agentAuthManagerUsers: deps.config.agentAuthManagerUsers }
          : {}),
        store: deps.store,
        gitlab: deps.gitlab,
        ...(retainedBindingId === undefined ? { cache: deps.cache } : { retainedBindingId, requireLiveAccess: true as const }),
        now,
        ...(log ? { logger: log } : {}),
      });
    },

    async resolveTargetCredential(
      agent: AgentName,
      target: CredentialBindingTarget,
      bindingId?: string,
    ): Promise<CredentialResolution> {
      return resolveCredential({
        agent,
        codingAgentAddons: deps.config.codingAgentAddons,
        projectId: target.targetRef ?? "system",
        projectPath: "",
        onlyTarget: target,
        ignoreDistribution: true,
        ...(bindingId === undefined ? {} : { onlyBindingId: bindingId }),
        ...(deps.config.agentAuthManagerUsers !== undefined
          ? { agentAuthManagerUsers: deps.config.agentAuthManagerUsers }
          : {}),
        store: deps.store,
        gitlab: deps.gitlab,
        cache: deps.cache,
        now,
        ...(log ? { logger: log } : {}),
      });
    },
  };
}

/**
 * Runs the gate, or admits unconditionally when the deployment has none.
 *
 * Every creation site goes through this rather than calling `preflight`
 * directly, so the no-gate shape is written once and cannot drift into a
 * literal that TypeScript widens back to the union.
 */
export async function preflightLaunch(
  gate: TaskLaunchGate | undefined,
  intent: LaunchIntent,
): Promise<PreflightResult> {
  if (!gate) {
    return { admit: true, payload: {} };
  }
  return await gate.preflight(intent);
}

/** Denied reply body shared by every creation site, so console and audit agree. */export function deniedLaunchBody(result: Extract<PreflightResult, { admit: false }>): Record<string, unknown> {
  if (result.runnerUnsupported) return { status: "blocked", reason: "runner_environment_unsupported", message: result.noteText };
  return {
    status: "blocked",
    reason: "credential_scope_denied",
    ...(result.quotaRetryAt && { quotaRetryAt: result.quotaRetryAt }),
    ...(result.blockedTaskId !== undefined ? { taskId: result.blockedTaskId } : {}),
  };
}

/** GitLab command reply for a denied launch; same body as the terminal note. */
export function deniedCommandNote(result: Extract<PreflightResult, { admit: false }>): string {
  return ["### CI Agent 任务被拒绝", "", result.noteText].join("\n");
}

/** Narrow structural view of a task, so sites can pass what they have. */
export type LaunchSourceTask = Pick<Task, "agent" | "payload">;
