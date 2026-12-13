import { useAutoFollowScroll } from "../hooks.ts";
import { formatDuration, formatTime, formatTokenCount, trimLine } from "./shared.ts";
import { CodeBlock, CodeBlockCopyButton } from "./ai-elements/code-block.tsx";
import { Markdown } from "./ai-elements/markdown.tsx";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "./ai-elements/reasoning.tsx";
import { Task, TaskContent, TaskItemFile, TaskTrigger } from "./ai-elements/task.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible.tsx";
import { cn } from "../lib/utils.ts";
import { RecordingReference, RecordingText } from "./RecordingReference.tsx";
import { TerminalLogOutput } from "./TerminalLogOutput.tsx";
import {
  ChevronDownIcon,
  FileMinus2,
  FilePenLine,
  FilePlus2,
  PlayCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { HIDDEN_REASONING, describeCommand, isReviewPayloadShape, parseReviewMessage, stripAnsi } from "@ci-agent/shared";
import type { CodexSubagentThread } from "../api.ts";
import type { AgentTranscriptItem, AgentTurn, ReviewMessage, ReviewPayload, ReviewPayloadComment, TranscriptCommandStatus, TranscriptFileChange } from "@ci-agent/shared";

/**
 * The text the parser substitutes for a thinking block that arrived empty —
 * every Claude run behind a custom base URL produces a long stretch of them.
 * They are still evidence that the model thought, so they are shown, but as one
 * compact counted row rather than 56 identical folds.
 */

/** `opencode --print-logs` prefixes every stderr line with its own header. */
const OPENCODE_LOG_PREFIX = /^timestamp=\S+ level=(\w+) run=\S+ /;

export function TranscriptStream({
  autoFollow = false,
  isReviewTask = false,
  items,
  subagentThreads,
  turns,
}: {
  autoFollow?: boolean;
  /** See `transcriptTitle`: review rendering is opt-in per task. */
  isReviewTask?: boolean;
  items?: AgentTranscriptItem[];
  /**
   * Delegated agents recovered server-side from the runner's rollout files.
   * The log stream itself carries nothing about them, so without this a
   * subagent row can only say that a delegation happened.
   */
  subagentThreads?: CodexSubagentThread[];
  turns?: AgentTurn[];
}) {
  // Accepts either shape: `turns` from LogPanel, or a flat `items` list (the
  // SSR tests and any caller that already parsed a transcript). A flat list
  // becomes one implicit turn so there is a single render path below.
  const grouped = useMemo(() => turns ?? implicitTurns(items ?? []), [turns, items]);
  // The recovered threads describe the task's delegations as a WHOLE — the
  // stream cannot say which `wait` waited for which child, because every live
  // `wait` frame is empty. Attach them to the FIRST delegation row only;
  // rendering them under each one repeated the same work N times and implied
  // a per-wait relationship that the data does not support.
  const recoveryAnchor = useMemo(() => firstSubagentKey(grouped), [grouped]);
  const tail = grouped.at(-1)?.items.at(-1);
  const scroll = useAutoFollowScroll(autoFollow, tail ? `${tail.timestamp}-${tail.kind}` : "empty");
  const isEmpty = grouped.every((turn) => turn.items.length === 0);

  return (
    <div
      // `tw` scopes the Tailwind base resets to this subtree; the rest of the
      // app is still hand-written CSS.
      className="tw transcript-stream flex-1 min-h-0 overflow-auto px-4 py-2 font-sans text-[13px]"
      data-following={autoFollow ? String(scroll.following) : undefined}
      onScroll={scroll.onScroll}
      ref={scroll.ref}
    >
      {grouped.map((turn, index) => (
        <TurnGroup
          key={turn.id}
          defaultOpen={turnStaysOpen(turn, index, grouped.length)}
          isReviewTask={isReviewTask}
          // A single implicit turn is not a real turn boundary — render its
          // items bare rather than wrapping them in a meaningless header.
          headless={grouped.length === 1 && turn.index === 0 && turn.completedAt === undefined && !turn.threadId}
          recoveryAnchor={recoveryAnchor}
          subagentThreads={subagentThreads}
          turn={turn}
        />
      ))}
      {isEmpty ? (
        <div className="flex items-center gap-2 py-6 text-fg-faint">
          <PlayCircle size={18} />
          等待 Runner 输出。
        </div>
      ) : null}
    </div>
  );
}

/**
 * Identifies the one subagent row that should carry the recovered threads.
 *
 * It must be a row that will actually RENDER them: `SubagentBody` shows the
 * recovered list only when the stream reported no delegates of its own, so
 * anchoring on the first subagent row regardless dropped the whole recovery
 * whenever a task opened with a `spawn_agent` that carried state and only
 * later emitted the empty `wait` — the common shape. Falls back to the first
 * subagent row so a task whose rows all carry state still has an anchor if
 * that rule is ever relaxed, and returns undefined when nothing was delegated
 * so the list is never attached to an unrelated row.
 */
function firstSubagentKey(turns: AgentTurn[]): string | undefined {
  let fallback: string | undefined;
  for (const turn of turns) {
    for (const [index, item] of turn.items.entries()) {
      if (item.kind !== "subagent") {
        continue;
      }
      const key = `${turn.id}#${index}`;
      if (rendersRecoveredThreads(item)) {
        return key;
      }
      fallback ??= key;
    }
  }
  return fallback;
}

/**
 * Delegates the stream reported for a row: the ones it had news about, plus
 * the ones it only named. A thread appearing in both is ONE delegate.
 */
function statelessThreads(item: Extract<AgentTranscriptItem, { kind: "subagent" }>): string[] {
  return item.agentThreads.filter((threadId) => !item.agents.some((agent) => agent.threadId === threadId));
}

/**
 * Whether this row would show the recovered threads. Shared with the body so
 * the anchor cannot pick a row that then declines to render them.
 */
function rendersRecoveredThreads(item: Extract<AgentTranscriptItem, { kind: "subagent" }>): boolean {
  return item.agents.length + statelessThreads(item).length === 0;
}

/**
 * Whether a turn should be expanded: the newest one, and any still working.
 * Earlier completed turns collapse so a long run stays scannable.
 *
 * Exported so the policy can be asserted directly — the component applying it
 * needs a DOM to observe, and this repo's UI tests are server-rendered.
 */
export function turnStaysOpen(turn: AgentTurn, index: number, total: number): boolean {
  return turn.status === "running" || index === total - 1;
}

type EventLike = Extract<AgentTranscriptItem, { kind: "event" | "notice" }>;

type RenderEntry =
  | { kind: "item"; item: AgentTranscriptItem; index: number }
  | { kind: "group"; items: EventLike[]; index: number };

/**
 * Folds a run of same-label bookkeeping rows (`system`, `gitlab`, `stderr`
 * events; `notice`s) into one row, so the preamble of every task — six
 * `system` lines before the agent says a word — reads as one block instead
 * of six dotted rows. The run breaks on any other item and on a label change
 * (a `gitlab` line between two `system` lines starts a new group), which is
 * what keeps the timeline honest about interleaving. Turn boundaries
 * (`thread.*`/`turn.*`) are excluded: `parseAgentTurns` consumes them.
 *
 * Display-only: the parser's item list is what the reporter and turn grouping
 * read, and those want every row.
 */
export function groupAdjacentEvents(items: AgentTranscriptItem[]): RenderEntry[] {
  const entries: RenderEntry[] = [];
  items.forEach((item, index) => {
    const previous = entries[entries.length - 1];
    if (isGroupableEvent(item)) {
      if (previous?.kind === "group" && groupKey(previous.items[0]!) === groupKey(item)) {
        previous.items.push(item);
        return;
      }
      entries.push({ kind: "group", items: [item], index });
      return;
    }
    entries.push({ kind: "item", item, index });
  });
  // A lone event keeps its ordinary row; only real runs get the grouped shape.
  return entries.map((entry) =>
    entry.kind === "group" && entry.items.length === 1
      ? { kind: "item", item: entry.items[0]!, index: entry.index }
      : entry,
  );
}

function isGroupableEvent(item: AgentTranscriptItem): item is EventLike {
  if (item.kind === "notice") {
    return true;
  }
  return item.kind === "event" && item.stream !== "stdout";
}

function groupKey(item: EventLike): string {
  return `${item.kind}:${item.stream}:${item.label}`;
}

/** One row for a run of same-label events: label once, each line with its own time. */
function EventGroupView({ items }: { items: EventLike[] }) {
  const first = items[0]!;
  const tone = rowTone(first);
  return (
    <article className={cn("transcript-item border-b border-border-subtle/60 last:border-b-0", first.kind, transcriptTone(first))}>
      <TranscriptRow
        meta={<span className="tabular-nums">{items.length} 条</span>}
        time={formatTime(first.timestamp)}
        title={transcriptTitle(first)}
        tone={tone}
      >
        <ol className="space-y-1">
          {items.map((item, index) => (
            <li className="flex gap-2.5 text-[12px] leading-relaxed" key={`${item.timestamp}-${index}`}>
              <time className="shrink-0 pt-px font-mono text-[11px] text-fg-faint">{formatTime(item.timestamp)}</time>
              <span className={cn("min-w-0 break-words whitespace-pre-wrap", first.kind === "notice" ? "text-fg-faint" : "text-fg-muted")}>
                {eventLineText(item)}
              </span>
            </li>
          ))}
        </ol>
      </TranscriptRow>
    </article>
  );
}

function eventLineText(item: EventLike): string {
  if (item.kind === "notice") {
    return item.message;
  }
  const match = OPENCODE_LOG_PREFIX.exec(item.message);
  return stripAnsi(match ? item.message.slice(match[0].length) : item.message);
}

function implicitTurns(items: AgentTranscriptItem[]): AgentTurn[] {
  return [{ id: "implicit", index: 0, startedAt: items[0]?.timestamp ?? "", status: "running", items }];
}

export function TurnGroup({
  defaultOpen,
  headless = false,
  isReviewTask = false,
  recoveryAnchor,
  subagentThreads,
  turn,
}: {
  defaultOpen: boolean;
  headless?: boolean;
  isReviewTask?: boolean;
  /** Key of the single row that renders the recovered subagent threads. */
  recoveryAnchor?: string;
  subagentThreads?: CodexSubagentThread[];
  turn: AgentTurn;
}) {
  // Radix reads `defaultOpen` only on mount, and a turn's `id` is stable — so
  // once turn 2 appeared, turn 1 stayed expanded for the rest of the run and a
  // long task ended up showing its entire history. The open state is therefore
  // controlled, and re-synced when the POLICY changes (this turn stopped being
  // the newest, or finished running). Between those moments the user's own
  // clicks stand.
  const [open, setOpen] = useState(defaultOpen);
  const policy = useRef(defaultOpen);
  useEffect(() => {
    if (policy.current !== defaultOpen) {
      policy.current = defaultOpen;
      setOpen(defaultOpen);
    }
  }, [defaultOpen]);

  const lastIndex = turn.items.length - 1;
  const body = groupAdjacentEvents(turn.items).map((entry) => {
    if (entry.kind === "group") {
      return <EventGroupView items={entry.items} key={`${entry.items[0]!.timestamp}-group-${entry.index}`} />;
    }
    const { item, index } = entry;
    return (
      <TranscriptItemView
        isReviewTask={isReviewTask}
        item={item}
        key={`${item.timestamp}-${item.kind}-${index}`}
        // Only the LAST item of a running turn is still being written. Every
        // earlier item is final, and treating it as streaming would keep
        // repairing markdown that is already complete.
        streaming={turn.status === "running" && index === lastIndex}
        subagentThreads={`${turn.id}#${index}` === recoveryAnchor ? subagentThreads : undefined}
        turnRunning={turn.status === "running"}
      />
    );
  });

  if (headless) {
    return <div className="flex flex-col">{body}</div>;
  }

  const duration = turnDurationMs(turn);

  return (
    <Task className="mb-1" onOpenChange={setOpen} open={open}>
      <TaskTrigger title={`轮次 ${turn.index + 1}`}>
        {/* A quiet header rule rather than a filled box: the turn is a
            divider between phases of work, not a card competing with the
            steps inside it. The `group` and `data-state` live on the button
            TaskTrigger renders, so the chevron reads its rotation from there
            rather than from this div. */}
        <div className="flex w-full items-center gap-2 border-b border-border-subtle py-2 text-[12px] text-fg-muted transition-colors group-hover:text-fg">
          <ChevronDownIcon className="size-3.5 shrink-0 transition-transform group-data-[state=closed]:-rotate-90" />
          <span className="font-medium text-fg">轮次 {turn.index + 1}</span>
          <Dot />
          <span className="tabular-nums text-fg-faint">{turn.items.length} 步</span>
          {duration !== undefined ? (
            <>
              <Dot />
              <span className="tabular-nums text-fg-faint">{formatElapsed(duration)}</span>
            </>
          ) : null}
          {turn.usage ? (
            <>
              <Dot />
              <span className="tabular-nums text-fg-faint">{formatTokenCount(turn.usage.totalTokens)} tok</span>
            </>
          ) : null}
          <span className={cn("ml-auto text-[11.5px] font-medium", statusTextTone(turn.status))}>
            {statusLabel(turn.status)}
          </span>
        </div>
      </TaskTrigger>
      <TaskContent className="mt-0">{body}</TaskContent>
    </Task>
  );
}

/** The separator between metadata fragments on a header line. */
function Dot() {
  return <span aria-hidden="true" className="text-fg-faint/60">·</span>;
}

function turnDurationMs(turn: AgentTurn): number | undefined {
  if (!turn.completedAt) {
    return undefined;
  }
  const value = new Date(turn.completedAt).getTime() - new Date(turn.startedAt).getTime();
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Durations on a transcript row are read as "how long did this take", so past
 * a minute the raw seconds `formatDuration` returns (`161.0s`) stop being
 * legible. `formatDuration` is shared with panels that want the precise
 * seconds, so the minute form lives here rather than changing it underneath
 * them.
 */
export function formatElapsed(valueMs: number): string {
  if (valueMs < 60_000) {
    return formatDuration(valueMs);
  }
  const totalSeconds = Math.round(valueMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return `${minutes}m${String(seconds).padStart(2, "0")}s`;
  }
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function statusTextTone(status: AgentTurn["status"] | TranscriptCommandStatus): string {
  if (status === "failed") {
    return "text-danger-fg";
  }
  if (status === "running") {
    return "text-warn-fg";
  }
  if (status === "unknown") {
    return "text-fg-faint";
  }
  return "text-ok-fg";
}

/** A filled pill, used only where a row needs a summary verdict of its own. */
function StatusPill({
  children,
  status,
}: {
  children?: ReactNode;
  status: AgentTurn["status"] | TranscriptCommandStatus;
}) {
  const tone = status === "failed"
    ? "bg-danger-bg text-danger-fg"
    : status === "running"
    ? "bg-warn-bg text-warn-fg"
    : status === "unknown"
    ? "bg-neutral-bg text-neutral-fg"
    : "bg-ok-bg text-ok-fg";
  return (
    <span className={cn("rounded-full px-2.5 py-0.5 text-[11.5px] font-medium whitespace-nowrap", tone)}>
      {children ?? statusLabel(status)}
    </span>
  );
}

/**
 * Subagent states are free-form strings from the runner, so they are mapped
 * onto the transcript's four statuses for colour only — the badge still shows
 * the runner's own wording.
 */
function subagentTone(status: string): TranscriptCommandStatus {
  const normalized = status.toLowerCase();
  if (normalized.includes("fail") || normalized.includes("error")) {
    return "failed";
  }
  if (normalized.includes("run") || normalized.includes("progress") || normalized.includes("pending")) {
    return "running";
  }
  if (normalized.includes("complete") || normalized.includes("succeed") || normalized.includes("done")) {
    return "succeeded";
  }
  return "unknown";
}

function statusLabel(status: AgentTurn["status"] | TranscriptCommandStatus): string {
  if (status === "running") {
    return "进行中";
  }
  if (status === "failed") {
    return "有失败";
  }
  if (status === "unknown") {
    return "未知";
  }
  return "已完成";
}

/**
 * The shared skeleton every transcript row wears: a status dot on a connecting
 * rail, a Chinese label and timestamp on the left of the header line, and the
 * row's own summary metadata pushed to the right.
 *
 * Uniform chrome is what makes a long transcript scannable — the eye finds the
 * dot column and the timestamp column once and then only reads what differs.
 * `rail` tints the connector so a nested subagent timeline is visibly a
 * sub-sequence rather than a continuation of the parent one.
 */
export function TranscriptRow({
  children,
  meta,
  rail,
  time,
  title,
  titleTone,
  tone,
}: {
  children?: ReactNode;
  meta?: ReactNode;
  rail?: "accent" | "warn";
  time?: string;
  title: ReactNode;
  titleTone?: string;
  tone: TranscriptCommandStatus | "neutral";
}) {
  return (
    <div className="group/row relative flex gap-3 pt-3.5 pb-4">
      <div aria-hidden="true" className="relative flex w-2.5 shrink-0 justify-center">
        <span className={cn("z-10 mt-1 size-2.5 rounded-full", dotTone(tone))} />
        <span
          className={cn(
            "absolute top-4 bottom-[-1rem] left-1/2 w-px -translate-x-1/2 group-last/row:hidden",
            rail === "warn" ? "bg-warn-fg/40" : "bg-border-strong/70",
          )}
        />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2.5">
          {/* `min-w-0` so a long derived detail inside the title truncates
              instead of pushing the timestamp and status off the row. */}
          <span className={cn("min-w-0 text-[12.5px] font-semibold", titleTone ?? "text-fg")}>{title}</span>
          {time ? <time className="shrink-0 font-mono text-[12px] text-fg-faint">{time}</time> : null}
          {meta ? <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[12px] text-fg-faint">{meta}</span> : null}
        </div>
        {children ? <div className="mt-2 space-y-2">{children}</div> : null}
      </div>
    </div>
  );
}

function dotTone(tone: TranscriptCommandStatus | "neutral"): string {
  if (tone === "failed") {
    return "bg-danger-fg";
  }
  if (tone === "running") {
    return "bg-warn-fg";
  }
  if (tone === "succeeded") {
    return "bg-accent";
  }
  // Rows that report no outcome of their own (reasoning, plain messages) get a
  // hollow marker, so the filled dots read as "something ran".
  return "border border-border-strong bg-transparent";
}

/**
 * A labelled fold — `输出 · 4 行` — used for anything long enough that showing
 * it unconditionally would bury the next step.
 *
 * The line count lives in the trigger because it is the one fact that decides
 * whether the fold is worth opening, and it costs nothing to compute.
 */
export function Disclosure({
  children,
  defaultOpen = false,
  label,
  lines,
  note,
}: {
  children: ReactNode;
  defaultOpen?: boolean;
  label: string;
  lines?: number;
  note?: string;
}) {
  return (
    <Collapsible className="overflow-hidden rounded-md border border-border-subtle" defaultOpen={defaultOpen}>
      <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-[12px] text-fg-muted transition-colors hover:text-fg">
        <ChevronDownIcon className="size-3.5 shrink-0 transition-transform group-data-[state=closed]:-rotate-90" />
        <span>{label}</span>
        {note ? <span>（{note}）</span> : null}
        {lines !== undefined ? (
          <>
            <Dot />
            <span className="tabular-nums">{lines} 行</span>
          </>
        ) : null}
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-border-subtle">{children}</CollapsibleContent>
    </Collapsible>
  );
}

function countLines(value: string): number {
  const trimmed = value.replace(/\n+$/, "");
  return trimmed === "" ? 0 : trimmed.split("\n").length;
}

export function TranscriptItemView({
  isReviewTask = false,
  item,
  streaming = false,
  subagentThreads,
  turnRunning = false,
}: {
  /** See `transcriptTitle`: review rendering is opt-in per task. */
  isReviewTask?: boolean;
  item: AgentTranscriptItem;
  /** This item is the one still being written. */
  streaming?: boolean;
  subagentThreads?: CodexSubagentThread[];
  /** The enclosing turn has not finished. */
  turnRunning?: boolean;
}) {
  return (
    <article
      className={cn(
        // A hairline between rows rather than boxes around them: the sequence
        // is the structure, and cards would compete with the nested folds.
        "transcript-item border-b border-border-subtle/60 last:border-b-0",
        item.kind,
        transcriptTone(item),
      )}
    >
      <TranscriptRow
        meta={<TranscriptMeta item={item} />}
        time={formatTime(item.timestamp)}
        title={transcriptTitle(item, isReviewTask)}
        titleTone={item.kind === "command" && item.status === "failed" ? "text-danger-fg" : undefined}
        tone={rowTone(item)}
      >
        <TranscriptBody
          isReviewTask={isReviewTask}
          item={item}
          streaming={streaming}
          subagentThreads={subagentThreads}
          turnRunning={turnRunning}
        />
      </TranscriptRow>
    </article>
  );
}

function rowTone(item: AgentTranscriptItem): TranscriptCommandStatus | "neutral" {
  if ("status" in item) {
    return item.status;
  }
  if (item.kind === "event" && item.label === "error" && item.stream === "stderr") {
    return "failed";
  }
  return "neutral";
}

/**
 * The right-hand summary of a row: duration and outcome, never behind a click.
 * The exit code is the single most important fact about a command, so it is
 * plain text on the header line rather than a pill competing with the title.
 */
function TranscriptMeta({ item }: { item: AgentTranscriptItem }) {
  if (item.kind === "command") {
    const duration = typeof item.durationMs === "number" ? formatElapsed(item.durationMs) : undefined;
    return (
      <>
        {item.status === "running" ? (
          <>
            <span className="text-warn-fg">运行中</span>
            {duration ? <Dot /> : null}
          </>
        ) : null}
        {duration ? <span className="font-mono tabular-nums">{duration}</span> : null}
        {typeof item.exitCode === "number" ? (
          <>
            {duration || item.status === "running" ? <Dot /> : null}
            <span className={cn("font-mono tabular-nums", item.exitCode === 0 ? "text-fg-faint" : "text-danger-fg")}>
              exit {item.exitCode}
            </span>
          </>
        ) : null}
      </>
    );
  }

  if (item.kind === "tool") {
    return (
      <>
        {typeof item.durationMs === "number" ? (
          <span className="font-mono tabular-nums">{formatElapsed(item.durationMs)}</span>
        ) : null}
        <span className={statusTextTone(item.status)}>{statusLabel(item.status)}</span>
      </>
    );
  }

  if (item.kind === "subagent") {
    return <StatusPill status={item.status} />;
  }

  if (item.kind === "browser_action") {
    return (
      <>
        {typeof item.videoTimeMs === "number" ? (
          <span className="font-mono tabular-nums">{formatDuration(item.videoTimeMs)}</span>
        ) : null}
        <span className={statusTextTone(item.status)}>{statusLabel(item.status)}</span>
      </>
    );
  }

  return null;
}

/**
 * Fields only the review contract puts on a comment. `path`/`line`/`title`
 * are NOT here: a raw GitLab discussion note carries them too, and treating
 * such an `/ask` result as a review hid its id, author, link and the `total`
 * next to it. Without `changeSummary`, only these decide.
 */
/**
 * The review payload an assistant message carries, or undefined.
 *
 * Detection is by SHAPE, not by the task's trigger: `MR_ASSIGNED_REVIEW` and
 * `MR_UPDATED_REVIEW` review without a review COMMAND, so `isReviewTask` is
 * false for them and their verdict was rendered as a wall of raw JSON.
 *
 * But `/ask`, interactive sessions and fix tasks return ordinary API data that
 * happens to fit — `{"comments":[…],"total":1}` — and reshaping that into
 * findings HIDES the fields the review contract does not name. So the test is
 * positive rather than a key whitelist: a `changeSummary`, or comments that
 * look like review findings. The server accepts unknown top-level fields
 * (`schemaVersion`, `metrics`, …), so rejecting on them would have kept those
 * real payloads raw.
 */
function reviewMessageOf(message: string): ReviewMessage | undefined {
  const review = parseReviewMessage(message);
  if (!review) {
    return undefined;
  }
  return isReviewPayloadShape(review.payload) ? review : undefined;
}

export function reviewPayloadOf(message: string): ReviewPayload | undefined {
  return reviewMessageOf(message)?.payload;
}

export function TranscriptBody({
  isReviewTask = false,
  item,
  streaming = false,
  subagentThreads,
}: {
  /** See `transcriptTitle`: review rendering is opt-in per task. */
  isReviewTask?: boolean;
  item: AgentTranscriptItem;
  streaming?: boolean;
  subagentThreads?: CodexSubagentThread[];
  /**
   * The enclosing turn has not finished. Accepted so the row view can pass it
   * through unconditionally; nothing in the body branches on it since the
   * reasoning fold stopped hiding finished turns' thinking.
   */
  turnRunning?: boolean;
}) {
  if (item.kind === "terminal") return <TerminalLogOutput chunks={item.chunks} />;
  if (item.kind === "assistant" || item.kind === "user") {
    // An agent's final answer on a review task ends with the structured payload
    // the reporter posts to GitLab, sometimes after a prose preface. Rendering
    // that suffix as raw JSON buried the summary and every finding in braces
    // and escapes. The task's own trigger is not a reliable signal —
    // MR_ASSIGNED_REVIEW / MR_UPDATED_REVIEW leave `isReviewTask` false — so
    // the SHAPE decides, and the flag only picks the title wording.
    // A declared review task keeps the tolerant reading — its final answer IS
    // the payload, whatever else it carries.
    const review = item.kind !== "assistant"
      ? undefined
      : isReviewTask
      ? parseReviewMessage(item.message)
      : reviewMessageOf(item.message);
    if (review) {
      return <ReviewMessageBlock review={review} streaming={streaming} />;
    }
    if (item.kind === "assistant" && item.message.includes("截图已保存至任务产物")) {
      return (
        <RecordingText text={item.message} savedOnly>
          {text => <Markdown className="text-fg" isStreaming={streaming}>{text}</Markdown>}
        </RecordingText>
      );
    }
    return <Markdown className="text-fg" isStreaming={streaming}>{item.message}</Markdown>;
  }

  if (item.kind === "reasoning") {
    // A thinking block that arrived empty still gets a row — hiding it would
    // erase the fact that the model thought at all — but as one compact line,
    // counted when the parser coalesced a run of them.
    if (item.text === HIDDEN_REASONING) {
      return (
        <p className="text-[11.5px] text-fg-faint">
          推理（内容未返回）{reasoningCount(item) ? ` × ${reasoningCount(item)}` : ""}
        </p>
      );
    }
    // Short reasoning reads as prose in place; only a long chain earns a fold,
    // because the summary is usually the most useful line on the screen and
    // hiding it behind a click is what made the old transcript unreadable.
    if (countLines(item.text) <= 6) {
      return <Markdown className="text-fg-muted" isStreaming={streaming}>{item.text}</Markdown>;
    }
    // `isStreaming` drives the header's "Thinking" shimmer and the duration
    // timer, so it must track THIS item, not the turn: a turn that keeps
    // running after the reasoning ended left every finished block shimmering.
    // The fold itself always starts OPEN — reasoning is content, and a
    // transcript that hides it by default is what operators complained about;
    // folding stays available for anyone who wants the room back.
    return (
      <Reasoning className="w-full" defaultOpen isStreaming={streaming}>
        <ReasoningTrigger />
        <ReasoningContent isStreaming={streaming}>{item.text}</ReasoningContent>
      </Reasoning>
    );
  }

  if (item.kind === "notice") {
    // System chatter (background task lifecycle, and similar) — one muted line,
    // never a fold and never a dot: it reports nothing that ran.
    return <p className="text-[11.5px] text-fg-faint">{item.label} · {item.message}</p>;
  }

  if (item.kind === "command") {
    return <CommandBlock item={item} />;
  }

  if (item.kind === "tool") {
    const command = toolCommand(item);
    return (
      <>
        {/* A shell tool's argument IS a command line: same dark block the
            command rows use, so it is read (and copied) the same way, instead
            of being crushed into a truncated `command` cell. */}
        {command ? <ShellLine command={command} /> : null}
        {item.input ? <ToolArgs input={item.input} /> : null}
        {item.changes && item.changes.length > 0 ? (
          <FileChangeList changes={item.changes} />
        ) : item.output ? (
          <Disclosure label="输出" lines={countLines(item.output)}>
            <CodeBlock className="rounded-none" code={stripAnsi(item.output)} language="text">
              <CodeBlockCopyButton />
            </CodeBlock>
          </Disclosure>
        ) : null}
      </>
    );
  }

  if (item.kind === "subagent") {
    return <SubagentBody item={item} recovered={subagentThreads} />;
  }

  if (item.kind === "browser_action") {
    return (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11.5px]">{item.operationId}</code>
          {item.action ? <span className="text-[11px] text-fg-muted">{item.action}</span> : null}
        </div>
        {item.url ? <p className="break-all text-fg-muted">{item.url}</p> : null}
        {item.screenshotPath ? <RecordingReference paths={[item.screenshotPath]} /> : null}
      </div>
    );
  }

  if (item.kind === "event") {
    // `opencode --print-logs` stamps every stderr line with its own header.
    // The run id and timestamp are already on the row, so only the level says
    // anything new — it becomes a chip and the rest of the header goes.
    const match = OPENCODE_LOG_PREFIX.exec(item.message);
    const message = stripAnsi(match ? item.message.slice(match[0].length) : item.message);
    return (
      <p className="whitespace-pre-wrap break-words leading-relaxed text-fg-muted">
        {match ? (
          <span className="mr-1.5 rounded bg-surface-2 px-1 py-px font-mono text-[10.5px] tracking-wide text-fg-faint uppercase">
            {match[1]}
          </span>
        ) : null}
        {message}
      </p>
    );
  }

  return <p className="whitespace-pre-wrap break-words font-mono text-[12px] text-fg-muted">{stripAnsi(item.message)}</p>;
}

/** The count the parser attaches when it coalesced a run of empty thinking blocks. */
function reasoningCount(item: Extract<AgentTranscriptItem, { kind: "reasoning" }>): number | undefined {
  return item.count !== undefined && item.count >= 2 ? item.count : undefined;
}

/** The shell command a bash-shaped tool call was given, when it carried one. */
function toolCommand(item: Extract<AgentTranscriptItem, { kind: "tool" }>): string | undefined {
  return item.command?.trim() ? item.command : undefined;
}

/**
 * A subagent delegation: what it was asked to do, then its own timeline.
 *
 * The nested rows reuse the parent row chrome on a tinted rail, so a
 * delegation reads as a sub-sequence of the run rather than as a foreign
 * widget — and every field the runner reported (prompt, per-agent state and
 * message, bare thread ids) has somewhere to land.
 */
function SubagentBody({
  item,
  recovered = [],
}: {
  item: Extract<AgentTranscriptItem, { kind: "subagent" }>;
  /** Child threads read from the runner's rollout files, when available. */
  recovered?: CodexSubagentThread[];
}) {
  // Only the stateless remainder is rendered as a bare id. Shared with
  // `rendersRecoveredThreads` so the anchor and the body agree on what counts
  // as "the stream said nothing about this delegation".
  const stateless = statelessThreads(item);
  const rounds = item.agents.length + stateless.length;
  const running = item.status === "running";

  // In practice the stream reports NOTHING about a delegation (every live
  // `wait` frame has empty receivers, states and prompt), so the recovered
  // threads are usually the only content this row will ever have.
  if (rounds === 0 && recovered.length > 0) {
    return <RecoveredSubagents threads={recovered} />;
  }

  return (
    <>
      {item.prompt ? <Markdown className="text-fg">{item.prompt}</Markdown> : null}
      {!item.prompt && item.agents.length === 0 && stateless.length === 0 && item.senderThreadId ? (
        // A bare `wait` with no delegates carries only its caller. Showing
        // that is the difference between an informative row and a title with
        // nothing under it.
        <p className="font-mono text-[11.5px] text-fg-faint">来自 {item.senderThreadId}</p>
      ) : null}
      {rounds > 0 ? (
        <Disclosure
          defaultOpen={!running}
          label="子代理会话"
          lines={undefined}
          note={running ? `${rounds} 回合 · 进行中` : undefined}
        >
          <div className="px-3 py-1">
            {item.agents.map((agent) => (
              <TranscriptRow
                key={agent.threadId}
                meta={<StatusPill status={subagentTone(agent.status)}>{agent.status.replaceAll("_", " ")}</StatusPill>}
                rail="warn"
                title={
                  <span className="flex items-center gap-2">
                    <span>{agent.nickname ?? agent.threadId}</span>
                    {agent.role ? (
                      <span className="text-[11px] font-normal tracking-wide text-fg-faint uppercase">{agent.role}</span>
                    ) : null}
                  </span>
                }
                tone={subagentTone(agent.status)}
              >
                {agent.message ? (
                  <Markdown className="text-fg-muted">{agent.message}</Markdown>
                ) : null}
              </TranscriptRow>
            ))}
            {stateless.map((threadId) => (
              // Threads with no reported state still matter: they are the only
              // record that work was handed off.
              <TranscriptRow key={threadId} rail="warn" title={<span className="font-mono">{threadId}</span>} tone="neutral" />
            ))}
          </div>
        </Disclosure>
      ) : null}
      {rounds === 0 && running ? <p className="text-[12px] text-fg-faint">子代理会话 · 进行中</p> : null}
    </>
  );
}

/**
 * Delegated agents recovered from the runner's rollout files.
 *
 * Each child gets its own fold, headed by the name and role Codex gave it,
 * because a delegation is a whole side-conversation and inlining three of them
 * would bury the parent's own timeline. Inside, the child's messages render
 * with the same row chrome on the tinted rail, so a delegation reads as a
 * sub-sequence of the run.
 */
function RecoveredSubagents({ threads }: { threads: CodexSubagentThread[] }) {
  return (
    <div className="space-y-2">
      {threads.map((thread) => (
        <Disclosure
          // Collapsed by default: the parent row already names how many agents
          // ran, and a child's full reasoning trail is long.
          key={thread.threadId}
          label={thread.nickname ?? thread.threadId}
          lines={undefined}
          note={subagentRole(thread) ?? undefined}
        >
          <div className="px-3 py-1">
            {thread.messages.map((message, index) => (
              <TranscriptRow
                key={`${message.kind}-${index}`}
                rail="warn"
                time={message.timestamp ? formatTime(message.timestamp) : undefined}
                title={subagentMessageLabel(message.kind)}
                tone={message.kind === "file_change" ? "succeeded" : "neutral"}
              >
                {message.kind === "command" ? (
                  <CodeBlock code={message.text} language="bash" />
                ) : (
                  <Markdown className="text-fg-muted">{message.text}</Markdown>
                )}
              </TranscriptRow>
            ))}
          </div>
        </Disclosure>
      ))}
    </div>
  );
}

/** The agent definition path is the closest thing Codex gives to a job title. */
function subagentRole(thread: CodexSubagentThread): string | undefined {
  return thread.role ?? thread.agentPath?.split("/").filter(Boolean).pop()?.replaceAll("_", " ");
}

function subagentMessageLabel(kind: CodexSubagentThread["messages"][number]["kind"]): string {
  if (kind === "reasoning") {
    return "推理摘要";
  }
  if (kind === "command") {
    return "执行命令";
  }
  if (kind === "file_change") {
    return "修改文件";
  }
  return "输出";
}

/**
 * A command as a terminal line plus a folded output pane.
 *
 * The invocation gets its own dark block — it is the thing an operator copies
 * and re-runs — while the output folds away behind its line count, because on
 * a long run most commands succeed and their stdout is never read.
 */
export function CommandBlock({ item }: { item: Extract<AgentTranscriptItem, { kind: "command" }> }) {
  const lines = countLines(item.output);
  return (
    <>
      <ShellLine command={item.command} />
      {item.output ? (
        <Disclosure
          // A failed command's output is the reason it failed — never make
          // that a click. Everything else stays folded.
          defaultOpen={item.status === "failed"}
          label="输出"
          lines={lines}
          note={item.status === "running" ? "滚动中" : undefined}
        >
          <div className="max-h-72 overflow-auto">
            <CodeBlock className="rounded-none" code={stripAnsi(item.output)} language="text">
              <CodeBlockCopyButton />
            </CodeBlock>
          </div>
        </Disclosure>
      ) : null}
    </>
  );
}

/**
 * A shell invocation as a terminal line: the prompt marker and the highlighted
 * command in one dark block. Shared by command rows and by shell-shaped tool
 * calls, which carry the same thing under a different frame shape.
 */
export function ShellLine({ command }: { command: string }) {
  return (
    <div className="flex items-start gap-2 overflow-x-auto rounded-md bg-code-bg px-3 py-2.5">
      <span aria-hidden="true" className="shrink-0 font-mono text-[12.5px] text-accent">$</span>
      <ShellCommand command={command} />
    </div>
  );
}

/**
 * The structured review an agent posts to GitLab, rendered as the summary and
 * findings it actually is. Both halves go through Markdown because the review
 * contract asks for prose in `changeSummary` and `body`, and that prose
 * routinely contains inline code and file paths.
 */
function ReviewPayloadBlock({ payload, streaming = false }: { payload: ReviewPayload; streaming?: boolean }) {
  return (
    <div className="space-y-3">
      {payload.changeSummary ? (
        <div className="space-y-1.5">
          <div className="text-[11.5px] tracking-wide text-fg-faint uppercase">变更摘要</div>
          <RecordingText text={payload.changeSummary}>
            {text => <Markdown className="text-fg" isStreaming={streaming}>{text}</Markdown>}
          </RecordingText>
        </div>
      ) : null}
      {payload.comments.length > 0 ? (
        <div className="space-y-2">
          <div className="text-[11.5px] tracking-wide text-fg-faint uppercase">
            评审意见 · {payload.comments.length} 条
          </div>
          {payload.comments.map((comment, index) => (
            <ReviewComment comment={comment} key={index} />
          ))}
        </div>
      ) : (
        <div className="text-[12px] text-fg-muted">未提出评审意见。</div>
      )}
    </div>
  );
}

function ReviewMessageBlock({ review, streaming = false }: { review: ReviewMessage; streaming?: boolean }) {
  return (
    <div className="space-y-3">
      {review.prose ? (
        <RecordingText text={review.prose}>
          {text => <Markdown className="text-fg" isStreaming={streaming}>{text}</Markdown>}
        </RecordingText>
      ) : null}
      <ReviewPayloadBlock payload={review.payload} streaming={streaming} />
    </div>
  );
}

/** Severity drives the accent; an unknown or absent value stays neutral. */
function severityTone(severity?: string): { bar: string; chip: string } {
  if (severity === "high" || severity === "critical") {
    return { bar: "bg-danger-fg", chip: "text-danger-fg" };
  }
  if (severity === "medium") {
    return { bar: "bg-warn-fg", chip: "text-warn-fg" };
  }
  return { bar: "bg-border-strong", chip: "text-fg-faint" };
}

export function ReviewComment({ comment }: { comment: ReviewPayloadComment }) {
  const tone = severityTone(comment.severity);
  // The location is what an operator scans for first, so it leads the meta row.
  const location = comment.path
    ? comment.line === undefined ? comment.path : `${comment.path}:${comment.line}`
    : undefined;
  return (
    <div className="flex gap-2.5">
      <span aria-hidden="true" className={cn("w-0.5 shrink-0 rounded-full", tone.bar)} />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          {comment.title ? (
            <span className="text-[12.5px] font-semibold text-fg">{comment.title}</span>
          ) : null}
          {comment.severity ? (
            <span className={cn("text-[11px] tracking-wide uppercase", tone.chip)}>{comment.severity}</span>
          ) : null}
          {comment.category ? (
            <span className="text-[11px] text-fg-faint">{comment.category}</span>
          ) : null}
        </div>
        {location ? (
          <div className="font-mono text-[11.5px] break-all text-fg-muted">{location}</div>
        ) : null}
        <Markdown className="text-[12.5px] text-fg-muted">{comment.body}</Markdown>
      </div>
    </div>
  );
}

/**
 * The invocation itself, shell-highlighted. It sits inside the prompt row
 * rather than in its own CodeBlock so the `$` and the command stay on one
 * line, so the padding and surface `CodeBlock` normally supplies — already
 * provided by that row — are stripped here.
 */function ShellCommand({ command }: { command: string }) {
  return (
    <CodeBlock
      className="min-w-0 flex-1 rounded-none bg-transparent [&_pre]:px-0 [&_pre]:py-0 [&_pre]:text-[12.5px] [&_pre]:whitespace-pre"
      code={command}
      language="bash"
    />
  );
}

/**
 * Tool arguments as a key/value grid — far more readable than a wall of
 * pretty-printed JSON. Falls back to a CodeBlock when the input is not a flat
 * object.
 */
export function ToolArgs({ input }: { input: string }) {
  const entries = useMemo(() => parseToolArgs(input), [input]);
  if (!entries) {
    return <CodeBlock code={input} language="json" />;
  }
  return (
    <dl className="grid gap-1">
      {entries.map(([key, value]) => (
        <div className="grid grid-cols-[minmax(0,140px)_minmax(0,1fr)] gap-2" key={key}>
          <dt className="truncate text-[11.5px] text-fg-faint">{key}</dt>
          <dd className="truncate text-[12px] text-fg" title={value}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function parseToolArgs(input: string): Array<[string, string]> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input) as unknown;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  return entries.length > 0
    ? entries.map(([key, value]) => [key, trimLine(typeof value === "string" ? value : JSON.stringify(value) ?? "")])
    : undefined;
}

export function FileChangeList({ changes }: { changes: TranscriptFileChange[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {changes.map((change) => (
        <TaskItemFile className={cn("file-change", fileChangeTone(change.kind))} key={`${change.kind}-${change.path}`}>
          <FileChangeIcon kind={change.kind} />
          {/* Shortened for scanning, but the full path stays reachable on
              hover — an agent's paths are absolute and container-prefixed. */}
          <span className="truncate" title={change.path}>{change.path.split("/").slice(-2).join("/")}</span>
        </TaskItemFile>
      ))}
    </div>
  );
}

function fileChangeTone(kind: string): string {
  const normalized = kind.toLowerCase();
  if (normalized.includes("add") || normalized.includes("create")) {
    return "added text-ok-fg";
  }
  if (normalized.includes("delete") || normalized.includes("remove")) {
    return "deleted text-danger-fg";
  }
  return "modified text-warn-fg";
}

function FileChangeIcon({ kind }: { kind: string }) {
  const tone = fileChangeTone(kind);
  if (tone.startsWith("added")) {
    return <FilePlus2 aria-hidden="true" size={12} />;
  }
  if (tone.startsWith("deleted")) {
    return <FileMinus2 aria-hidden="true" size={12} />;
  }
  return <FilePenLine aria-hidden="true" size={12} />;
}

/**
 * Row titles name the ACT, in the operator's language, and carry the outcome
 * when it changes what the row means (`执行命令 · 失败`). The subject — which
 * command, which tool — is in the body directly underneath, so the title
 * column stays a fixed, scannable vocabulary.
 */
/**
 * `isReviewTask` gates the review rendering deliberately.
 *
 * Any assistant message shaped like `{"comments":[...]}` parsed as a review —
 * and `/ask`, interactive sessions and fix tasks all return ordinary API data
 * that happens to fit. Those were relabelled "评审结论", had their unrecognised
 * fields hidden, and were reshaped into findings. Only a review task's output
 * is a review payload, so only a review task renders one.
 */
export function transcriptTitle(item: AgentTranscriptItem, isReviewTask = false): ReactNode {
  if (item.kind === "terminal") return "终端输出";
  if (item.kind === "assistant") {
    // A review payload is a different kind of output from ordinary prose, and
    // the title is where that is cheapest to say. The shape decides that it IS
    // one (review triggers other than an explicit review command leave
    // `isReviewTask` false); the flag only picks the wording.
    return (
      <span className="tracking-wide uppercase">
        {(isReviewTask ? parseReviewMessage(item.message)?.payload : reviewPayloadOf(item.message))
          ? (isReviewTask ? "评审结论" : "评审输出")
          : "Agent 输出"}
      </span>
    );
  }
  if (item.kind === "user") {
    return "用户输入";
  }
  if (item.kind === "reasoning") {
    return "推理摘要";
  }
  if (item.kind === "command") {
    // The command line is right below, so the title answers the question the
    // command line does NOT: what was this step for. Codex gives no semantic
    // field, so the intent is derived from the command itself; when it can't
    // be read, the generic label stands rather than a guess.
    const intent = describeCommand(item.command);
    const label = intent?.label ?? "执行命令";
    return (
      <span className="flex min-w-0 items-center gap-2">
        <span>{item.status === "failed" ? `${label} · 失败` : label}</span>
        {intent?.detail ? (
          <span className="truncate font-mono text-[11.5px] font-normal text-fg-muted" title={intent.detail}>
            {intent.detail}
          </span>
        ) : null}
      </span>
    );
  }
  if (item.kind === "tool") {
    return (
      <span className="flex items-center gap-2">
        <span>工具调用</span>
        {/* `title` is the provider-qualified name (`gitlab/get_merge_request`);
            the bare tool name is ambiguous once two providers expose it. */}
        <span className="font-mono text-[11.5px] font-normal text-fg-muted">{item.title}</span>
      </span>
    );
  }
  if (item.kind === "subagent") {
    return (
      <span className="flex items-center gap-2">
        <span>子代理</span>
        <span className="text-[11.5px] font-normal tracking-wide text-fg-muted uppercase">
          {subagentActionLabel(item.action)}
        </span>
      </span>
    );
  }
  if (item.kind === "browser_action") {
    return "浏览器操作";
  }
  if (item.kind === "event") {
    return item.label;
  }
  if (item.kind === "notice") {
    return <span className="font-normal text-fg-muted">{item.label}</span>;
  }
  // A merged probe banner is just output; `plain text` named the parser's
  // fallback rather than the thing on screen.
  if (item.reason === "plain_text") {
    return "输出";
  }
  return item.reason.replaceAll("_", " ");
}

export function transcriptLabel(item: AgentTranscriptItem): string {
  if (item.kind === "command" || item.kind === "tool" || item.kind === "subagent" || item.kind === "browser_action") {
    return item.status;
  }
  if (item.kind === "event" || item.kind === "raw" || item.kind === "notice" || item.kind === "terminal") {
    return item.stream;
  }
  return item.kind;
}

export function transcriptTone(item: AgentTranscriptItem): string {
  if (item.kind === "command" || item.kind === "tool" || item.kind === "subagent" || item.kind === "browser_action") {
    return item.status;
  }
  if (item.kind === "event" || item.kind === "raw" || item.kind === "notice" || item.kind === "terminal") {
    return item.stream;
  }
  return "";
}

export function subagentActionLabel(action: string): string {
  const normalized = action.replaceAll("_", " ");
  if (normalized === "spawn agent") {
    return "Spawned subagent";
  }
  if (normalized === "send input") {
    return "Sent subagent input";
  }
  if (normalized === "wait") {
    return "Waited for subagent";
  }
  if (normalized === "close agent") {
    return "Closed subagent";
  }
  return normalized;
}
