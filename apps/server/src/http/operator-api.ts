import { buildPlanArchiveUrl, isPlanAnnotationPending } from "./plan-archive.ts";
import { LEGACY_LIVE_QUESTION_DISPATCH_KEY, PUBLIC_MR_QUESTION_EVIDENCE_KEY, DOCKER_LIVE_QUESTION_EXECUTION_KEY, DOCKER_LIVE_QUESTION_KEY, DOCKER_LIVE_TURN_APPROVAL_KEY } from "../review-question/public-task.ts";
import { taskAuthSource } from "../auth-sources.ts";
import { recoveryFor } from "../runtime/docker/approved-mr.ts";
import { approvedPlanReference, planReviewUrl } from "../plan-artifacts.ts";
import { isWaitingForSubstrateWorker, projectCapacityWaitAttempts, PROJECT_CAPACITY_WAIT_KEY, SUBSTRATE_WORKER_WAIT_KEY } from "../runner-route.ts";
import type { AppConfig } from "../config.ts";
import type { AuditEvent, TaskStore } from "../store.ts";
import { isCodexUsageLog, publicFixPreview, splitStdout } from "@ci-agent/shared";
import type { AgentLog, SecretRedactor, Task } from "@ci-agent/shared";

export const API_LOG_OUTPUT_FIELD_LIMIT = 8_000;

export const API_LOG_PLAIN_MESSAGE_LIMIT = 16_000;

export const API_LOG_OUTPUT_FIELDS = new Set(["aggregated_output", "output", "stdout", "stderr"]);

/**
 * Deployment-level facts a task response needs but cannot derive from the task
 * itself. Optional so the many test call sites that only care about the task
 * shape keep working: an absent flag means "no claim either way", which is the
 * pre-#82 behaviour.
 */
export interface TaskApiOptions {
  heldProjectSlots?: ReadonlySet<string>;
  /** See `TaskAuthSource.preferenceDisabled`. */
  preferenceDisabled?: boolean;
}

export function taskForOperatorApi(task: Task, options?: TaskApiOptions): Task {
  // Derived HERE rather than passed in pre-computed: every task-shaped
  // response (list, detail, approvals) goes through this function, so no
  // caller can drop the D4 field by forgetting an argument. The launch record
  // travels on the task's own payload, so no overview read is needed either.
  const authSource = taskAuthSource(task, options);
  let payload = task.payload;
  const mrImplementation = task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION";
  const issueImplementation = task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION";
  const recovery = mrImplementation && recoveryFor(task);
  if (payload && typeof payload === "object") {
    const data = payload as Record<string, unknown>;
    const pin = data.axPublicMrQuestion as Record<string, unknown> | undefined;
    if (mrImplementation || issueImplementation || Object.hasOwn(data, "taskBranchReadback") ||
        Object.hasOwn(data, PUBLIC_MR_QUESTION_EVIDENCE_KEY) || Object.hasOwn(data, LEGACY_LIVE_QUESTION_DISPATCH_KEY) ||
        Object.hasOwn(data, DOCKER_LIVE_TURN_APPROVAL_KEY) || Object.hasOwn(data, DOCKER_LIVE_QUESTION_KEY) ||
        Object.hasOwn(data, DOCKER_LIVE_QUESTION_EXECUTION_KEY) || Object.hasOwn(data, SUBSTRATE_WORKER_WAIT_KEY) || Object.hasOwn(data, PROJECT_CAPACITY_WAIT_KEY) || pin?.liveSelection ||
        Object.hasOwn(data, "fixPreview") || Object.hasOwn(data, "fixPreviewRetry")) {
      const visible = { ...data };
      delete visible[PUBLIC_MR_QUESTION_EVIDENCE_KEY];
      delete visible[LEGACY_LIVE_QUESTION_DISPATCH_KEY];
      delete visible[DOCKER_LIVE_TURN_APPROVAL_KEY];
      delete visible.taskBranchReadback;
      delete visible.dockerIssuePublication;
      delete visible.dockerIssueDraftPublication;
      if (mrImplementation) {
        delete visible.approvedPlan;
        delete visible.mrPublication;
        delete visible.mrImplementation;
        delete visible.mrRecovery;
        delete visible.mrRestartRequest;
        delete visible.mrStopped;
        const reuse = visible.runnerContextReuse;
        if (reuse && typeof reuse === "object" && "previous" in reuse && reuse.previous && typeof reuse.previous === "object") {
          const previous = { ...reuse.previous } as Record<string, unknown>;
          delete previous.publicSourceUrl;
          delete previous.plannotatorUrl;
          visible.runnerContextReuse = { ...reuse, previous };
        }
      }
      delete visible[DOCKER_LIVE_QUESTION_KEY];
      delete visible[DOCKER_LIVE_QUESTION_EXECUTION_KEY];
      delete visible[SUBSTRATE_WORKER_WAIT_KEY];
      delete visible[PROJECT_CAPACITY_WAIT_KEY];
      for (const key of ["fixPreview", "fixPreviewRetry"]) {
        if (!Object.hasOwn(data, key)) continue;
        if (mrImplementation) visible[key] = publicFixPreview(task.id, data[key]) ?? {};
        else delete visible[key];
      }
      if (pin?.liveSelection) {
        const publicPin = { ...pin };
        delete publicPin.liveSelection;
        visible.axPublicMrQuestion = publicPin;
      }
      payload = visible;
    }
  }
  const decorated: Task = {
    ...task,
    approvedMrPlan: mrImplementation ? approvedPlanReference(task) : undefined,
    approvedIssuePlan: issueImplementation ? approvedPlanReference(task) : undefined,
    mrRecovery: recovery && (recovery.mode === "inherit" || recovery.mode === "fresh")
      ? { mode: recovery.mode, automatic: recovery.automatic === true, missing: recovery.missing === true } : undefined,
    payload,
    triggerActor: publicActor(task.triggerActor),
    approvalActor: publicActor(task.approvalActor),
    ...(authSource ? { authSource } : {}),
    ...(options?.heldProjectSlots?.has(task.id) && { projectSlotHeld: true }),
    waitingReason: isWaitingForSubstrateWorker(task) ? "substrate_worker_ready"
      : projectCapacityWaitAttempts(task) ? "project_capacity" : undefined,
  };
  task = decorated;
  if (task.status === "PENDING" || task.status === "RUNNING") {
    return decorated;
  }
  if (!task.runOwner && !task.runClaimUntil && !task.workerPhase) {
    return decorated;
  }
  return {
    ...decorated,
    runOwner: undefined,
    runClaimUntil: undefined,
    workerPhase: undefined,
  };
}

export function auditForOperatorApi(event: AuditEvent): AuditEvent {
  // A gateway correlation ID is bookkeeping, not a separate user activity.
  if (event.action === "model_request" && event.detail?.includes('"dispatchRef"')) {
    try {
      const { dispatchRef: _, ...detail } = JSON.parse(event.detail);
      return { ...event, actor: publicActor(event.actor), detail: JSON.stringify(detail) };
    } catch { /* Keep older free-form audit text readable. */ }
  }
  return { ...event, actor: publicActor(event.actor) };
}

function publicActor(actor: Task["triggerActor"]): Task["triggerActor"] {
  if (!actor) return undefined;
  const { email: _email, ...publicIdentity } = actor;
  return publicIdentity;
}

export function approvalForOperatorApi(
  item: Awaited<ReturnType<TaskStore["listPendingPlanArtifacts"]>>[number],
  config: AppConfig,
  options?: TaskApiOptions,
) {
  const task = item.task;
  const artifact = item.artifact;
  const gitlabTargetUrl = item.type === "issue" ? task.issue?.webUrl : task.mergeRequest?.webUrl;
  const archiveUrl = buildPlanArchiveUrl(config.publicBaseUrl, artifact.id);
  return {
    id: artifact.id,
    type: item.type,
    approvalStatus: artifact.approvalStatus,
    planHash: artifact.planHash,
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt,
    project: task.project,
    task: taskForOperatorApi(task, options),
    target: item.type === "issue"
      ? {
          kind: "issue" as const,
          iid: item.artifact.issueIid,
          title: task.issue?.title,
          webUrl: task.issue?.webUrl,
        }
      : {
          kind: "merge_request" as const,
          iid: item.artifact.mergeRequestIid,
          title: task.mergeRequest?.title,
          sourceBranch: item.artifact.sourceBranch,
          targetBranch: item.artifact.targetBranch,
          headSha: item.artifact.headSha,
          generation: item.artifact.generation,
          webUrl: task.mergeRequest?.webUrl,
        },
    links: {
      plannotatorUrl: planReviewUrl(artifact, config.publicBaseUrl),
      plannotatorPending: isPlanAnnotationPending(artifact),
      planArchiveUrl: archiveUrl,
      gitlabTargetUrl,
    },
  };
}

/**
 * Compacts a whole log list, reassembling JSON frames that the runner split
 * across rows.
 *
 * The runner writes stdout in chunks, so one logical Codex frame can span two
 * `AgentLog` rows (a 65 KB `item.completed` is routine). Compacting each row
 * on its own means the half-frame fails `JSON.parse` and falls into the
 * plain-text branch, which cuts it at 16 000 chars and appends a truncation
 * marker. That corrupts the frame two ways at once, both seen on task
 * b8f39ca7: the web transcript renders the wreckage as an unreadable
 * `malformed_json` blob, AND — because the destroyed frame was an
 * `item.completed` — the matching `item.started` never receives its
 * completion, so a command that finished long ago is still shown as 运行中.
 *
 * Buffering an incomplete trailing frame until its remainder arrives means
 * every frame is parsed whole, so the per-field cap in
 * `compactCodexOutputFields` does the size trimming without ever breaking
 * JSON. The reassembled frame is emitted on the row where it STARTED, which
 * is the timestamp `parseAgentTranscript` already attributes it to.
 *
 * `redactor` runs on the REASSEMBLED frame, and before that frame is compacted.
 * Both halves of that sandwich are load-bearing. Redacting each row on the way
 * in would miss a token whose two halves landed in different rows — neither
 * half matches, and the reassembled row would carry the whole thing. Redacting
 * after compaction would be too late the other way: `compactCodexOutputFields`
 * caps every large output field at `API_LOG_OUTPUT_FIELD_LIMIT`, and a token
 * straddling that boundary is already cut in half by the time a value redactor
 * (which matches whole values) sees it, leaving a readable prefix in the
 * response. Omitting the redactor leaves the output byte-for-byte as it was
 * before redaction existed.
 */
export function logsForOperatorApi(logs: AgentLog[], redactor?: SecretRedactor): AgentLog[] {
  const out: AgentLog[] = [];
  // Frame text carried over from an earlier row, with the row that owns it.
  let pending: { index: number; text: string } | undefined;
  const scrub = redactor?.rewrites ? (text: string) => redactor.redact(text) : (text: string) => text;

  const setMessage = (index: number, message: string) => {
    const log = out[index]!;
    if (message !== log.message) {
      out[index] = { ...log, message };
    }
  };

  /**
   * Adds reassembled frames to the row they started on.
   *
   * This APPENDS rather than replaces, because one stdout chunk routinely
   * holds a complete frame plus the start of the next (`A\n{B…`): the row is
   * written once with A, and again when B's remainder arrives. Replacing on
   * that second write dropped A entirely — a silent loss of whatever it was,
   * including assistant messages and the `item.completed` frames whose
   * absence leaves a finished command rendered as 运行中.
   */
  const appendMessage = (index: number, message: string) => {
    if (message === "") {
      return;
    }
    const existing = out[index]!.message;
    setMessage(index, existing === "" ? message : `${existing}${existing.endsWith("\n") ? "" : "\n"}${message}`);
  };

  for (const log of logs) {
    if (isCodexUsageLog(log)) continue;
    // Rows start empty and are filled by `appendMessage`, so a row that only
    // carried the tail of someone else's frame ends up empty rather than
    // repeating content already attributed to the starting row.
    out.push({ ...log, message: "" });
    const index = out.length - 1;

    if (log.stream !== "stdout") {
      // stderr/system rows are never JSON frames and never continue one: the
      // two streams are independent pipes, so a stderr line landing between
      // the halves of a split frame must not flush the buffer.
      setMessage(index, compactOperatorLogMessage(scrub(log.message)));
      continue;
    }

    const combined = pending ? `${pending.text}${log.message}` : log.message;
    const ownerIndex = pending?.index ?? index;
    // One shared frame splitter decides where a frame ends — see `splitStdout`.
    // This view used to carry its own copy of that rule, which is how it ended
    // up flushing on stderr and buffering plain text independently of the
    // parsers it has to agree with.
    const split = splitStdout(combined, log.timestamp);
    // A tail held for the next row belongs to the row it STARTED on. Which row
    // that is depends on whether this chunk completed anything:
    //   - nothing completed → the tail is still the SAME frame carried in, so
    //     it keeps `ownerIndex` (a frame spanning three or more chunks passes
    //     through here repeatedly, and resetting each time landed it on the
    //     middle row with that row's timestamp);
    //   - something completed → the carried-in frame ended here and the tail
    //     is a NEW frame that started on THIS row, so it takes `index`.
    pending = split.pending
      ? { index: split.frames.length > 0 ? index : ownerIndex, text: split.pending.message }
      : undefined;
    const compacted = split.frames.map((frame) => compactOperatorLogLine(scrub(frame.message)));
    const endsComplete = split.pending === undefined;

    // Only the frame that the carried-over text COMPLETES belongs to the row
    // that started it. Any further frame in this chunk is new content that
    // arrived now, and appending it to the older row gave it that row's
    // timestamp while leaving its own row empty — so command durations, turn
    // timings and the live phase all read off a time the frame never had.
    const carried = ownerIndex !== index && compacted.length > 0 ? compacted.slice(0, 1) : [];
    const own = carried.length > 0 ? compacted.slice(1) : compacted;

    if (carried.length > 0) {
      appendMessage(ownerIndex, `${carried[0]!}\n`);
    }
    const body = own.join("\n") + (endsComplete && own.length > 0 ? "\n" : "");
    appendMessage(index, body);
  }

  // A frame still unterminated at end of stream is all we will ever have of
  // it; emit it as-is rather than dropping the row's content.
  if (pending) {
    appendMessage(pending.index, scrub(pending.text));
  }

  return out;
}


export function browserArtifactUrl(taskId: string, relativePath: string): string {
  const params = new URLSearchParams({ path: relativePath });
  return `/api/tasks/${encodeURIComponent(taskId)}/browser-artifacts/file?${params.toString()}`;
}

export function browserArtifactContentType(filePath: string): string {
  if (filePath.endsWith(".png")) {
    return "image/png";
  }
  if (filePath.endsWith(".mp4")) {
    return "video/mp4";
  }
  if (filePath.endsWith(".webm")) {
    return "video/webm";
  }
  return "application/octet-stream";
}

export function parseByteRange(rangeHeader: string | undefined, size: number): { start: number; end: number } | "unsatisfiable" | undefined {
  if (!rangeHeader) {
    return undefined;
  }
  if (size <= 0) {
    return "unsatisfiable";
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (!match) {
    return "unsatisfiable";
  }
  const [, startText, endText] = match;
  if (!startText && !endText) {
    return "unsatisfiable";
  }
  if (!startText) {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return "unsatisfiable";
    }
    return { start: Math.max(size - suffix, 0), end: size - 1 };
  }
  const start = Number(startText);
  const end = endText ? Number(endText) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
    return "unsatisfiable";
  }
  return { start, end: Math.min(end, size - 1) };
}

export function compactOperatorLogMessage(message: string): string {
  return message
    .split(/\r?\n/)
    .map((line) => compactOperatorLogLine(line))
    .join("\n");
}

/**
 * Shortens a stored log line for the operator API.
 *
 * A JSON frame is compacted FIELD BY FIELD and never cut as a whole. Applying
 * the plain-text limit to a frame that parsed as JSON produced a line ending
 * mid-string with no closing brace, and the remainder arrived as a second line
 * that did not start with `{`. The web transcript then showed the first half
 * as an unreadable `malformed_json` blob and the second half as raw text — and
 * because the wrecked frame was the `item.completed` for that command, its
 * `item.started` never got its completion and the step stayed "运行中" forever
 * (seen on task b8f39ca7, items 13 and 23).
 *
 * `compactCodexOutputFields` already caps every large output field inside the
 * frame, so a frame that is still long after compaction is long because it has
 * genuinely many fields — truncating that is what corrupts it. Only lines that
 * are NOT JSON fall back to a plain character limit, where there is no
 * structure to break.
 */
export function compactOperatorLogLine(line: string): string {
  if (!line.trim()) {
    return line;
  }
  try {
    return JSON.stringify(compactCodexOutputFields(JSON.parse(line) as unknown));
  } catch {
    return truncateForOperatorApi(line, API_LOG_PLAIN_MESSAGE_LIMIT);
  }
}

export function compactCodexOutputFields(value: unknown): unknown {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(compactCodexOutputFields);
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  const compacted: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    compacted[key] = API_LOG_OUTPUT_FIELDS.has(key) && typeof child === "string"
      ? truncateForOperatorApi(child, API_LOG_OUTPUT_FIELD_LIMIT)
      : compactCodexOutputFields(child);
  }
  return compacted;
}

export function truncateForOperatorApi(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }
  return `${value.slice(0, limit).trimEnd()}\n...[truncated ${value.length - limit} chars for API response; full log retained server-side]`;
}
