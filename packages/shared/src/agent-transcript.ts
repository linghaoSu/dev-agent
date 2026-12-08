import { stripAnsi } from "./ansi.ts";
import { mergeOpencodeTextParts, opencodeTextItem, type UnmergedTranscriptItem } from "./agents/opencode-transcript.ts";
import { groupTerminalLogs } from "./terminal-logs.ts";
import type { AgentLog, LogStream } from "./types.ts";

export type TranscriptCommandStatus = "succeeded" | "failed" | "running" | "unknown";

export interface TranscriptSubagentState {
  threadId: string;
  status: string;
  message?: string;
  nickname?: string;
  role?: string;
}

export interface AgentSubagentMessage {
  kind: "message" | "reasoning" | "command" | "file_change";
  text: string;
  timestamp?: string;
}

/** Delegated work recovered from the agent's own artifacts. */
export interface AgentSubagentThread {
  threadId: string;
  parentThreadId: string;
  nickname?: string;
  agentPath?: string;
  role?: string;
  startedAt?: string;
  completedAt?: string;
  /** 1 for a direct child of the task's thread, 2 for a grandchild, and so on. */
  depth?: number;
  messages: AgentSubagentMessage[];
}

/**
 * Identity carried by every transcript item, modelled on Codex App Server's
 * thread-item protocol: a frame announces an item with `item.started` and
 * repeats it with `item.completed` under the SAME `item.id`. Items that carry
 * an id are reduced to one entry per id (see `reduceLifecycleItems`). Claude
 * stream-json (`tool_use.id` / `tool_result.tool_use_id`) and opencode
 * (`part.callID`) tool frames reuse the same mechanism; frames without an id —
 * prose, stderr events, raw lines — stay one item per frame.
 */
export interface AgentTranscriptItemIdentity {
  /** Runner-assigned item id, when the frame carried one. */
  id?: string;
  /** Synthetic turn id assigned by `parseAgentTurns`. */
  turnId?: string;
  /** Last observed lifecycle phase for this id. */
  lifecycle?: "started" | "completed";
  /** Timestamp of the `item.started` frame, when it preceded completion. */
  startedAt?: string;
}

export interface TranscriptFileChange {
  kind: string;
  path: string;
}

export type AgentTranscriptItem = AgentTranscriptItemIdentity & (
  | {
    kind: "assistant";
    message: string;
    timestamp: string;
    /**
     * Set on Claude/Cursor stream-json's terminal `{"type":"result"}` frame,
     * which repeats the preceding assistant output (a previous review review).
     * `parseAgentTranscript` drops such a frame when its paired assistant
     * frame is already in the transcript; it survives (without a pair) when
     * the runner emitted result-only output.
     */
    terminal?: true;
    /** Cursor's terminal result aggregates the preceding assistant fragments. */
    aggregateTerminal?: true;
  }
  | {
    kind: "user";
    message: string;
    timestamp: string;
  }
  | {
    kind: "command";
    command: string;
    exitCode?: number;
    output: string;
    status: TranscriptCommandStatus;
    timestamp: string;
    durationMs?: number;
  }
  | {
    kind: "tool";
    title: string;
    tool: string;
    provider?: string;
    input?: string;
    /**
     * The shell command a bash-style tool call was given, lifted out of the
     * input preview so the renderer can show it as a command block instead of
     * a JSON key/value.
     */
    command?: string;
    output: string;
    /** Structured `file_change` payload, when the item carried one. */
    changes?: TranscriptFileChange[];
    status: TranscriptCommandStatus;
    timestamp: string;
    durationMs?: number;
  }
  | {
    kind: "subagent";
    action: string;
    /** Thread that issued the call — the parent in the delegation tree. */
    senderThreadId?: string;
    agentThreads: string[];
    agents: TranscriptSubagentState[];
    prompt?: string;
    status: TranscriptCommandStatus;
    timestamp: string;
  }
  | {
    kind: "browser_action";
    operationId: string;
    action?: string;
    url?: string;
    status: TranscriptCommandStatus;
    videoTimeMs?: number;
    screenshotPath?: string;
    timestamp: string;
  }
  | {
    kind: "reasoning";
    text: string;
    timestamp: string;
    /**
     * Set by `coalesceAdjacentItems` when consecutive content-free thinking
     * blocks folded into this one (>= 2). The renderer shows "推理 × N"
     * instead of N identical rows.
     */
    count?: number;
  }
  | {
    /**
     * Low-salience runner chatter — background-task bookkeeping and the like.
     * Rendered as ONE compact muted line: it is not part of the conversation,
     * but dropping it entirely would hide that the agent spawned work.
     */
    kind: "notice";
    label: string;
    message: string;
    stream: LogStream;
    timestamp: string;
    detail?: string;
  }
  | {
    kind: "event";
    label: string;
    message: string;
    stream: LogStream;
    timestamp: string;
  }
  | {
    /** Display-only PTY screen; never a model message or a report result. */
    kind: "terminal";
    chunks: string[];
    stream: LogStream;
    timestamp: string;
  }
  | {
    kind: "raw";
    message: string;
    reason: "malformed_json" | "plain_text" | "unknown_event";
    stream: LogStream;
    timestamp: string;
  }
);

/**
 * One agent turn — the Codex App Server unit between `turn.started` and
 * `turn.completed`. Runners that never announce turns (Claude stream-json,
 * opencode) yield a single implicit turn holding everything.
 */
export interface AgentTurn {
  id: string;
  index: number;
  threadId?: string;
  startedAt: string;
  completedAt?: string;
  status: "running" | "completed" | "failed";
  items: AgentTranscriptItem[];
  usage?: AgentTokenUsageTotals;
}

export type AgentLogLike = Pick<AgentLog, "message" | "stream" | "timestamp">;

export interface AgentTokenUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
}

export interface AgentTokenUsageSample extends AgentTokenUsageTotals {
  timestamp: string;
  label: string;
  source?: string;
  model?: string;
  /**
   * The phase the server marked the run as being in when this frame was
   * read (`tokenUsagePhaseLog`); absent outside any marked phase.
   */
  phase?: string;
  /**
   * Position of the frame this sample came from, in one counter running over
   * every stdout frame of the log stream. Carried on the sample itself so a
   * consumer can attribute it to a turn WITHOUT re-deriving a parallel list of
   * frame positions: the parser drops zero-delta samples (a runner repeating
   * an unchanged cumulative usage), so any separately-built list is filtered
   * differently and the two silently fall out of step.
   */
  position?: number;
}

export interface AgentTokenUsageSummary {
  samples: AgentTokenUsageSample[];
  total: AgentTokenUsageTotals;
}

export interface AgentTokenUsageParserState {
  pendingStdout?: { message: string; timestamp: string };
  /** Frames consumed so far, so `position` keeps counting across logs. */
  framePosition?: number;
  currentSource?: string;
  modelBySource?: Array<{ source: string; model: string }>;
  previousBySource: Array<{ source: string; totals: AgentTokenUsageTotals }>;
  /** Set by the last phase marker read (`tokenUsagePhaseLog`); absent when none or after a reset. */
  phase?: string;
}

/**
 * review-view-design §15.4: a task can tell the token ledger that what
 * follows belongs to one phase of its run — the review view's comparison
 * round, for instance — by writing this system log line before the phase
 * and `tokenUsagePhaseLog(undefined)` after it. Only `system` lines count:
 * an agent cannot print its way into another phase.
 */
export const TOKEN_USAGE_PHASE_LOG_PREFIX = "[token-phase] ";

/** §15.4: the review view task's comparison round (`TokenUsageEvent.phase`). */
export const REVIEW_VIEW_COMPARE_TOKEN_PHASE = "review_view_compare";

/** The system log line that starts `phase`, or ends the current one when `phase` is undefined. */
export function tokenUsagePhaseLog(phase: string | undefined): string {
  return `${TOKEN_USAGE_PHASE_LOG_PREFIX}${phase ?? "-"}`;
}

/** The phase a log line starts: a name, null when it ends the current phase, undefined when it is no marker. */
export function tokenUsagePhaseOf(log: Pick<AgentLog, "stream" | "message">): string | null | undefined {
  if (log.stream !== "system" || !log.message.startsWith(TOKEN_USAGE_PHASE_LOG_PREFIX)) {
    return undefined;
  }
  const phase = log.message.slice(TOKEN_USAGE_PHASE_LOG_PREFIX.length).trim();
  return phase && phase !== "-" ? phase : null;
}

export interface AgentTokenUsageIncrement extends AgentTokenUsageSample {
  frameIndex: number;
}

export interface AgentTokenUsageIngestResult {
  state: AgentTokenUsageParserState;
  increments: AgentTokenUsageIncrement[];
}

interface TokenUsageFrame {
  timestamp: string;
  label: string;
  source?: string;
  model?: string;
  totals: AgentTokenUsageTotals;
}

export function parseAgentTokenUsage(
  logs: AgentLogLike[],
  options: { baselineLogs?: AgentLogLike[]; baseline?: AgentTokenUsageBaseline } = {},
): AgentTokenUsageSummary {
  // Two ways to supply the same thing. The server has the previous task's
  // logs; the browser is given only the small derived baseline, because
  // shipping a whole prior transcript just to subtract a running total would
  // dwarf the payload it is correcting.
  const carried = options.baseline
    ?? (options.baselineLogs ? agentTokenUsageBaseline(options.baselineLogs) : undefined);
  const state = createAgentTokenUsageParserState(
    carried?.previousBySource ?? [],
    carried?.modelBySource ?? [],
  );
  const samples = ingestAgentTokenUsageLogs(logs, state).increments;

  return {
    samples,
    total: samples.reduce(addTokenUsage, emptyTokenUsage()),
  };
}

/**
 * The carry-over a resumed Codex session needs: where the previous task left
 * each source's running total. Small enough to serialise to the browser,
 * unlike the logs it was derived from.
 */
export interface AgentTokenUsageBaseline {
  previousBySource: AgentTokenUsageParserState["previousBySource"];
  modelBySource: AgentTokenUsageParserState["modelBySource"];
}

export function agentTokenUsageBaseline(logs: AgentLogLike[]): AgentTokenUsageBaseline {
  const { state } = ingestAgentTokenUsageLogs(logs);
  return {
    previousBySource: state.previousBySource,
    modelBySource: state.modelBySource ?? [],
  };
}

export function createAgentTokenUsageParserState(
  previousBySource: AgentTokenUsageParserState["previousBySource"] = [],
  modelBySource: AgentTokenUsageParserState["modelBySource"] = [],
): AgentTokenUsageParserState {
  return {
    previousBySource: previousBySource.map(({ source, totals }) => ({ source, totals: { ...totals } })),
    ...(modelBySource.length > 0
      ? { modelBySource: modelBySource.map(({ source, model }) => ({ source, model })) }
      : {}),
  };
}

export function ingestAgentTokenUsageLog(
  log: AgentLogLike,
  initialState = createAgentTokenUsageParserState(),
): AgentTokenUsageIngestResult {
  const previousBySource = new Map(
    initialState.previousBySource.map(({ source, totals }) => [source, { ...totals }]),
  );
  let pendingStdout = initialState.pendingStdout ? { ...initialState.pendingStdout } : undefined;
  let currentSource = initialState.currentSource;
  const modelBySource = new Map(
    (initialState.modelBySource ?? []).map(({ source, model }) => [source, model]),
  );
  const increments: AgentTokenUsageIncrement[] = [];

  let framePosition = initialState.framePosition ?? 0;
  let phase = initialState.phase;

  const consume = (message: string, timestamp: string, frameIndex: number, position: number) => {
    const fork = codexForkFrameOf(message);
    if (fork) {
      // A forked session's usage is cumulative from its parent's: count from
      // where the parent stood, as if the fork continued it.
      const parent = previousBySource.get(fork.forkedFrom);
      if (parent) {
        previousBySource.set(fork.threadId, { ...parent });
      }
      const parentModel = modelBySource.get(fork.forkedFrom);
      if (parentModel && !modelBySource.has(fork.threadId)) {
        modelBySource.set(fork.threadId, parentModel);
      }
      return;
    }
    currentSource = tokenUsageFrameSource(message) ?? currentSource;
    const frameModel = tokenUsageFrameModel(message);
    const frame = tokenUsageFrame(message, timestamp, currentSource, frameModel);
    if (!frame) {
      // Context event (e.g. thread.started) announcing a model without usage:
      // attribute it to the current session.
      if (frameModel && currentSource) {
        modelBySource.set(currentSource, frameModel);
      }
      return;
    }
    // Model context is scoped per source, keyed by the frame's OWN source —
    // an interleaved frame with an explicit thread_id must not overwrite the
    // model remembered for currentSource, and a new session without model
    // info never inherits the previous session's model.
    if (frameModel && frame.source) {
      modelBySource.set(frame.source, frameModel);
    }
    const model = frame.model ?? (frame.source ? modelBySource.get(frame.source) : undefined);
    const previous = frame.source ? previousBySource.get(frame.source) : undefined;
    const usage = previous ? tokenUsageDelta(previous, frame.totals) : frame.totals;
    if (frame.source) {
      previousBySource.set(frame.source, frame.totals);
    }
    if (hasTokenUsage(usage)) {
      increments.push({
        ...usage,
        timestamp: frame.timestamp,
        label: frame.label || `usage ${frameIndex + 1}`,
        source: frame.source,
        model,
        ...(phase ? { phase } : {}),
        frameIndex,
        position,
      });
    }
  };

  const marker = tokenUsagePhaseOf(log);
  if (marker !== undefined) {
    phase = marker ?? undefined;
  } else if (log.stream !== "stdout") {
    // stdout and stderr are independent pipes: a stderr warning landing
    // between two halves of a split stdout JSON frame says nothing about that
    // frame's completeness. Consuming the half here parsed nothing AND
    // discarded the buffer, so the second half never reassembled either and
    // the frame's tokens were lost from the overview, the per-turn totals and
    // the persisted TokenUsageEvent alike. `parseAgentTranscript` learned this
    // in the a previous review review; the buffer is kept, and the final flush in
    // `ingestAgentTokenUsageLogs` is what handles a genuinely unterminated
    // tail at end of stream.
  } else {
    const framed = stdoutJsonFrames(
      pendingStdout ? `${pendingStdout.message}${log.message}` : log.message,
      pendingStdout?.timestamp ?? log.timestamp,
    );
    pendingStdout = framed.pending;
    framed.items.forEach((item, frameIndex) => {
      consume(item.message, item.timestamp, frameIndex, framePosition);
      framePosition += 1;
    });
  }

  return {
    state: {
      framePosition,
      ...(pendingStdout ? { pendingStdout } : {}),
      ...(currentSource ? { currentSource } : {}),
      ...(modelBySource.size > 0
        ? { modelBySource: [...modelBySource].map(([source, model]) => ({ source, model })) }
        : {}),
      previousBySource: [...previousBySource].map(([source, totals]) => ({ source, totals })),
      ...(phase ? { phase } : {}),
    },
    increments,
  };
}

function ingestAgentTokenUsageLogs(
  logs: AgentLogLike[],
  initialState = createAgentTokenUsageParserState(),
): AgentTokenUsageIngestResult {
  let state = initialState;
  const increments: AgentTokenUsageIncrement[] = [];
  for (const log of logs) {
    const result = ingestAgentTokenUsageLog(log, state);
    state = result.state;
    for (const increment of result.increments) increments.push(increment);
  }
  if (state.pendingStdout) {
    // End of stream: a half-frame still buffered will never be completed by a
    // later row, so it is parsed now. This is deliberately the ONLY flush —
    // a non-stdout row in the middle of the stream must leave the buffer
    // alone, because stderr and stdout are independent pipes.
    const result = ingestAgentTokenUsageLog(
      { stream: "stdout", message: "\n", timestamp: state.pendingStdout.timestamp },
      state,
    );
    state = result.state;
    for (const increment of result.increments) increments.push(increment);
  }
  return { state, increments };
}

export function parseAgentTranscript(logs: AgentLogLike[], options: { terminalOutput?: boolean } = {}): AgentTranscriptItem[] {
  const items: UnmergedTranscriptItem[] = [];
  let pendingStdout: { message: string; timestamp: string } | undefined;

  const flushPendingStdout = () => {
    if (!pendingStdout) {
      return;
    }
    const item = parseStdoutFrame(pendingStdout.message, pendingStdout.timestamp);
    if (item) {
      items.push(item);
    }
    pendingStdout = undefined;
  };

  const groups = options.terminalOutput ? groupTerminalLogs(logs) : logs.map((log) => ({ log, terminalChunks: undefined }));
  for (const { log, terminalChunks } of groups) {
    if (terminalChunks) {
      // stderr has its own byte stream; a saved stderr screen cannot finish
      // a JSON frame that is still arriving on stdout.
      if (log.stream === "stdout") flushPendingStdout();
      items.push({ kind: "terminal", chunks: terminalChunks, stream: log.stream, timestamp: log.timestamp });
      continue;
    }
    // A row emptied by frame reassembly (its content was merged into the row
    // the frame started on) carries nothing to render.
    if (log.message === "") {
      continue;
    }

    if (log.stream !== "stdout") {
      // stdout and stderr are independent pipes: a stderr warning landing
      // between two halves of a split stdout JSON frame says nothing about
      // that frame's completeness. Flushing pending stdout here turned both
      // halves into unparseable raw items and lost the final assistant
      // conclusion (a previous review review) — the pending buffer is kept and the two
      // streams reassemble independently.
      items.push(nonStdoutItem(log));
      continue;
    }

    const framed = stdoutFrames(
      pendingStdout ? `${pendingStdout.message}${log.message}` : log.message,
      pendingStdout?.timestamp ?? log.timestamp,
    );
    pendingStdout = undefined;
    // One by one: one row can hold hundreds of thousands of short lines (an AX Guest frame carries the output gathered
    // since the last one), more than a spread call takes as arguments (!662 review).
    for (const item of framed.items) items.push(item);
    if (framed.pending) {
      pendingStdout = framed.pending;
    }
  }

  flushPendingStdout();
  return reduceLifecycleItems(dropDuplicateTerminalReply(coalesceAdjacentItems(mergeOpencodeTextParts(items))));
}

/** The text a Claude thinking block leaves when it carried no content. */
/**
 * Text of a `thinking` block that arrived with only its signature (Claude
 * behind a custom base URL). Exported so the renderer can recognise it
 * without duplicating the literal.
 */
export const HIDDEN_REASONING = "（推理内容已隐藏）";

/** Upper bound on one merged plain-text block, in characters. */
const MAX_COALESCED_PLAIN_TEXT = 4_000;

/**
 * Folds runs of identical low-content rows into one. Two sources produce them
 * in bulk: a probe command's banner, which arrives one log row per line and so
 * became one raw row per line (88 rows for `claude doctor` in a 10-task
 * sample), and content-free thinking blocks behind a third-party base URL (56
 * identical rows). Both are collapsed here, before the terminal-reply and
 * lifecycle passes, so those see the same item count the reader will.
 */
function coalesceAdjacentItems(items: AgentTranscriptItem[]): AgentTranscriptItem[] {
  const kept: AgentTranscriptItem[] = [];
  for (const item of items) {
    const previous = kept[kept.length - 1];
    if (
      item.kind === "raw" && item.reason === "plain_text" &&
      previous?.kind === "raw" && previous.reason === "plain_text" &&
      previous.stream === item.stream &&
      // Bounded so a task whose whole stdout is plain text does not become one
      // unreadable item: past the cap the run continues in a fresh row.
      previous.message.length + item.message.length + 1 <= MAX_COALESCED_PLAIN_TEXT
    ) {
      kept[kept.length - 1] = { ...previous, message: `${previous.message}\n${item.message}` };
      continue;
    }
    if (
      item.kind === "reasoning" && item.text === HIDDEN_REASONING &&
      previous?.kind === "reasoning" && previous.text === HIDDEN_REASONING
    ) {
      kept[kept.length - 1] = { ...previous, count: (previous.count ?? 1) + 1 };
      continue;
    }
    kept.push(item);
  }
  return kept;
}

/**
 * Codex announces a thread item twice — `item.started` then `item.completed`,
 * both carrying the SAME `item.id`. Rendered verbatim that duplicates every
 * command in the transcript: once as a running row with empty output, once
 * with the real result (a live 24-item task produced 43 rows).
 *
 * Items bearing an id collapse to ONE entry, kept at the position of their
 * FIRST frame so chronological order is preserved for the report scanners in
 * reporter.ts. The later frame wins on every field it actually carries; an
 * empty `output`/`input` never overwrites a populated one, because
 * `item.started` legitimately reports `aggregated_output: ""` for work that
 * has not run yet, and a redelivered start frame must not erase a result.
 *
 * Frames WITHOUT an id pass through untouched: prose replies, thinking,
 * stderr/system events and raw lines, none of which have lifecycle semantics
 * to reduce. Claude and opencode TOOL frames do carry one (the call id) and
 * fold here exactly like Codex items.
 */
function reduceLifecycleItems(items: AgentTranscriptItem[]): AgentTranscriptItem[] {
  const byId = new Map<string, AgentTranscriptItem>();
  const kept: AgentTranscriptItem[] = [];
  for (const item of items) {
    // Only lifecycle-bearing thread items reduce. Boundary events also carry
    // an `id` (the thread id, for turn grouping) and must NOT collapse into
    // each other — thread.started and thread.completed share that id.
    const key = item.lifecycle === undefined ? undefined : item.id;
    const existing = key === undefined ? undefined : byId.get(key);
    if (!existing) {
      if (key !== undefined) {
        byId.set(key, item);
      }
      kept.push(item);
      continue;
    }
    Object.assign(existing, mergeLifecycleFields(existing, item));
  }
  return kept;
}

function mergeLifecycleFields(
  existing: AgentTranscriptItem,
  next: AgentTranscriptItem,
): Partial<AgentTranscriptItem> {
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next)) {
    // `kind` is fixed by the first frame: a later frame of the same id always
    // describes the same item, and swapping kind mid-merge would break the
    // discriminated union the render layer switches on.
    if (key === "kind" || value === undefined) {
      continue;
    }
    // An empty string or empty array from a start/redelivered frame must not
    // erase output already collected.
    if (value === "" || (Array.isArray(value) && value.length === 0)) {
      continue;
    }
    // Status never regresses. `unknown` is the parser's "no signal" value and
    // `running` is provisional, so neither may overwrite a decided outcome —
    // a redelivered or out-of-order `item.started` must not turn a finished
    // command back into a running one.
    if (key === "status" && !statusAdvances(existingStatus(existing), value)) {
      continue;
    }
    merged[key] = value;
  }
  // The item's own clock: it began when its first frame landed.
  const startedAt = existing.startedAt ?? existing.timestamp;
  if (startedAt !== next.timestamp) {
    merged.startedAt = startedAt;
  }
  return merged as Partial<AgentTranscriptItem>;
}

function existingStatus(item: AgentTranscriptItem): TranscriptCommandStatus | undefined {
  return "status" in item ? item.status : undefined;
}

/** Ranked so a later frame can only move an item forward: unknown → running → decided. */
const STATUS_RANK: Record<TranscriptCommandStatus, number> = {
  unknown: 0,
  running: 1,
  succeeded: 2,
  failed: 2,
};

function statusAdvances(current: TranscriptCommandStatus | undefined, next: unknown): boolean {
  if (current === undefined) {
    return true;
  }
  const rank = STATUS_RANK[next as TranscriptCommandStatus];
  return rank !== undefined && rank >= STATUS_RANK[current];
}

/**
 * Groups the flat transcript into Codex-style turns. Built on top of
 * `parseAgentTranscript` rather than re-parsing, so both views agree on frame
 * reassembly and lifecycle reduction.
 *
 * `thread.started` / `turn.started` / `turn.completed` are consumed as
 * boundaries and dropped from the rendered items — they are structure, not
 * content. Anything arriving before the first `turn.started` (and everything,
 * for runners that never emit turns) lands in an implicit turn.
 */
/**
 * Model ids the runner's own output claims to have used, in first-seen order.
 *
 * This is the ONLY evidence of what the upstream actually served; the
 * `providerResolved.model` stamped at launch is what the console asked for.
 * The two legitimately differ in spelling (Copilot echoes `claude-fable-5-1`
 * for a `claude-fable-5.1` request), and can differ in substance when an
 * upstream aliases or silently downgrades — which is exactly when a reader
 * needs to see both side by side.
 *
 * Sources: Claude stream-json `system/init.model` (the CLI's declared model)
 * and every MAIN-THREAD `assistant.message.model` (per-reply, authoritative);
 * the `session.model` frame the worker appends from Codex's rollout (its
 * `exec --json` stdout never names a model); and opencode's stderr INFO line
 * `message=stream providerID=<p> modelID=<m>` — its `--format json` frames
 * carry no model, so the runner enables `--print-logs` for exactly this.
 * opencode's `small=true` streams (title generation on a cheap model) are
 * skipped for the same reason subagent frames are.
 *
 * Subagent frames (`parent_tool_use_id` set) are skipped: an Explore-style
 * delegate legitimately runs on a cheaper model, and counting it would flag a
 * routine delegation as the upstream swapping the task's model.
 */
export function parseObservedModels(logs: AgentLogLike[]): string[] {
  const seen = new Set<string>();
  let pending: { message: string; timestamp: string } | undefined;
  // stderr arrives in arbitrary chunks too: a `modelID=gpt-6-astra` cut at
  // `gpt-6` would otherwise be read as a different model. Only complete lines
  // are scanned; the unterminated tail waits for the next chunk (or the end).
  let stderrTail = "";
  const scanStderr = (text: string) => {
    for (const model of opencodeStreamModels(text)) {
      seen.add(model);
    }
  };
  for (const log of logs) {
    if (log.stream === "stderr") {
      const lines = (stderrTail + log.message).split(/\r?\n/);
      stderrTail = lines.pop() ?? "";
      scanStderr(lines.join("\n"));
      continue;
    }
    if (log.stream !== "stdout" || log.message === "") {
      continue;
    }
    const split = splitStdout(pending ? `${pending.message}${log.message}` : log.message, pending?.timestamp ?? log.timestamp);
    pending = split.pending;
    for (const frame of split.frames) {
      const event = parseJsonIfComplete(frame.message.trim());
      if (!isRecord(event) || stringValue(event.parent_tool_use_id)) {
        continue;
      }
      const model = tokenUsageModel(event);
      if (model) {
        seen.add(model);
      }
    }
  }
  scanStderr(stderrTail);
  return [...seen];
}

/**
 * The runner thread the transcript ran under, announced by `thread.started`.
 *
 * This is the key that links a task's stdout stream to Codex's on-disk
 * rollout files: a spawned subagent's rollout names this id as its
 * `parent_thread_id`, which is the only way to recover what a delegated agent
 * did — `codex exec --json` projects the root thread only.
 */
const OPENCODE_STREAM_LINE = /message=stream\b(?<rest>[^\n]*)/g;

/** `provider/model` ids from opencode `--print-logs` stream lines, main agent only. */
function opencodeStreamModels(text: string): string[] {
  const models: string[] = [];
  for (const match of text.matchAll(OPENCODE_STREAM_LINE)) {
    const rest = match.groups?.rest ?? "";
    if (/\bsmall=true\b/.test(rest)) {
      continue;
    }
    const provider = /\bproviderID=(\S+)/.exec(rest)?.[1];
    const model = /\bmodelID=(\S+)/.exec(rest)?.[1];
    if (model) {
      models.push(provider ? `${provider}/${model}` : model);
    }
  }
  return models;
}

export function parseAgentThreadId(logs: AgentLogLike[]): string | undefined {
  for (const turn of parseAgentTurns(logs)) {
    if (turn.threadId) {
      return turn.threadId;
    }
  }
  return undefined;
}


/**
 * Global position of each `turn.started`, in the same frame order the usage
 * parser walks.
 *
 * Both parsers carve a stdout row into frames identically, so a single
 * monotonic counter over (row, frame) gives usage samples and turn boundaries
 * a common ordering — which timestamps cannot, because every frame from one
 * row carries that row's single timestamp.
 */
function turnStartOrder(logs: AgentLogLike[]): number[] {
  const starts: number[] = [];
  let position = 0;
  let pending: { message: string; timestamp: string } | undefined;

  for (const log of logs) {
    if (log.stream !== "stdout") {
      continue;
    }
    const framed = stdoutJsonFrames(
      pending ? `${pending.message}${log.message}` : log.message,
      pending?.timestamp ?? log.timestamp,
    );
    pending = framed.pending;
    for (const frame of framed.items) {
      if (isTurnStartFrame(frame.message)) {
        starts.push(position);
      }
      position += 1;
    }
  }
  return starts;
}

function isTurnStartFrame(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed.startsWith("{")) {
    return false;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isRecord(parsed) && normalizedType(parsed.type) === "turn_started";
  } catch {
    return false;
  }
}

/**
 * The item that best represents "what is happening now" for a task summary.
 *
 * Deliberately not `items.at(-1)`. Lifecycle merging folds a command's
 * `item.completed` frame back into the position where that command first
 * appeared, so array order is build order, not time order — a stderr warning
 * emitted mid-command stays after the command that has since succeeded, and
 * the last element is a resolved warning rather than the current state.
 *
 * Picks the latest by timestamp, and on a tie the later element, since equal
 * timestamps are frames from one stdout row in emission order.
 */
export function latestTranscriptItem(items: AgentTranscriptItem[]): AgentTranscriptItem | undefined {
  let best: AgentTranscriptItem | undefined;
  for (const item of items) {
    if (!best || item.timestamp >= best.timestamp) {
      best = item;
    }
  }
  return best;
}

/**
 * One-line gist of an item, for a summary that has room for a single line.
 *
 * Prose-carrying items show their actual text: an assistant conclusion like
 * "修复完成，测试全部通过" is the answer an operator wants, and rendering only
 * the generic kind label ("Agent 输出") sent them to the transcript tab to
 * learn anything. Items whose meaning IS their structure — a command, a tool
 * call, a delegation — have no useful prose and keep their semantic title.
 */
export function transcriptItemGist(item: AgentTranscriptItem): string | undefined {
  switch (item.kind) {
    case "assistant":
    case "user":
    case "event":
    case "raw":
      return firstMeaningfulLine(item.message);
    case "reasoning":
      return firstMeaningfulLine(item.text);
    default:
      return undefined;
  }
}

/** First non-blank line, so a leading newline does not render as emptiness. */
function firstMeaningfulLine(text: string): string | undefined {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

export function parseAgentTurns(
  logs: AgentLogLike[],
  options: { baselineLogs?: AgentLogLike[]; baseline?: AgentTokenUsageBaseline; terminalOutput?: boolean } = {},
): AgentTurn[] {
  const items = parseAgentTranscript(logs, options);
  // Codex reports usage as a running total for the SESSION, not the task. A
  // resumed session (plan revision, follow-up) starts from the previous task's
  // total, so without the baseline the first sample is read as if it started
  // at zero and the turn header claims the whole session's spend — contradicting
  // the task overview directly above it, which does subtract the baseline.
  const usage = parseAgentTokenUsage(logs, options);
  const turns: AgentTurn[] = [];
  let current: AgentTurn | undefined;
  let threadId: string | undefined;

  const openTurn = (startedAt: string) => {
    // Opening a turn closes whatever was still open. A runner can emit items
    // before its first `turn.started` (and Codex re-announces a thread
    // mid-stream); leaving that bucket open would report it as forever
    // "running" AND make its unbounded time range swallow every later usage
    // sample, so each turn showed the whole task's token total.
    closeTurn(startedAt, "completed");
    const index = turns.length;
    const turn: AgentTurn = {
      id: `${threadId ?? "thread"}#${index}`,
      index,
      ...(threadId ? { threadId } : {}),
      startedAt,
      status: "running",
      items: [],
    };
    turns.push(turn);
    current = turn;
    return turn;
  };

  const closeTurn = (completedAt: string, status: "completed" | "failed") => {
    if (!current) {
      return;
    }
    current.completedAt = completedAt;
    current.status = status === "failed" || current.items.some((entry) => itemStatus(entry) === "failed")
      ? "failed"
      : "completed";
    current = undefined;
  };

  for (const item of items) {
    const boundary = item.kind === "event" ? turnBoundary(item.label) : undefined;
    if (boundary === "thread_started") {
      threadId = item.kind === "event" ? threadIdFromLabel(item) : undefined;
      continue;
    }
    if (boundary === "turn_started") {
      openTurn(item.timestamp);
      continue;
    }
    if (boundary === "turn_completed") {
      closeTurn(item.timestamp, "completed");
      continue;
    }
    if (boundary === "thread_completed") {
      // A thread ending ends whatever turn was open. Not every runner emits a
      // matching `turn.completed` — the repo's own fake-codex sends
      // `thread.started → item.completed → thread.completed` — and skipping
      // this left a finished run reported as "进行中" forever, which also kept
      // it expanded and treated as streaming.
      closeTurn(item.timestamp, "completed");
      continue;
    }
    const turn = current ?? openTurn(item.timestamp);
    item.turnId = turn.id;
    turn.items.push(item);
  }

  // A turn still open at end of stream is genuinely still running (or the
  // runner died); leave status "running" but reflect any failure inside it.
  for (const turn of turns) {
    if (turn.status === "running" && turn.items.some((entry) => itemStatus(entry) === "failed")) {
      turn.status = "failed";
    }
  }

  // Each usage sample belongs to exactly ONE turn — the last one that had
  // started by then. "By then" is measured in FRAME ORDER, not by timestamp:
  // every frame carved out of a single stdout row inherits that row's one
  // timestamp, so two whole turns can share a timestamp and a time comparison
  // hands both samples to the later turn (the first turn showed no tokens and
  // the second showed the running total).
  const boundaryOrder = turnStartOrder(logs);
  const totals = new Map<string, AgentTokenUsageTotals>();
  usage.samples.forEach((sample) => {
    // The sample carries its own frame position. A parallel list of
    // usage-bearing frames would count frames the parser then dropped as
    // zero-delta (a runner re-reporting an unchanged cumulative total), and
    // from that point on every sample would be read off by one turn.
    const at = sample.position;
    let ownerIndex = -1;
    if (at !== undefined) {
      for (let index = 0; index < boundaryOrder.length; index += 1) {
        if (boundaryOrder[index]! <= at) {
          ownerIndex = index;
        }
      }
    }
    // Fall back to the time comparison when frame positions are unavailable
    // (a runner that reports usage without ever announcing a turn).
    const owner = turns[ownerIndex] ?? [...turns].reverse().find((turn) => sample.timestamp >= turn.startedAt);
    if (!owner) {
      return;
    }
    totals.set(owner.id, addTokenUsage(totals.get(owner.id) ?? emptyTokenUsage(), sample));
  });
  for (const turn of turns) {
    const total = totals.get(turn.id);
    if (total && hasTokenUsage(total)) {
      turn.usage = total;
    }
  }

  return turns.filter((turn) => turn.items.length > 0);
}

function itemStatus(item: AgentTranscriptItem): TranscriptCommandStatus | undefined {
  return "status" in item ? item.status : undefined;
}

function turnBoundary(label: string): string | undefined {
  const normalized = normalizedType(label);
  return normalized === "thread_started" ||
    normalized === "thread_completed" ||
    normalized === "turn_started" ||
    normalized === "turn_completed"
    ? normalized
    : undefined;
}

function threadIdFromLabel(item: Extract<AgentTranscriptItem, { kind: "event" }>): string | undefined {
  return item.id;
}

/**
 * Claude stream-json emits the final reply TWICE: once as an `assistant`
 * frame and again in the terminal `{"type":"result"}` frame. Rendering both
 * duplicates the final reply in the web transcript (a previous review review).
 *
 * The terminal frame is dropped only when the NEAREST PRECEDING non-event
 * item is an assistant item with the same text (a previous review review, round 2/3).
 * Interleaved stderr warnings and event frames are skipped when looking back:
 * they land between the two halves of the duplicate pair without saying
 * anything about the reply, and treating them as separators let the final
 * reply duplicate again (a previous review review, round 3). Any other assistant item —
 * i.e. a different declaration — still breaks the pairing. The earlier
 * global text match rewrote chronological order: with frames
 * `{"result":"fixed"}`, `{"result":"refused"}`, terminal `{"result":"fixed"}`,
 * the terminal repeat of the EARLY text was dropped and the stream's last
 * declaration flipped from fixed to refused for `structuredFollowupResult`.
 * Claude emits the duplicate pair back to back, so adjacency still collapses
 * the genuine duplicate while preserving order everywhere else.
 *
 * Result-only output (no paired assistant frame, e.g. a runner that only
 * forwards the terminal frame) keeps its single item, so the reply is never
 * lost.
 *
 * Cursor identifies its terminal aggregate with `request_id`; when it emitted
 * text fragments first, those fragments are replaced by the complete result.
 */
function dropDuplicateTerminalReply(items: AgentTranscriptItem[]): AgentTranscriptItem[] {
  const kept: AgentTranscriptItem[] = [];
  for (const item of items) {
    if (item.kind === "assistant" && item.terminal && item.aggregateTerminal) {
      let boundary = kept.length - 1;
      while (boundary >= 0) {
        const candidate = kept[boundary];
        if (candidate?.kind === "user" || (candidate?.kind === "assistant" && candidate.terminal)) break;
        boundary -= 1;
      }
      const tail = kept.slice(boundary + 1);
      const combined = tail
        .flatMap((candidate) => candidate.kind === "assistant" && !candidate.terminal ? [candidate.message] : [])
        .join("")
        .replace(/\s+/g, "");
      if (combined && combined === item.message.replace(/\s+/g, "")) {
        // The tail runs to the end of `kept`: cut it there and append what stays, one by one (no spread of a long tail).
        kept.length = boundary + 1;
        for (const candidate of tail) if (candidate.kind !== "assistant" || candidate.terminal) kept.push(candidate);
        kept.push(item);
        continue;
      }
    }
    const previous = nearestDeclaration(kept);
    if (
      item.kind === "assistant" &&
      item.terminal &&
      previous?.kind === "assistant" &&
      !previous.terminal &&
      previous.message.trim() === item.message.trim()
    ) {
      continue;
    }
    kept.push(item);
  }
  return kept;
}

/**
 * Walks back over stderr warnings and other event frames — which carry no
 * declaration — to the last item that could pair with a terminal frame.
 */
function nearestDeclaration(kept: AgentTranscriptItem[]): AgentTranscriptItem | undefined {
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const candidate = kept[index];
    if (candidate.kind === "event") {
      continue;
    }
    return candidate;
  }
  return undefined;
}


export interface StdoutChunk {
  message: string;
  timestamp: string;
}

export interface SplitStdout {
  /** Frames complete in this chunk, in order. */
  frames: StdoutChunk[];
  /** A tail that has opened a JSON value but not closed it yet. */
  pending?: StdoutChunk;
}

/**
 * Splits one stdout chunk into complete frames plus an optional carry-over.
 *
 * THE single place that decides where a frame ends. It used to be reimplemented
 * per consumer — the transcript, the usage ingester, and the operator log view
 * each had their own copy — and every copy drifted independently: one of them
 * flushed the buffer on an interleaved stderr row, another buffered plain text
 * that could never become JSON and so swallowed the following frame. Both bugs
 * lost whole frames, and both had to be found twice.
 *
 * The rule, in one place: a chunk is newline-delimited; the last segment is
 * carried over ONLY if it has opened a JSON value it has not yet closed.
 * Anything else — plain progress output, a startup banner, a frame that merely
 * lacked its trailing newline — is complete on arrival.
 */
export function splitStdout(message: string, timestamp: string): SplitStdout {
  const segments = message.split(/\r?\n/);
  // A trailing newline yields a final empty segment, which is not a tail.
  const tail = /\r?\n$/.test(message) ? undefined : segments.pop();
  const frames = segments
    .filter((segment) => segment.trim() !== "")
    .map((segment) => ({ message: segment, timestamp }));

  if (tail === undefined || tail.trim() === "") {
    return { frames };
  }
  if (isPendingJson(tail)) {
    return { frames, pending: { message: tail, timestamp } };
  }
  return { frames: [...frames, { message: tail, timestamp }] };
}

/**
 * Whether a tail must wait for more input: it is a valid PREFIX of JSON that
 * has not closed yet. Plain text never waits — buffering it only lets it
 * concatenate onto the next frame and destroy both.
 *
 * Testing the first character alone was not enough: a runtime that prefixes
 * its plain output (`[INFO] starting`, `[debug] ready`) opens with `[`, was
 * held as a pending array, and swallowed the next frame exactly like the
 * unprefixed case did. `isJsonPrefix` scans the text instead, so `[INFO]` is
 * rejected at the `I` — an array can only hold a value or `]` there.
 */
function isPendingJson(tail: string): boolean {
  const trimmed = tail.trim();
  return isJsonPrefix(trimmed) && parseJsonIfComplete(trimmed) === undefined;
}

/**
 * Whether `value` could be extended into valid JSON.
 *
 * A hand-written scanner rather than trial parses: the question is about text
 * that is by definition incomplete, which `JSON.parse` can only ever reject.
 * It walks the same grammar, tracking container nesting and what may legally
 * come next, and returns false the moment it sees something no continuation
 * could rescue.
 */
function isJsonPrefix(value: string): boolean {
  type Expect = "value" | "afterValue" | "key" | "colon";
  const stack: Array<"object" | "array"> = [];
  let expect: Expect = "value";
  let index = 0;

  const closeContainer = (kind: "object" | "array"): boolean => {
    if (stack.pop() !== kind) {
      return false;
    }
    expect = "afterValue";
    return true;
  };

  while (index < value.length) {
    const char = value[index]!;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    switch (expect) {
      case "value":
      case "afterValue": {
        // `afterValue` only reaches here for a closing bracket, which ends the
        // container the value belonged to.
        if (expect === "afterValue") {
          if (char === "}" || char === "]") {
            if (!closeContainer(char === "}" ? "object" : "array")) {
              return false;
            }
            index += 1;
            continue;
          }
          if (char === ",") {
            const container = stack.at(-1);
            if (!container) {
              return false;
            }
            expect = container === "object" ? "key" : "value";
            index += 1;
            continue;
          }
          return false;
        }
        if (char === "{") {
          stack.push("object");
          expect = "key";
          index += 1;
          continue;
        }
        if (char === "[") {
          stack.push("array");
          // An empty array closes immediately, so a `]` is legal here too.
          expect = "value";
          index += 1;
          continue;
        }
        if (char === "]" && stack.at(-1) === "array") {
          if (!closeContainer("array")) {
            return false;
          }
          index += 1;
          continue;
        }
        if (char === '"') {
          const end = scanString(value, index);
          if (end === undefined) {
            // Unterminated string: a valid prefix, and nothing after it can
            // change that.
            return true;
          }
          expect = "afterValue";
          index = end;
          continue;
        }
        const literal = scanLiteral(value, index);
        if (literal === undefined) {
          return false;
        }
        if (literal === value.length) {
          // Ran to the end mid-literal (`tru`, `-1.2e`): still a valid prefix.
          return true;
        }
        expect = "afterValue";
        index = literal;
        continue;
      }
      case "key": {
        if (char === "}" && stack.at(-1) === "object") {
          if (!closeContainer("object")) {
            return false;
          }
          index += 1;
          continue;
        }
        if (char !== '"') {
          return false;
        }
        const end = scanString(value, index);
        if (end === undefined) {
          return true;
        }
        expect = "colon";
        index = end;
        continue;
      }
      case "colon": {
        if (char !== ":") {
          return false;
        }
        expect = "value";
        index += 1;
        continue;
      }
    }
  }

  // Consumed everything without contradiction. A prefix is still open when a
  // container is unclosed or a value is still awaited; a COMPLETE top-level
  // value is not a prefix, and the caller parses that case directly.
  return stack.length > 0 || expect !== "afterValue";
}

/** Index just past a complete string literal, or undefined if unterminated. */
function scanString(value: string, start: number): number | undefined {
  for (let index = start + 1; index < value.length; index += 1) {
    const char = value[index]!;
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === '"') {
      return index + 1;
    }
  }
  return undefined;
}

/**
 * Index just past a number/true/false/null, `value.length` if it ran to the
 * end (so far so good, but incomplete), or undefined if the text cannot start
 * one at all.
 */
function scanLiteral(value: string, start: number): number | undefined {
  if (!/[-\d tfn]/.test(value[start]!)) {
    return undefined;
  }
  let index = start;
  while (index < value.length && /[-+.\deEtruefalsn]/.test(value[index]!)) {
    index += 1;
  }
  if (index === start) {
    return undefined;
  }
  const token = value.slice(start, index);
  if (index === value.length) {
    // Ran to the end: accept any prefix a literal could still grow into,
    // including a bare `-` or a number stopped mid-exponent (`-1.5e`).
    return /^(?:-?(?:\d[\d.]*(?:[eE][+-]?\d*)?)?|t(?:r(?:u(?:e)?)?)?|f(?:a(?:l(?:s(?:e)?)?)?)?|n(?:u(?:l(?:l)?)?)?)$/.test(token)
      ? value.length
      : undefined;
  }
  return /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/.test(token) ? index : undefined;
}

function stdoutJsonFrames(message: string, timestamp: string): {
  items: StdoutChunk[];
  pending?: StdoutChunk;
} {
  const { frames, pending } = splitStdout(message, timestamp);
  return { items: frames, ...(pending ? { pending } : {}) };
}

function tokenUsageFrame(message: string, timestamp: string, fallbackSource?: string, fallbackModel?: string): TokenUsageFrame | undefined {
  const event = parseJsonIfComplete(message.trim());
  if (!isRecord(event)) {
    return undefined;
  }
  const usage = usageRecord(event);
  if (!usage) {
    return undefined;
  }
  const totals = tokenUsageTotals(usage);
  if (!hasTokenUsage(totals)) {
    return undefined;
  }
  const type = stringValue(event.type);
  return {
    timestamp,
    label: type ?? "token usage",
    source: tokenUsageSource(event) ?? fallbackSource,
    model: tokenUsageModel(event) ?? fallbackModel,
    totals,
  };
}

/**
 * `codex exec fork` (review-view-design §17.2) starts a new thread whose
 * `turn.completed` usage includes everything its parent had used. Codex says
 * nothing about the parent, so the worker appends this frame to the forked
 * run's log before recording the child's cumulative usage.
 */
export const CODEX_FORK_FRAME_TYPE = "thread.forked";

/** The first Codex thread announcement in a stdout chunk of complete frames. */
export function codexStartedThreadId(stdout: string): string | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const event = parseJsonIfComplete(line.trim());
    if (isRecord(event) && event.type === "thread.started" && typeof event.thread_id === "string") {
      return event.thread_id;
    }
  }
  return undefined;
}

export function codexForkFrame(threadId: string, forkedFrom: string): string {
  return `${JSON.stringify({ type: CODEX_FORK_FRAME_TYPE, thread_id: threadId, forked_from: forkedFrom })}\n`;
}

/** Build the fork receipt once stdout identifies the child thread. */
export function codexForkFrameForOutput(stdout: string, forkedFrom: string): string | undefined {
  const child = codexStartedThreadId(stdout);
  return child ? codexForkFrame(child, forkedFrom) : undefined;
}

function codexForkFrameOf(message: string): { threadId: string; forkedFrom: string } | undefined {
  const event = parseJsonIfComplete(message.trim());
  if (!isRecord(event) || normalizedType(event.type) !== "thread_forked") {
    return undefined;
  }
  const threadId = stringValue(event.thread_id);
  const forkedFrom = stringValue(event.forked_from);
  return threadId && forkedFrom ? { threadId, forkedFrom } : undefined;
}

function tokenUsageFrameSource(message: string): string | undefined {
  const event = parseJsonIfComplete(message.trim());
  if (!isRecord(event)) {
    return undefined;
  }
  return normalizedType(event.type) === "thread_started" ? tokenUsageSource(event) : undefined;
}

function tokenUsageFrameModel(message: string): string | undefined {
  const event = parseJsonIfComplete(message.trim());
  if (!isRecord(event)) {
    return undefined;
  }
  return tokenUsageModel(event);
}

function tokenUsageModel(event: Record<string, unknown>): string | undefined {
  const payload = recordValue(event.payload);
  const item = recordValue(event.item);
  const message = recordValue(event.message);
  return stringValue(event.model) ??
    stringValue(payload?.model) ??
    stringValue(item?.model) ??
    stringValue(message?.model);
}

function nonStdoutItem(log: AgentLogLike): AgentTranscriptItem {
  return {
    kind: "event",
    label: log.stream,
    message: log.message,
    stream: log.stream,
    timestamp: log.timestamp,
  };
}

function stdoutFrames(message: string, timestamp: string): {
  items: UnmergedTranscriptItem[];
  pending?: { message: string; timestamp: string };
} {
  const { frames, pending } = splitStdout(message, timestamp);
  return {
    items: frames.flatMap((frame) => {
      const item = parseStdoutFrame(frame.message, frame.timestamp);
      return item ? [item] : [];
    }),
    ...(pending ? { pending } : {}),
  };
}


/** Frames that carry nothing a reader would ever look for — see `isNoiseFrame`. */
function parseStdoutFrame(message: string, timestamp: string): UnmergedTranscriptItem | undefined {
  const trimmed = message.trim();
  if (!looksJsonLike(trimmed)) {
    return rawItem({ message: stripAnsi(message), stream: "stdout", timestamp }, "plain_text");
  }

  let event: unknown;
  try {
    event = JSON.parse(trimmed) as unknown;
  } catch {
    return rawItem({ message, stream: "stdout", timestamp }, "malformed_json");
  }

  if (isNoiseFrame(event)) {
    return undefined;
  }

  const transcriptItem = eventToTranscriptItem(event, timestamp);
  return transcriptItem ?? rawItem({ message, stream: "stdout", timestamp }, "unknown_event");
}

/**
 * Bookkeeping frames with no content at all: a heartbeat repeated every few
 * seconds for a running tool call, an empty background-task list, and the
 * terminal `result` frame of a successful run that carries no text (its text
 * form is handled by `conversationalText`). Rendering them as raw JSON buried
 * the transcript — 24 such rows in a 10-task sample.
 */
function isNoiseFrame(event: unknown): boolean {
  if (!isRecord(event)) {
    return false;
  }
  const type = normalizedType(event.type);
  if (type === "tool_progress" && event.heartbeat === true) {
    return true;
  }
  const subtype = stringValue(event.subtype);
  if (type === "system" && subtype === "background_tasks_changed") {
    return !Array.isArray(event.tasks) || event.tasks.length === 0;
  }
  if (type === "result" && event.is_error !== true && !stringValue(event.result)) {
    return true;
  }
  if (type === "thinking" && !stringValue(event.text)) {
    return true;
  }
  return false;
}

function eventToTranscriptItem(event: unknown, timestamp: string): UnmergedTranscriptItem | undefined {
  if (!isRecord(event)) {
    return undefined;
  }

  const type = normalizedType(event.type);
  if (type === "thread_started" || type === "thread_completed" || type === "turn_started" || type === "turn_completed") {
    const label = stringValue(event.type) ?? type.replaceAll("_", ".");
    const threadId = stringValue(event.thread_id) ?? stringValue(event.threadId);
    return {
      kind: "event",
      label,
      message: label,
      stream: "stdout",
      timestamp,
      // Carries the thread id for `parseAgentTurns`; boundary events are
      // consumed there and never rendered, so this never collides with the
      // item ids used for lifecycle reduction.
      ...(threadId ? { id: threadId } : {}),
    };
  }

  // Tool blocks first: a Claude frame can carry a preamble `text` alongside a
  // `tool_use`, and reading the prose first would drop the call, leaving its
  // paired `tool_result` as an untitled row. The tool call is the item with
  // lifecycle identity; the preamble is folded into its input preview.
  const claudeBlock = claudeContentBlockItem(event, type, timestamp);
  if (claudeBlock) {
    return claudeBlock;
  }

  const cursorToolCall = cursorToolCallItem(event, type, timestamp);
  if (cursorToolCall) {
    return cursorToolCall;
  }

  if (type === "thinking") {
    const text = stringValue(event.text)?.trim();
    return text ? { kind: "reasoning", text, timestamp } : undefined;
  }

  const opencodeText = opencodeTextItem(event, timestamp);
  if (opencodeText) return opencodeText;

  const directMessage = conversationalText(event);
  if (directMessage) {
    if (directMessage.role === "user") return { kind: "user", message: directMessage.message, timestamp };
    return {
      kind: "assistant",
      message: directMessage.message,
      timestamp,
      ...(directMessage.terminal ? { terminal: true as const } : {}),
      ...(directMessage.aggregateTerminal ? { aggregateTerminal: true as const } : {}),
    };
  }
  const opencodePart = opencodePartItem(event, type, timestamp);
  if (opencodePart) {
    return opencodePart;
  }
  // Worker-appended after a Codex run, from the rollout file (see
  // codexRolloutModel); the model is otherwise absent from exec output.
  if (type === "session_model") {
    const model = stringValue(event.model);
    return model
      ? { kind: "event", label: "session.model", message: `实际模型 · ${model}`, stream: "stdout", timestamp }
      : undefined;
  }
  // Worker-appended after a `codex exec fork` run (codexForkFrame).
  if (type === "thread_forked") {
    const from = stringValue(event.forked_from);
    return from
      ? { kind: "event", label: CODEX_FORK_FRAME_TYPE, message: `会话分叉自 ${from}`, stream: "stdout", timestamp }
      : undefined;
  }
  // Claude and Cursor emit the same stream-json session banner shape. The
  // transcript has no task-agent context, so do not guess from shared fields.
  if (type === "system" && stringValue(event.subtype) === "init") {
    const model = stringValue(event.model);
    return {
      kind: "event",
      label: "session.init",
      message: model ? `Agent 会话已启动 · ${model}` : "Agent 会话已启动",
      stream: "stdout",
      timestamp,
    };
  }
  // Claude background-task bookkeeping. Worth one muted line each — the reader
  // needs to know work was spawned — but not a JSON blob.
  if (type === "system" && stringValue(event.subtype) === "task_started") {
    const description = stringValue(event.description);
    return {
      kind: "notice",
      label: "后台任务",
      message: description ? `已启动 · ${description}` : "已启动",
      stream: "stdout",
      timestamp,
    };
  }
  if (type === "system" && stringValue(event.subtype) === "task_notification") {
    const status = stringValue(event.status) ?? "更新";
    const summary = stringValue(event.summary);
    return {
      kind: "notice",
      label: "后台任务",
      message: summary ? `${status} · ${summary}` : status,
      stream: "stdout",
      timestamp,
    };
  }
  // {"subtype":"task_updated","patch":{"status":"completed",...}} — a state
  // change with no prose; only the new status is worth a line.
  if (type === "system" && stringValue(event.subtype) === "task_updated") {
    const patch = isRecord(event.patch) ? event.patch : undefined;
    return {
      kind: "notice",
      label: "后台任务",
      message: `已更新${patch && stringValue(patch.status) ? ` · ${stringValue(patch.status)}` : ""}`,
      stream: "stdout",
      timestamp,
    };
  }
  if (type === "system" && stringValue(event.subtype) === "background_tasks_changed") {
    // Empty lists are dropped upstream by `isNoiseFrame`; a non-empty one says
    // how much work is now in flight.
    const tasks = Array.isArray(event.tasks) ? event.tasks : [];
    return {
      kind: "notice",
      label: "后台任务",
      message: `进行中 · ${tasks.length}`,
      stream: "stdout",
      timestamp,
    };
  }
  // opencode run-level failure: {"type":"error","error":{"name","data":{"message"}}}
  if (type === "error" && isRecord(event.error)) {
    const error = event.error;
    const data = isRecord(error.data) ? error.data : undefined;
    const message = (data ? stringValue(data.message) : undefined) ?? stringValue(error.name);
    if (message) {
      return { kind: "event", label: "error", message, stream: "stderr", timestamp };
    }
  }

  const itemRecord = isRecord(event.item) ? event.item : undefined;
  const item = threadItemDetails(itemRecord);
  if (!item) {
    return undefined;
  }

  const built = buildThreadItem(item, type, timestamp);
  return built ? { ...built, ...threadItemIdentity(itemRecord, item, type) } : undefined;
}

/** Cursor Agent `--output-format stream-json` tool lifecycle frames. */
function cursorToolCallItem(
  event: Record<string, unknown>,
  type: string | undefined,
  timestamp: string,
): AgentTranscriptItem | undefined {
  if (type !== "tool_call") return undefined;
  const toolCall = recordValue(event.tool_call) ?? recordValue(event.toolCall);
  if (!toolCall) return undefined;
  const union = recordValue(toolCall.tool);
  const direct = Object.entries(toolCall).find(([, value]) => isRecord(value));
  const rawName = stringValue(union?.case) ?? direct?.[0] ?? "tool_call";
  const payload = recordValue(union?.value) ?? (direct && isRecord(direct[1]) ? direct[1] : toolCall);
  const tool = rawName === "shellToolCall"
    ? "Bash"
    : rawName.replace(/ToolCall$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (char) => char.toUpperCase());
  const args = payload ? payload.args : undefined;
  const result = payload ? payload.result : undefined;
  const resultRecord = recordValue(result);
  const nativeResult = resultRecord
    ? Object.entries(resultRecord).find(([key]) => ["success", "approved", "failure", "rejected"].includes(key))
    : undefined;
  const resultCase = stringValue(resultRecord?.case) ?? nativeResult?.[0];
  const resultValue = resultRecord?.value ?? nativeResult?.[1] ?? result;
  const completed = stringValue(event.subtype) === "completed";
  const failed = completed && Boolean(resultCase && resultCase !== "success" && resultCase !== "approved");
  const id = stringValue(event.call_id) ?? stringValue(event.callId);
  const { command, rest } = splitCommandInput(tool, args);
  return {
    kind: "tool",
    title: tool,
    tool,
    provider: undefined,
    input: compactJsonPreview(rest),
    ...(command ? { command } : {}),
    output: completed ? stripAnsi(compactJsonPreview(resultValue) ?? "") : "",
    status: completed ? failed ? "failed" : "succeeded" : "running",
    timestamp,
    durationMs: undefined,
    ...(id ? {
      id,
      lifecycle: completed ? "completed" as const : "started" as const,
    } : {}),
  };
}

/**
 * Claude stream-json frames whose `message.content` is not prose: a
 * `thinking` block, a `tool_use` call, or the `tool_result` the harness echoes
 * back as a `user` frame. `conversationalText` only reads `text` parts, so
 * without this every tool round-trip rendered as two raw JSON blobs — the
 * whole review transcript was unreadable.
 *
 * `tool_use.id` and `tool_result.tool_use_id` are the same id, so the pair is
 * emitted as started/completed lifecycle frames and `reduceLifecycleItems`
 * folds them into one tool row, exactly as Codex's item.started/completed.
 * Block priority when a frame carries several: `tool_use` > `tool_result` >
 * `text` (handed to `conversationalText`) > `thinking`. The tool call owns the
 * lifecycle identity and a preamble `text` folds into its input preview; a
 * `thinking` block only surfaces when nothing else in the frame would, so a
 * thinking + text frame still renders the text. Claude emits one block per
 * frame in practice; this ordering is the bounded fallback for when it does not.
 */
function claudeContentBlockItem(
  event: Record<string, unknown>,
  type: string | undefined,
  timestamp: string,
): AgentTranscriptItem | undefined {
  if (type !== "assistant" && type !== "user") {
    return undefined;
  }
  const message = isRecord(event.message) ? event.message : undefined;
  const content = message && Array.isArray(message.content) ? message.content : undefined;
  if (!content) {
    return undefined;
  }
  const blocks = content.filter(isRecord);
  const typed = (wanted: string) => blocks.find((block) => stringValue(block.type) === wanted);
  const preamble = blocks
    .flatMap((block) => (stringValue(block.type) === "text" ? [stringValue(block.text)?.trim() ?? ""] : []))
    .filter(Boolean)
    .join("\n");
  const toolUse = typed("tool_use");
  const toolResult = typed("tool_result");
  const thinking = typed("thinking") ?? typed("redacted_thinking");
  const ordered = [toolUse, toolResult, ...(preamble ? [] : [thinking])].filter((block) => block !== undefined);
  for (const block of ordered) {
    const blockType = stringValue(block.type);
    if (blockType === "thinking" || blockType === "redacted_thinking") {
      // Behind a third-party base URL Claude ships the block with only its
      // signature and an empty `thinking`; the row still marks that the model
      // deliberated, which is what the reader scanning the transcript needs.
      const text = stringValue(block.thinking)?.trim() || HIDDEN_REASONING;
      return { kind: "reasoning", text, timestamp };
    }
    if (blockType === "tool_use") {
      const id = stringValue(block.id);
      const tool = stringValue(block.name) ?? "tool_call";
      const { command, rest } = splitCommandInput(tool, block.input);
      return {
        kind: "tool",
        title: tool,
        tool,
        provider: undefined,
        input: [preamble, compactJsonPreview(rest)].filter(Boolean).join("\n") || undefined,
        ...(command ? { command } : {}),
        output: "",
        status: "running",
        timestamp,
        durationMs: undefined,
        ...(id ? { id, lifecycle: "started" as const } : {}),
      };
    }
    if (blockType === "tool_result") {
      const id = stringValue(block.tool_use_id);
      const failed = block.is_error === true;
      // No title/tool here: the placeholder would overwrite the real name
      // from the paired `tool_use` frame during lifecycle merge. Both fields
      // are required by the type, so they go in as empty strings, which the
      // merge treats as "not carried".
      return {
        kind: "tool",
        title: "",
        tool: "",
        provider: undefined,
        input: undefined,
        output: stripAnsi(toolResultText(block.content)),
        status: failed ? "failed" : "succeeded",
        timestamp,
        durationMs: undefined,
        ...(id ? { id, lifecycle: "completed" as const } : {}),
      };
    }
  }
  return undefined;
}

/**
 * Lifts the shell command out of a bash-style tool call's input, so the
 * renderer can show it as a command block. The remaining keys (description,
 * timeout, …) stay in the JSON preview; an input reduced to nothing yields
 * `undefined` rather than an empty object.
 */
function splitCommandInput(tool: string, input: unknown): { command?: string; rest: unknown } {
  if (tool.toLowerCase() !== "bash" || !isRecord(input)) {
    return { rest: input };
  }
  const command = stringValue(input.command);
  if (!command) {
    return { rest: input };
  }
  const { command: _command, ...rest } = input;
  return { command, rest };
}

/** `tool_result.content` is a string or a list of `{type:"text",text}` parts. */
function toolResultText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .flatMap((part) => (isRecord(part) ? [stringValue(part.text) ?? ""] : typeof part === "string" ? [part] : []))
    .filter(Boolean)
    .join("\n");
}

/**
 * opencode `run --format json` frames other than `text` (handled by
 * `conversationalText`): `{"type":"tool_use","part":{type:"tool",tool,callID,
 * state:{status,input,output,title,time}}}`, `{"type":"reasoning","part":
 * {text}}`, and the `step_start`/`step_finish` bookends. The bookends carry
 * only ids, a snapshot sha and token counts (already consumed by the usage
 * parser), so they render as one compact event line each instead of raw JSON.
 *
 * `callID` is stable across the running/completed frames of one call, so it
 * is used as the lifecycle id and repeated frames fold into one tool row.
 */
function opencodePartItem(
  event: Record<string, unknown>,
  type: string | undefined,
  timestamp: string,
): AgentTranscriptItem | undefined {
  const part = isRecord(event.part) ? event.part : undefined;
  if (!part) {
    return undefined;
  }
  if (type === "step_start" || type === "step_finish") {
    return {
      kind: "event",
      label: type === "step_start" ? "step.start" : "step.finish",
      message: type === "step_start"
        ? "step.start"
        : `step.finish${stringValue(part.reason) ? ` · ${stringValue(part.reason)}` : ""}`,
      stream: "stdout",
      timestamp,
    };
  }
  if (type === "reasoning") {
    const text = stringValue(part.text)?.trim();
    return text ? { kind: "reasoning", text, timestamp } : undefined;
  }
  if (type === "tool_use" || normalizedType(part.type) === "tool") {
    const state = isRecord(part.state) ? part.state : {};
    const tool = stringValue(part.tool) ?? "tool_call";
    const id = stringValue(part.callID) ?? stringValue(part.callId) ?? stringValue(part.id);
    const status = stringValue(state.status);
    const error = stringValue(state.error);
    const time = isRecord(state.time) ? state.time : undefined;
    const start = time ? numberValue(time.start) : undefined;
    const end = time ? numberValue(time.end) : undefined;
    const decided = status === "completed" || status === "error";
    const { command, rest } = splitCommandInput(tool, state.input);
    return {
      kind: "tool",
      // opencode sets `state.title` to the whole invocation for shell calls;
      // once the command is lifted out it is rendered as its own block, so the
      // header keeps the tool name instead of wrapping the command twice.
      title: command ? tool : stringValue(state.title) ?? tool,
      tool,
      provider: undefined,
      input: compactJsonPreview(rest),
      ...(command ? { command } : {}),
      output: stripAnsi(error || (stringValue(state.output) ?? "")),
      status: status === "error" || error ? "failed" : status === "completed" ? "succeeded" : status ? "running" : "unknown",
      timestamp,
      durationMs: start !== undefined && end !== undefined ? end - start : undefined,
      ...(id ? { id, lifecycle: decided ? "completed" as const : "started" as const } : {}),
    };
  }
  return undefined;
}

/**
 * Item id + lifecycle phase, the two fields `reduceLifecycleItems` needs to
 * collapse Codex's `item.started`/`item.completed` pair into one row. The id
 * lives on the envelope's `item`, not inside `details`, so both are checked.
 */
function threadItemIdentity(
  itemRecord: Record<string, unknown> | undefined,
  item: Record<string, unknown>,
  type: string | undefined,
): AgentTranscriptItemIdentity {
  const id = stringValue(itemRecord?.id) ?? stringValue(item.id);
  const lifecycle = type === "item_started"
    ? "started" as const
    : type === "item_completed" || type === "item_updated"
    ? "completed" as const
    : undefined;
  return {
    ...(id ? { id } : {}),
    // Lifecycle is only meaningful alongside an id — without one there is
    // nothing to reduce against, and setting it would make the item look
    // reducible to `reduceLifecycleItems`.
    ...(id && lifecycle ? { lifecycle } : {}),
  };
}

function buildThreadItem(
  item: Record<string, unknown>,
  type: string | undefined,
  timestamp: string,
): AgentTranscriptItem | undefined {
  const itemType = normalizedType(item.type);
  const fallbackStatus = type === "item_started" ? "running" : undefined;
  if (itemType === "command_execution") {
    const command = stringValue(item.command) ?? "command";
    const exitCode = numberValue(item.exit_code) ?? numberValue(item.exitCode);
    return {
      kind: "command",
      command,
      exitCode,
      output: commandOutput(item),
      status: commandStatus(exitCode, stringValue(item.status), fallbackStatus),
      timestamp,
      durationMs: numberValue(item.duration_ms) ?? numberValue(item.durationMs),
    };
  }

  const itemMessage = conversationalText(item);
  if (itemMessage) {
    return {
      kind: itemMessage.role,
      message: itemMessage.message,
      timestamp,
    };
  }

  if (itemType === "reasoning") {
    const text = stringValue(item.text) ?? stringValue(item.summary);
    return text ? { kind: "reasoning", text, timestamp } : undefined;
  }

  if (isSubagentItemType(itemType)) {
    return subagentItem(item, timestamp, fallbackStatus);
  }

  if (itemType === "browser_action") {
    return browserActionItem(item, timestamp, fallbackStatus);
  }

  if (isToolItemType(itemType)) {
    return toolItem(item, itemType, timestamp, fallbackStatus);
  }

  if (itemType === "error") {
    const message = stringValue(item.message) ?? "Agent error";
    return {
      kind: "event",
      label: "error",
      message,
      stream: "stderr",
      timestamp,
    };
  }

  return undefined;
}

function threadItemDetails(item: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!item) {
    return undefined;
  }
  return isRecord(item.details) ? item.details : item;
}

function conversationalText(value: Record<string, unknown>): {
  role: "assistant" | "user";
  message: string;
  terminal?: true;
  aggregateTerminal?: true;
} | undefined {
  const role = stringValue(value.role);
  const type = normalizedType(value.type);
  let messageRole: "assistant" | "user" | undefined;
  if (type === "assistant_message" || type === "agent_message" || (type === "message" && role === "assistant")) {
    messageRole = "assistant";
  }
  if (type === "user_message" || (type === "message" && role === "user")) {
    messageRole = "user";
  }
  // Claude stream-json: {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":...}]}}
  // and the terminal {"type":"result","result":"<final text>"} frame.
  if (!messageRole && (type === "assistant" || type === "user") && isRecord(value.message)) {
    const nested = conversationalText({ ...value.message, type: "message", role: stringValue(value.message.role) ?? type });
    if (nested) {
      return nested;
    }
  }
  if (!messageRole && type === "result") {
    const resultText = stringValue(value.result);
    if (resultText) {
      return {
        role: "assistant",
        message: resultText,
        terminal: true,
        ...(stringValue(value.request_id) ? { aggregateTerminal: true as const } : {}),
      };
    }
  }
  // opencode --format json: {"type":"text","part":{"text":...}}
  if (!messageRole && type === "text") {
    const part = isRecord(value.part) ? value.part : undefined;
    const partText = part ? stringValue(part.text) : stringValue(value.text);
    if (partText) {
      return { role: "assistant", message: partText };
    }
  }
  if (!messageRole) {
    return undefined;
  }

  const directText = stringValue(value.text) ?? stringValue(value.message);
  if (directText) {
    return { role: messageRole, message: directText };
  }

  if (Array.isArray(value.content)) {
    const parts = value.content.flatMap((part) => {
      if (typeof part === "string") {
        return [part];
      }
      if (isRecord(part)) {
        const text = stringValue(part.text);
        return text ? [text] : [];
      }
      return [];
    });
    const message = parts.join("\n").trim();
    return message ? { role: messageRole, message } : undefined;
  }

  return undefined;
}

function commandStatus(
  exitCode: number | undefined,
  status: string | undefined,
  fallbackStatus?: TranscriptCommandStatus,
): TranscriptCommandStatus {
  const normalized = normalizedType(status);
  if (
    normalized === "running" ||
    normalized === "in_progress" ||
    normalized === "pending"
  ) {
    return "running";
  }
  if (
    normalized === "succeeded" ||
    normalized === "success" ||
    normalized === "completed" ||
    normalized === "ok"
  ) {
    return "succeeded";
  }
  if (
    normalized === "failed" ||
    normalized === "failure" ||
    normalized === "error" ||
    normalized === "errored" ||
    normalized === "declined" ||
    normalized === "cancelled" ||
    normalized === "canceled"
  ) {
    return "failed";
  }
  if (typeof exitCode === "number") {
    return exitCode === 0 ? "succeeded" : "failed";
  }
  if (fallbackStatus) {
    return fallbackStatus;
  }
  return "unknown";
}

function commandOutput(item: Record<string, unknown>): string {
  const stdout = stringValue(item.output) ?? stringValue(item.aggregated_output) ?? stringValue(item.stdout) ?? "";
  const stderr = stringValue(item.stderr) ?? "";
  return stripAnsi([stdout, stderr].filter(Boolean).join("\n").trim());
}

function isToolItemType(type: string | undefined): type is string {
  return type === "mcp_tool_call" ||
    type === "dynamic_tool_call" ||
    type === "tool_call" ||
    type === "function_call" ||
    type === "file_change" ||
    type === "web_search" ||
    type === "image_generation";
}

function browserActionItem(
  item: Record<string, unknown>,
  timestamp: string,
  fallbackStatus?: TranscriptCommandStatus,
): AgentTranscriptItem | undefined {
  const operationId = stringValue(item.operationId);
  if (!operationId) {
    return undefined;
  }
  return {
    kind: "browser_action",
    operationId,
    action: stringValue(item.action),
    url: stringValue(item.url),
    status: commandStatus(undefined, stringValue(item.status), fallbackStatus),
    videoTimeMs: numberValue(item.videoTimeMs),
    screenshotPath: stringValue(item.screenshotPath),
    timestamp,
  };
}

function isSubagentItemType(type: string | undefined): boolean {
  return type === "collab_tool_call" || type === "collab_agent_tool_call" || type === "subagent_tool_call";
}

function toolItem(
  item: Record<string, unknown>,
  itemType: string,
  timestamp: string,
  fallbackStatus?: TranscriptCommandStatus,
): AgentTranscriptItem {
  const provider = toolProvider(item, itemType);
  const tool = toolName(item, itemType);
  const error = errorText(item.error);
  const exitCode = numberValue(item.exit_code) ?? numberValue(item.exitCode);
  const output = error || toolOutput(item, itemType);
  const status = error ? "failed" : commandStatus(exitCode, stringValue(item.status), fallbackStatus);
  const changes = fileChanges(item.changes);
  return {
    kind: "tool",
    title: provider ? `${provider}/${tool}` : tool,
    tool,
    provider,
    input: toolInput(item, itemType),
    output,
    ...(changes.length > 0 ? { changes } : {}),
    status,
    timestamp,
    durationMs: numberValue(item.duration_ms) ?? numberValue(item.durationMs),
  };
}

function fileChanges(value: unknown): TranscriptFileChange[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((change) => {
    if (!isRecord(change)) {
      return [];
    }
    const path = stringValue(change.path) ?? stringValue(change.file);
    const kind = stringValue(change.kind) ?? stringValue(change.type) ?? "change";
    return path ? [{ kind, path }] : [];
  });
}

function toolName(item: Record<string, unknown>, itemType: string): string {
  if (itemType === "file_change") {
    return "file_change";
  }
  if (itemType === "web_search") {
    return "web_search";
  }
  if (itemType === "image_generation") {
    return "image_generation";
  }
  return stringValue(item.tool) ?? stringValue(item.name) ?? stringValue(item.function) ?? "tool_call";
}

function toolProvider(item: Record<string, unknown>, itemType: string): string | undefined {
  if (itemType === "mcp_tool_call") {
    return stringValue(item.server) ?? "mcp";
  }
  if (itemType === "dynamic_tool_call") {
    return stringValue(item.namespace) ?? "dynamic";
  }
  if (itemType === "web_search") {
    return "web";
  }
  if (itemType === "file_change") {
    return "workspace";
  }
  return stringValue(item.server) ?? stringValue(item.namespace);
}

function toolInput(item: Record<string, unknown>, itemType: string): string | undefined {
  if (itemType === "web_search") {
    return stringValue(item.query);
  }
  const input = item.arguments ?? item.input ?? item.params;
  return compactJsonPreview(input);
}

function toolOutput(item: Record<string, unknown>, itemType: string): string {
  const direct = stringValue(item.output) ?? stringValue(item.aggregated_output);
  if (direct) {
    return stripAnsi(direct);
  }
  if (itemType === "file_change") {
    return changesText(item.changes);
  }
  if (itemType === "web_search") {
    return stringValue(item.query) ?? "";
  }
  if (itemType === "image_generation") {
    return stringValue(item.saved_path) ?? stringValue(item.result) ?? stringValue(item.status) ?? "";
  }
  if (isRecord(item.result)) {
    return resultText(item.result);
  }
  if (Array.isArray(item.content_items)) {
    return contentItemsText(item.content_items);
  }
  return "";
}

function resultText(result: Record<string, unknown>): string {
  const content = Array.isArray(result.content) ? contentItemsText(result.content) : "";
  const structured = compactJsonPreview(result.structured_content);
  return [content, structured].filter(Boolean).join("\n");
}

function contentItemsText(items: unknown[]): string {
  return items.flatMap((item) => {
    if (typeof item === "string") {
      return [item];
    }
    if (!isRecord(item)) {
      return [];
    }
    const text = stringValue(item.text) ?? stringValue(item.input_text) ?? stringValue(item.message);
    if (text) {
      return [text];
    }
    const value = compactJsonPreview(item);
    return value ? [value] : [];
  }).join("\n").trim();
}

function changesText(value: unknown): string {
  return fileChanges(value).map((change) => `${change.kind}: ${change.path}`).join("\n");
}

function subagentItem(
  item: Record<string, unknown>,
  timestamp: string,
  fallbackStatus?: TranscriptCommandStatus,
): AgentTranscriptItem {
  const action = stringValue(item.tool) ?? stringValue(item.action) ?? "subagent";
  const agentThreads = stringArray(item.receiver_thread_ids)
    ?? stringArray(item.receiverThreadIds)
    ?? stringArray(item.thread_ids)
    ?? [];
  const agents = subagentStates(item.agents_states);
  const senderThreadId = stringValue(item.sender_thread_id) ?? stringValue(item.senderThreadId);
  return {
    kind: "subagent",
    action,
    ...(senderThreadId ? { senderThreadId } : {}),
    agentThreads,
    agents,
    prompt: stringValue(item.prompt) ?? stringValue(item.message),
    status: commandStatus(undefined, stringValue(item.status), fallbackStatus),
    timestamp,
  };
}

function subagentStates(value: unknown): TranscriptSubagentState[] {
  if (!isRecord(value)) {
    return [];
  }
  return Object.entries(value).flatMap(([threadId, state]) => {
    if (!isRecord(state)) {
      return [];
    }
    const status = stringValue(state.status) ?? "unknown";
    return [{
      threadId,
      status,
      message: stringValue(state.message),
      nickname: stringValue(state.nickname) ?? stringValue(state.name),
      role: stringValue(state.role),
    }];
  });
}

function errorText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (isRecord(value)) {
    return stringValue(value.message) ?? stringValue(value.error);
  }
  return undefined;
}

function usageRecord(event: Record<string, unknown>): Record<string, unknown> | undefined {
  const direct = recordValue(event.usage) ?? recordValue(event.token_usage) ?? recordValue(event.tokenUsage);
  if (direct) {
    return direct;
  }
  // opencode `--format json`: {"type":"step_finish","part":{"type":"step-finish","tokens":{...}}}
  const part = recordValue(event.part);
  const partTokens = part && stringValue(part.type) === "step-finish" ? recordValue(part.tokens) : undefined;
  if (partTokens) {
    return partTokens;
  }
  const item = recordValue(event.item);
  const details = item ? recordValue(item.details) ?? item : undefined;
  return details
    ? recordValue(details.usage) ?? recordValue(details.token_usage) ?? recordValue(details.tokenUsage)
    : undefined;
}

/**
 * Normalises the three usage shapes runners emit into one ledger.
 *
 * OpenAI (Codex `turn.completed`): `cached_input_tokens` is a SUBSET of
 * `input_tokens`, so total = input + output.
 *
 * Anthropic (Claude stream-json `assistant`/`result`): `input_tokens` is only
 * the uncached remainder — `cache_read_input_tokens` and
 * `cache_creation_input_tokens` sit beside it, not inside it. A 3.7M-token
 * review reported as "input 60" is those two fields being dropped. Cache
 * writes are billed near full input price, so they fold into `inputTokens`;
 * cache reads stay in `cachedInputTokens`; total adds all of them.
 *
 * opencode (`step-finish.tokens`): `{input, output, reasoning, cache:{read,
 * write}, total}` with the same independent-cache semantics as Anthropic.
 */
function tokenUsageTotals(usage: Record<string, unknown>): AgentTokenUsageTotals {
  const cache = recordValue(usage.cache);
  const cacheWriteTokens = tokenNumber(
    usage.cache_creation_input_tokens,
    usage.cacheCreationInputTokens,
    cache?.write,
  );
  const cacheReadTokens = tokenNumber(
    usage.cache_read_input_tokens,
    usage.cacheReadInputTokens,
    cache?.read,
  );
  const cacheIsIndependent = cache !== undefined ||
    usage.cache_read_input_tokens !== undefined ||
    usage.cacheReadInputTokens !== undefined ||
    usage.cache_creation_input_tokens !== undefined ||
    usage.cacheCreationInputTokens !== undefined;

  const inputTokens = tokenNumber(
    usage.input_tokens,
    usage.inputTokens,
    usage.prompt_tokens,
    usage.promptTokens,
    usage.input,
  ) + cacheWriteTokens;
  const outputTokens = tokenNumber(
    usage.output_tokens,
    usage.outputTokens,
    usage.completion_tokens,
    usage.completionTokens,
    usage.output,
  );
  const cachedInputTokens = cacheIsIndependent
    ? cacheReadTokens
    : tokenNumber(usage.cached_input_tokens, usage.cachedInputTokens);
  const reasoningOutputTokens = tokenNumber(
    usage.reasoning_output_tokens,
    usage.reasoningOutputTokens,
    usage.reasoning,
  );
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens: tokenNumberOrUndefined(usage.total_tokens, usage.totalTokens, usage.total)
      ?? inputTokens + outputTokens + reasoningOutputTokens + (cacheIsIndependent ? cachedInputTokens : 0),
  };
}

function tokenUsageSource(event: Record<string, unknown>): string | undefined {
  const payload = recordValue(event.payload);
  return stringValue(event.session_id) ??
    stringValue(event.sessionId) ??
    stringValue(event.thread_id) ??
    stringValue(event.threadId) ??
    stringValue(payload?.id) ??
    stringValue(payload?.session_id) ??
    stringValue(payload?.sessionId);
}

function tokenUsageDelta(previous: AgentTokenUsageTotals, current: AgentTokenUsageTotals): AgentTokenUsageTotals {
  return {
    inputTokens: tokenDelta(previous.inputTokens, current.inputTokens),
    outputTokens: tokenDelta(previous.outputTokens, current.outputTokens),
    cachedInputTokens: tokenDelta(previous.cachedInputTokens, current.cachedInputTokens),
    totalTokens: tokenDelta(previous.totalTokens, current.totalTokens),
  };
}

function tokenDelta(previous: number, current: number): number {
  return current >= previous ? current - previous : current;
}

function addTokenUsage(left: AgentTokenUsageTotals, right: AgentTokenUsageTotals): AgentTokenUsageTotals {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

function emptyTokenUsage(): AgentTokenUsageTotals {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 };
}

function hasTokenUsage(usage: AgentTokenUsageTotals): boolean {
  return usage.inputTokens > 0 || usage.outputTokens > 0 || usage.cachedInputTokens > 0 || usage.totalTokens > 0;
}

function rawItem(log: AgentLogLike, reason: "malformed_json" | "plain_text" | "unknown_event"): AgentTranscriptItem {
  return {
    kind: "raw",
    message: log.message,
    reason,
    stream: log.stream,
    timestamp: log.timestamp,
  };
}

function looksJsonLike(value: string): boolean {
  return value.startsWith("{") || value.startsWith("[");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function tokenNumber(...values: unknown[]): number {
  return tokenNumberOrUndefined(...values) ?? 0;
}

function tokenNumberOrUndefined(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.max(0, Math.floor(value));
    }
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return Math.max(0, Math.floor(parsed));
      }
    }
  }
  return undefined;
}

function parseJsonIfComplete(value: string): unknown | undefined {
  if (!looksJsonLike(value)) {
    return undefined;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
}

function normalizedType(value: unknown): string | undefined {
  return typeof value === "string" ? value.replace(/\./g, "_").replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase() : undefined;
}

function compactJsonPreview(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    return value || undefined;
  }
  if (Array.isArray(value) && value.length === 0) {
    return undefined;
  }
  if (isRecord(value) && Object.keys(value).length === 0) {
    return undefined;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return undefined;
  }
}

/** The transcript's last assistant message, if any (was modules/review-view/run.ts; consolidation-plan-2026-11 1.2 M8d-4). */
export function finalAssistantMessage(transcript: AgentTranscriptItem[]): string | undefined {
  const item = [...transcript].reverse().find((entry): entry is Extract<AgentTranscriptItem, { kind: "assistant" }> =>
    entry.kind === "assistant"
  );
  return item?.message;
}
