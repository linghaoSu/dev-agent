import type {
  AgentLog,
  GitLabContextSnapshot,
  SlashCommand,
  Task,
} from "@ci-agent/shared";

export const RUNNER_CONTEXT_REUSE_KEY = "runnerContextReuse";
export const NATIVE_RESUME_FALLBACK_PREFIX = "Native resume failed; fallback used";

/**
 * The session lineage a run continues. `mr_review` is the review session an
 * `MR_REVIEW_VIEW` task resumes (review-view-design §2).
 */
export type RunnerContextTarget = "issue_plan" | "mr_fix_plan" | "mr_review";

export interface NativeResumeStatus {
  attempted: boolean;
  succeeded: boolean;
  sessionId?: string;
  failedReason?: string;
  fallbackUsed: boolean;
}

export interface PlanRevisionContext {
  source: "plan_artifact" | "task";
  staleLifecycleReference?: boolean;
  contextCreatedAt?: string;
  taskId?: string;
  taskTrigger?: Task["trigger"];
  taskStatus?: Task["status"];
  taskCompletedAt?: string;
  taskErrorMessage?: string;
  sessionId?: string;
  headSha?: string;
  generation?: number;
  projectId?: number | string;
  mergeRequestIid?: number;
  issueIid?: number;
  artifactId?: string;
  planHash?: string;
  planSourceUrl?: string;
  planAnnotationUrl?: string;
  contextSnapshotId?: string;
  contextFetchedAt?: string;
}

export interface RunnerContextReuse {
  inheritContext: boolean;
  target: RunnerContextTarget;
  disabledReason?: "no_inherit_context_flag";
  previous?: PlanRevisionContext;
  nativeResume?: NativeResumeStatus;
}

export interface ResolvedPlanRevisionContext extends PlanRevisionContext {
  planMarkdown?: string;
  planMarkdownAllowsNativeResume?: true;
  recentLogs?: Array<Pick<AgentLog, "stream" | "message" | "timestamp">>;
  contextSnapshot?: GitLabContextSnapshot;
  issueSnapshotText?: string;
}

export interface ResolvedRunnerContextReuse extends RunnerContextReuse {
  previous?: ResolvedPlanRevisionContext;
}

export function commandInheritsContext(command: SlashCommand | undefined): boolean {
  return (command as { inheritContext?: boolean } | undefined)?.inheritContext !== false;
}

export function runnerContextReuseDisabled(target: RunnerContextTarget): RunnerContextReuse {
  return {
    inheritContext: false,
    target,
    disabledReason: "no_inherit_context_flag",
  };
}

export function runnerContextReuseEnabled(
  target: RunnerContextTarget,
  previous?: PlanRevisionContext,
): RunnerContextReuse {
  return compactContextReuse({
    inheritContext: true,
    target,
    previous,
  });
}

export function mergeRunnerContextReusePayload(payload: unknown, reuse: RunnerContextReuse): Record<string, unknown> {
  const base = isRecord(payload) ? payload : { webhook: payload };
  return {
    ...base,
    [RUNNER_CONTEXT_REUSE_KEY]: compactContextReuse(reuse),
  };
}

export function runnerContextReuseFromPayload(payload: unknown): RunnerContextReuse | undefined {
  if (!isRecord(payload) || !isRecord(payload[RUNNER_CONTEXT_REUSE_KEY])) {
    return undefined;
  }
  const raw = payload[RUNNER_CONTEXT_REUSE_KEY];
  const target = raw["target"];
  if (target !== "issue_plan" && target !== "mr_fix_plan" && target !== "mr_review") {
    return undefined;
  }
  const inheritContext = raw["inheritContext"] !== false;
  const disabledReason = raw["disabledReason"] === "no_inherit_context_flag"
    ? "no_inherit_context_flag"
    : undefined;
  const previous = planRevisionContextFromValue(raw["previous"]);
  const nativeResume = nativeResumeStatusFromValue(raw["nativeResume"]);
  return compactContextReuse({
    inheritContext,
    target,
    disabledReason,
    previous,
    nativeResume,
  });
}

export function runnerContextResumeWarning(payload: unknown): string | undefined {
  const reuse = runnerContextReuseFromPayload(payload);
  const nativeResume = reuse?.nativeResume;
  if (!nativeResume?.attempted || nativeResume.succeeded || !nativeResume.fallbackUsed) {
    return undefined;
  }
  return `${NATIVE_RESUME_FALLBACK_PREFIX}: ${nativeResume.failedReason ?? "unknown reason"}`;
}

export function renderRunnerContextReuse(
  reuse: ResolvedRunnerContextReuse | RunnerContextReuse | undefined,
  current?: Pick<Task, "headSha" | "generation" | "mergeRequest">,
): string | undefined {
  if (!reuse) {
    return undefined;
  }

  if (!reuse.inheritContext) {
    return [
      "Runner/agent context reuse:",
      "- Status: disabled",
      "- Reason: maintainer passed `--no-inherit-context`.",
      "- Instruction: Do not inherit previous runner/agent context for this run.",
    ].join("\n");
  }

  const resolved = reuse.previous as ResolvedPlanRevisionContext | undefined;
  const previousPlanMarkdown = resolved?.planMarkdown;
  const allowsNativeResume = resolved?.planMarkdownAllowsNativeResume === true;
  const lines: Array<string | undefined> = [
    "Runner/agent context reuse:",
    "- Status: enabled",
    previousPlanMarkdown !== undefined
      ? allowsNativeResume
        ? "- Instruction: Use the pinned plan below as the basis for this revision, even when native history is available."
        : "- Instruction: Use the persisted plan below as text reference only. This run uses a new sandbox; do not resume the previous native session."
      : "- Instruction: Prefer the persisted context package below before re-discovering prior plan/fix context. Native agent resume is optional; continue normally if it is unavailable.",
  ];
  const previous = reuse.previous;
  if (!previous) {
    lines.push("- Previous context: not found for this target.");
  } else {
    const currentTargetChanged = hasCurrentTargetChange(previous, current);
    let headScopeLine = "- Head scope: current target.";
    if (previous.staleLifecycleReference) {
      headScopeLine = "- Context scope: previous lifecycle reference only; do not treat it as current target authority.";
    } else if (currentTargetChanged) {
      headScopeLine = "- Head scope: same target with a newer current checkout.";
    }
    lines.push(
      `- Previous source: ${previous.source}`,
      headScopeLine,
      previous.taskId ? `- Previous task: ${previous.taskId}` : undefined,
      previous.taskTrigger ? `- Previous trigger: ${previous.taskTrigger}` : undefined,
      previous.taskStatus ? `- Previous status: ${previous.taskStatus}` : undefined,
      previous.taskCompletedAt ? `- Previous completed at: ${previous.taskCompletedAt}` : undefined,
      previous.sessionId ? `- Previous native session: ${previous.sessionId}` : undefined,
      previous.headSha ? `- Previous head SHA: ${previous.headSha}` : undefined,
      currentTargetChanged
        ? "- Current HEAD has changed since the previous context; use the previous context as orientation, then inspect the updated code in the current HEAD yourself before deciding."
        : undefined,
      previous.generation !== undefined ? `- Previous generation: ${previous.generation}` : undefined,
      previous.artifactId ? `- Previous artifact: ${previous.artifactId}` : undefined,
      previous.planHash ? `- Previous plan hash: ${previous.planHash}` : undefined,
      previous.planSourceUrl ? `- Previous plan source: ${previous.planSourceUrl}` : undefined,
      previous.planAnnotationUrl ? `- Previous annotation: ${previous.planAnnotationUrl}` : undefined,
      previous.contextSnapshotId
        ? `- Previous context snapshot: ${previous.contextSnapshotId}${previous.contextFetchedAt ? ` fetched at ${previous.contextFetchedAt}` : ""}`
        : undefined,
      previous.taskErrorMessage ? `- Previous failure/status detail: ${clipInline(previous.taskErrorMessage, 500)}` : undefined,
    );
    const resolvedPrevious = previous as ResolvedPlanRevisionContext;
    if (previousPlanMarkdown !== undefined) {
      lines.push("", allowsNativeResume ? "Pinned previous plan:" : "Persisted previous plan (text reference only):", previousPlanMarkdown);
    }
    if (resolvedPrevious.contextSnapshot) {
      lines.push(...renderContextSnapshotSummary(resolvedPrevious.contextSnapshot));
    }
    if (resolvedPrevious.issueSnapshotText) {
      lines.push("", "Previous Issue snapshot text (historical reference):", resolvedPrevious.issueSnapshotText);
    }
    if (resolvedPrevious.recentLogs?.length) {
      lines.push(
        "",
        "Recent previous task logs:",
        ...resolvedPrevious.recentLogs.map((log) => `- ${log.stream}: ${clipInline(log.message, 500)}`),
      );
    }
  }

  if (reuse.nativeResume) {
    lines.push(
      "",
      "Native resume status:",
      `- Attempted: ${reuse.nativeResume.attempted ? "yes" : "no"}`,
      `- Succeeded: ${reuse.nativeResume.succeeded ? "yes" : "no"}`,
      reuse.nativeResume.sessionId ? `- Session: ${reuse.nativeResume.sessionId}` : undefined,
      reuse.nativeResume.failedReason ? `- Failed reason: ${reuse.nativeResume.failedReason}` : undefined,
      reuse.nativeResume.fallbackUsed ? "- Fallback: ordinary prompt execution was used." : undefined,
    );
  }

  return lines.filter((line) => line !== undefined).join("\n");
}

function hasCurrentTargetChange(
  previous: PlanRevisionContext,
  current: Pick<Task, "headSha" | "generation" | "mergeRequest"> | undefined,
): boolean {
  if (!current?.mergeRequest) {
    return false;
  }
  return (previous.headSha !== undefined && current.headSha !== undefined && previous.headSha !== current.headSha) ||
    (previous.generation !== undefined && current.generation !== undefined && previous.generation !== current.generation);
}

export function compactContextReuse<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .map((entry) => compactContextReuse(entry))
      .filter((entry) => entry !== undefined) as T;
  }
  if (!isRecord(value)) {
    return value;
  }
  const entries = Object.entries(value)
    .map(([key, entryValue]) => [key, compactContextReuse(entryValue)] as const)
    .filter(([, entryValue]) => entryValue !== undefined);
  return Object.fromEntries(entries) as T;
}

function planRevisionContextFromValue(value: unknown): PlanRevisionContext | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const source = value["source"];
  if (source !== "plan_artifact" && source !== "task") {
    return undefined;
  }
  return compactContextReuse({
    source,
    staleLifecycleReference: booleanValue(value["staleLifecycleReference"]) ?? booleanValue(value["staleHeadReference"]),
    contextCreatedAt: stringValue(value["contextCreatedAt"]),
    taskId: stringValue(value["taskId"]),
    taskTrigger: stringValue(value["taskTrigger"]) as Task["trigger"] | undefined,
    taskStatus: stringValue(value["taskStatus"]) as Task["status"] | undefined,
    taskCompletedAt: stringValue(value["taskCompletedAt"]),
    taskErrorMessage: stringValue(value["taskErrorMessage"]),
    sessionId: stringValue(value["sessionId"]),
    headSha: stringValue(value["headSha"]),
    generation: numberValue(value["generation"]),
    projectId: projectIdValue(value["projectId"]),
    mergeRequestIid: numberValue(value["mergeRequestIid"]),
    issueIid: numberValue(value["issueIid"]),
    artifactId: stringValue(value["artifactId"]),
    planHash: stringValue(value["planHash"]),
    planSourceUrl: stringValue(value["planSourceUrl"]),
    planAnnotationUrl: stringValue(value["planAnnotationUrl"]),
    contextSnapshotId: stringValue(value["contextSnapshotId"]),
    contextFetchedAt: stringValue(value["contextFetchedAt"]),
  });
}

function nativeResumeStatusFromValue(value: unknown): NativeResumeStatus | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return {
    attempted: value["attempted"] === true,
    succeeded: value["succeeded"] === true,
    sessionId: stringValue(value["sessionId"]),
    failedReason: stringValue(value["failedReason"]),
    fallbackUsed: value["fallbackUsed"] === true,
  };
}

function renderContextSnapshotSummary(snapshot: GitLabContextSnapshot): string[] {
  return [
    "",
    "Previous GitLab context snapshot:",
    `- Snapshot: ${snapshot.contextSnapshotId}`,
    `- Selector: ${snapshot.selector}`,
    `- Fetched at: ${snapshot.contextFetchedAt}`,
    `- Included bytes: ${snapshot.includedBytes}/${snapshot.maxBytes}`,
    snapshot.truncated ? `- Truncated: yes, omitted ${snapshot.omittedItemCount}` : "- Truncated: no",
  ];
}

function clipInline(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 3)}...`;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function projectIdValue(value: unknown): number | string | undefined {
  return numberValue(value) ?? stringValue(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
