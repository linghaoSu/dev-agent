import { access, open, readdir } from "node:fs/promises";
import path from "node:path";

import { parseAgentThreadId, type AgentLog, type AgentSubagentMessage, type AgentSubagentThread, type Task } from "@ci-agent/shared";

/**
 * Recovers subagent activity from Codex's on-disk rollout files.
 *
 * `codex exec --json` projects ONLY the root thread. When the agent delegates,
 * the stdout stream shows a `collab_tool_call` whose fields are all empty
 * (`receiver_thread_ids: []`, `agents_states: {}`, `prompt: null`, and the
 * tool is always `wait` — verified across 140 live calls in 22 tasks), and the
 * child thread's own events never appear at all. So the transcript could only
 * ever say "waited for a subagent", with nothing about what it did.
 *
 * The information does exist, just not on that stream. Codex writes every
 * thread — including each spawned child — to its own rollout file under
 * `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<thread_id>.jsonl`, and a
 * child's `session_meta` names its `parent_thread_id`, `agent_nickname` and
 * `agent_path`. That is the entire link, so no SQLite state DB is needed.
 *
 * The rollout schema is NOT the exec `--json` schema: rollout lines are
 * `{type: "event_msg"|"response_item"|"session_meta", payload}` whereas exec
 * emits `{type: "item.completed", item}`. This module therefore does its own
 * narrow mapping rather than reusing the transcript parser.
 */

export type CodexSubagentThread = AgentSubagentThread;
export type CodexSubagentMessage = AgentSubagentMessage;

/** Project the Codex descendants of an already authorized task. */
export function createCodexTaskSubagentReader(resolveHistoryDir: (task: Task) => Promise<string | undefined>) {
  return async (task: Task, logs: AgentLog[],
    debug: (fields: { taskId: string; codexHistoryDir: string }, message: string) => void): Promise<AgentSubagentThread[]> => {
    if (task.agent !== "codex") return [];
    const codexHistoryDir = await resolveHistoryDir(task);
    if (!codexHistoryDir) return [];
    const threads = await readCodexSubagentThreads({
      codexHome: codexHistoryDir,
      parentThreadId: parseAgentThreadId(logs) ?? "",
      startedAt: task.startedAt ?? task.createdAt,
      completedAt: task.completedAt,
    }).catch(() => []);
    // The disk reader returns no threads for a removed credential directory
    // or a storage directory that differs from the saved credential ID.
    if (threads.length === 0) {
      const missing = await access(path.join(codexHistoryDir, "sessions")).then(() => false, () => true);
      if (missing) {
        debug({ taskId: task.id, codexHistoryDir }, "codex subagent history dir missing (rebuilt from credentialId)");
      }
    }
    return threads;
  };
}

export interface ReadCodexSubagentThreadsInput {
  codexHome?: string;
  /** Root thread id, i.e. the session id the task ran under. */
  parentThreadId: string;
  /**
   * Task start. Required to scope the scan: the sessions tree is shared and
   * append-only (1858 files / 2.0 GB on one developer machine), and a resumed
   * Codex session reuses its root thread id across tasks — without a window,
   * an old task's page would show children spawned by a LATER run of the same
   * session, including replies produced in an interactive session its viewer
   * may not be entitled to see.
   */
  startedAt?: string;
  /** Task end; omit for a still-running task. */
  completedAt?: string;
  /** Cap on messages kept per child, newest dropped first. */
  messageLimit?: number;
  /** How many delegation levels to follow below the task's own thread. */
  maxDepth?: number;
}

const DEFAULT_MESSAGE_LIMIT = 60;

/** Delegation levels followed by default; deep enough for real trees, bounded against cycles. */
const DEFAULT_MAX_DEPTH = 4;

/** Slack around the task window, covering clock skew between host and container. */
const WINDOW_SLACK_MS = 5 * 60 * 1000;

/**
 * Chunk size used when scanning for the end of a rollout's first line. The
 * `session_meta` line embeds the agent's full base instructions and runs well
 * past 16 KB in practice, so a fixed-size probe truncated it mid-JSON; this
 * grows until the newline is found instead, capped by `MAX_META_BYTES`.
 */
const META_CHUNK_BYTES = 64 * 1024;

/** Ceiling on the first-line scan, so a rollout with no newline can't be slurped whole. */
const MAX_META_BYTES = 1024 * 1024;

/** Ceiling on a single child rollout read, so one huge thread can't blow up the response. */
const MAX_ROLLOUT_BYTES = 8 * 1024 * 1024;

/**
 * Scans the sessions tree for rollouts whose `session_meta` names
 * `parentThreadId` as their parent, and summarises each one.
 *
 * Returns an empty list rather than throwing when `CODEX_HOME` is absent or
 * unreadable: subagent detail is an enrichment, and a task's transcript must
 * still render without it.
 */
export async function readCodexSubagentThreads(
  input: ReadCodexSubagentThreadsInput,
): Promise<CodexSubagentThread[]> {
  const codexHome = input.codexHome?.trim();
  if (!codexHome || !input.parentThreadId.trim()) {
    return [];
  }

  const window = taskWindow(input);
  // Rollouts live under `sessions/YYYY/MM/DD`, so the window prunes whole
  // directories before any file is opened — the difference between reading
  // three files and stat-ing several thousand.
  const files = await listRolloutFiles(path.join(codexHome, "sessions"), window).catch(() => []);

  // Read every in-window rollout's identity once, then resolve descendants
  // from that. A delegate can itself delegate, and matching only the ROOT
  // thread id dropped every grandchild — a task whose child mainly re-delegates
  // would render almost empty.
  const candidates: Array<{ filePath: string; meta: RolloutMeta }> = [];
  for (const filePath of files) {
    // The parent id is in the FIRST line, so a non-matching rollout costs a
    // bounded read of that line rather than the whole file.
    const head = await readFirstLine(filePath).catch(() => undefined);
    const meta = head ? parseMeta(head) : undefined;
    // A resumed session keeps its root thread id, so the id alone cannot tell
    // this task's children from another task's. The timestamp can.
    if (meta?.parentThreadId && withinWindow(meta.timestamp, window)) {
      candidates.push({ filePath, meta });
    }
  }

  const descendants = descendantsOf(input.parentThreadId, candidates, input.maxDepth ?? DEFAULT_MAX_DEPTH);
  const threads: CodexSubagentThread[] = [];
  for (const { filePath, meta, depth } of descendants) {
    const thread = await summariseRollout(filePath, meta, input.messageLimit ?? DEFAULT_MESSAGE_LIMIT)
      .catch(() => undefined);
    if (thread) {
      threads.push({ ...thread, depth });
    }
  }

  return threads.sort((left, right) => (left.startedAt ?? "").localeCompare(right.startedAt ?? ""));
}

/**
 * Walks the spawn tree breadth-first from the root thread.
 *
 * Depth-bounded and visited-guarded: rollout metadata is third-party data, and
 * a cycle (or a pathologically deep chain) must not turn a page render into an
 * unbounded walk.
 */
function descendantsOf(
  rootThreadId: string,
  candidates: Array<{ filePath: string; meta: RolloutMeta }>,
  maxDepth: number,
): Array<{ filePath: string; meta: RolloutMeta; depth: number }> {
  const byParent = new Map<string, Array<{ filePath: string; meta: RolloutMeta }>>();
  for (const candidate of candidates) {
    const parent = candidate.meta.parentThreadId!;
    byParent.set(parent, [...(byParent.get(parent) ?? []), candidate]);
  }

  const out: Array<{ filePath: string; meta: RolloutMeta; depth: number }> = [];
  const visited = new Set<string>([rootThreadId]);
  let frontier = [rootThreadId];

  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const parent of frontier) {
      for (const child of byParent.get(parent) ?? []) {
        if (visited.has(child.meta.threadId)) {
          continue;
        }
        visited.add(child.meta.threadId);
        out.push({ ...child, depth });
        next.push(child.meta.threadId);
      }
    }
    frontier = next;
  }
  return out;
}

interface TaskWindow {
  fromMs?: number;
  toMs?: number;
}

function taskWindow(input: ReadCodexSubagentThreadsInput): TaskWindow {
  const from = input.startedAt ? Date.parse(input.startedAt) : Number.NaN;
  const to = input.completedAt ? Date.parse(input.completedAt) : Number.NaN;
  return {
    ...(Number.isFinite(from) ? { fromMs: from - WINDOW_SLACK_MS } : {}),
    // A running task has no end yet, so it stays open-ended.
    ...(Number.isFinite(to) ? { toMs: to + WINDOW_SLACK_MS } : {}),
  };
}

function withinWindow(timestamp: string | undefined, window: TaskWindow): boolean {
  if (window.fromMs === undefined && window.toMs === undefined) {
    return true;
  }
  const value = timestamp ? Date.parse(timestamp) : Number.NaN;
  if (!Number.isFinite(value)) {
    // An undated rollout cannot be attributed to a task; excluding it is the
    // safe direction, since the risk being guarded is showing another task's
    // (possibly more privileged) content.
    return false;
  }
  return (window.fromMs === undefined || value >= window.fromMs)
    && (window.toMs === undefined || value <= window.toMs);
}

interface RolloutMeta {
  threadId: string;
  parentThreadId?: string;
  nickname?: string;
  agentPath?: string;
  role?: string;
  timestamp?: string;
}

function parseMeta(line: string): RolloutMeta | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.type !== "session_meta") {
    return undefined;
  }
  const payload = recordValue(parsed.payload);
  if (!payload) {
    return undefined;
  }
  const threadId = stringValue(payload.id);
  if (!threadId) {
    return undefined;
  }

  // `parent_thread_id` sits both at the top level and inside the
  // `source.subagent.thread_spawn` descriptor; either identifies the parent,
  // but only the descriptor carries the nickname and agent path.
  const spawn = recordValue(recordValue(recordValue(payload.source)?.subagent)?.thread_spawn);
  return {
    threadId,
    parentThreadId: stringValue(payload.parent_thread_id) ?? stringValue(spawn?.parent_thread_id),
    nickname: stringValue(payload.agent_nickname) ?? stringValue(spawn?.agent_nickname),
    agentPath: stringValue(payload.agent_path) ?? stringValue(spawn?.agent_path),
    role: stringValue(payload.agent_role) ?? stringValue(spawn?.agent_role),
    timestamp: stringValue(parsed.timestamp) ?? stringValue(payload.timestamp),
  };
}

/**
 * Reduces one child rollout to the prose worth showing.
 *
 * A 720-line rollout is mostly `token_count` bookkeeping and duplicated
 * `response_item` mirrors of events already seen; only a handful of event
 * types say what the agent DID, so this keeps those and drops the rest.
 */
async function summariseRollout(
  filePath: string,
  meta: RolloutMeta,
  messageLimit: number,
): Promise<CodexSubagentThread> {
  // Bounded: a matched child is read in full up to a ceiling, so one runaway
  // thread cannot pull an unbounded amount into the API response.
  const content = await readHead(filePath, MAX_ROLLOUT_BYTES);
  const messages: CodexSubagentMessage[] = [];
  let completedAt: string | undefined;

  for (const line of content.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.type !== "event_msg") {
      continue;
    }
    const payload = recordValue(parsed.payload);
    const type = stringValue(payload?.type);
    if (!payload || !type) {
      continue;
    }
    const timestamp = stringValue(parsed.timestamp);

    if (type === "task_complete") {
      completedAt = timestamp ?? completedAt;
      continue;
    }

    const message = type === "item_completed"
      ? completedItemMessage(recordValue(payload.item))
      : rolloutMessage(type, payload);
    if (!message) {
      continue;
    }
    messages.push({ ...message, ...(timestamp ? { timestamp } : {}) });
  }

  return {
    threadId: meta.threadId,
    parentThreadId: meta.parentThreadId ?? "",
    ...(meta.nickname ? { nickname: meta.nickname } : {}),
    ...(meta.agentPath ? { agentPath: meta.agentPath } : {}),
    ...(meta.role ? { role: meta.role } : {}),
    ...(meta.timestamp ? { startedAt: meta.timestamp } : {}),
    ...(completedAt ? { completedAt } : {}),
    // Keep the OLDEST when over the cap: a delegated agent's opening messages
    // state what it was asked to do, which is the part an operator needs.
    messages: messages.slice(0, messageLimit),
  };
}

function rolloutMessage(
  type: string,
  payload: Record<string, unknown>,
): CodexSubagentMessage | undefined {
  if (type === "agent_message") {
    const text = stringValue(payload.message) ?? stringValue(payload.text);
    return text ? { kind: "message", text } : undefined;
  }
  if (type === "agent_reasoning") {
    const text = stringValue(payload.text) ?? stringValue(payload.summary);
    return text ? { kind: "reasoning", text } : undefined;
  }
  if (type === "exec_command_begin") {
    const command = stringValue(payload.command) ?? commandFromArray(payload.command);
    return command ? { kind: "command", text: command } : undefined;
  }
  if (type === "patch_apply_end") {
    const stdout = stringValue(payload.stdout);
    return stdout ? { kind: "file_change", text: stdout } : undefined;
  }
  return undefined;
}

/**
 * Maps an `item_completed` item to a message.
 *
 * Codex has two rollout dialects. The older one narrates a turn through
 * discrete events (`agent_message`, `agent_reasoning`, `exec_command_begin`,
 * `patch_apply_end`), which `rolloutMessage` handles. Newer threads —
 * `history_mode: "paginated"` — emit ONE `item_completed` event per item
 * instead, carrying a PascalCase `item.type` and a different field layout.
 *
 * Reading only the first dialect meant those threads produced no messages at
 * all: the console still listed the delegated agents, with their nicknames and
 * timings, and then showed nothing under each one.
 */
function completedItemMessage(item: Record<string, unknown> | undefined): CodexSubagentMessage | undefined {
  if (!item) {
    return undefined;
  }
  switch (stringValue(item.type)) {
    case "AgentMessage":
    case "UserMessage":
      // Content is a list of parts; only the text ones carry prose.
      return textFrom(itemContentText(item.content), "message");
    case "Reasoning":
      // `summary_text` is the visible summary; `raw_content` is the hidden
      // chain and is routinely empty, so an empty summary means nothing to show.
      return textFrom(itemContentText(item.summary_text), "reasoning");
    case "CommandExecution":
      return textFrom(stringValue(item.command) ?? commandFromArray(item.command), "command");
    case "FileChange":
      return textFrom(fileChangeText(item.changes), "file_change");
    default:
      return undefined;
  }
}

function textFrom(text: string | undefined, kind: CodexSubagentMessage["kind"]): CodexSubagentMessage | undefined {
  return text ? { kind, text } : undefined;
}

/**
 * Flattens a content list to prose.
 *
 * Entries are either plain strings (`summary_text`) or `{type, text}` parts
 * (`content`), and the part type is spelled `Text` in this dialect and
 * `input_text`/`output_text` elsewhere — so this reads `text` wherever it is
 * rather than matching on the type name.
 */
function itemContentText(value: unknown): string | undefined {
  if (!Array.isArray(value)) {
    return stringValue(value);
  }
  const parts = value.flatMap((entry) => {
    if (typeof entry === "string") {
      return stringValue(entry) ?? [];
    }
    return isRecord(entry) ? stringValue(entry.text) ?? [] : [];
  });
  return parts.length ? parts.join("\n") : undefined;
}

/** `changes` is a path-keyed map; the paths are the useful part, not the file bodies. */
function fileChangeText(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const lines = Object.entries(value).map(([filePath, change]) => {
    const kind = isRecord(change) ? stringValue(change.type) : undefined;
    return kind ? `${kind}: ${filePath}` : filePath;
  });
  return lines.length ? lines.join("\n") : undefined;
}

function commandFromArray(value: unknown): string | undefined {
  return Array.isArray(value)
    ? value.filter((part): part is string => typeof part === "string").join(" ") || undefined
    : undefined;
}

/**
 * Rollout files inside the task window.
 *
 * Codex lays the tree out as `sessions/YYYY/MM/DD/rollout-*.jsonl`, so the
 * window is applied to the DIRECTORY NAMES: a task that ran on one day never
 * descends into any other day. Without that pruning this walked every file
 * the host had ever written on every request, and the task detail endpoint is
 * polled every 5 seconds while a task runs.
 */
async function listRolloutFiles(root: string, window: TaskWindow): Promise<string[]> {
  return collectRollouts(root, window, []);
}

async function collectRollouts(dir: string, window: TaskWindow, parts: number[]): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const segment = Number(entry.name);
      // Only prune on the numeric YYYY/MM/DD segments; anything else is
      // unrecognised layout and is walked rather than silently skipped.
      if (Number.isInteger(segment)) {
        const next = [...parts, segment];
        if (next.length <= 3 && !dayInWindow(next, window)) {
          return [];
        }
        return collectRollouts(entryPath, window, next);
      }
      return collectRollouts(entryPath, window, parts);
    }
    return entry.isFile() && entry.name.endsWith(".jsonl") ? [entryPath] : [];
  }));
  return nested.flat();
}

/** Whether a `[year]`, `[year, month]` or `[year, month, day]` prefix can hold the window. */
function dayInWindow(parts: number[], window: TaskWindow): boolean {
  if (window.fromMs === undefined && window.toMs === undefined) {
    return true;
  }
  const [year, month = 1, day = 1] = parts;
  const start = Date.UTC(year!, month - 1, day);
  // Widen the candidate range to the whole year/month/day the prefix covers,
  // plus a day either side so a local-time rollout near a UTC boundary is not
  // pruned away.
  const spanMs = parts.length === 1
    ? 366 * 24 * 3600_000
    : parts.length === 2
    ? 31 * 24 * 3600_000
    : 24 * 3600_000;
  const end = start + spanMs + 24 * 3600_000;
  return (window.fromMs === undefined || end >= window.fromMs)
    && (window.toMs === undefined || start - 24 * 3600_000 <= window.toMs);
}

/**
 * Reads a file's first line without reading the whole file.
 *
 * Chunked rather than a single fixed probe: a `session_meta` line embeds the
 * agent's base instructions and can exceed 16 KB, and a probe that stops short
 * yields truncated JSON that silently fails to parse — which showed up as
 * "no subagents found" on a session that had three.
 */
async function readFirstLine(filePath: string): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const chunk = Buffer.alloc(META_CHUNK_BYTES);
    let text = "";
    let offset = 0;
    while (offset < MAX_META_BYTES) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (bytesRead === 0) {
        break;
      }
      text += chunk.subarray(0, bytesRead).toString("utf8");
      const end = text.indexOf("\n");
      if (end !== -1) {
        return text.slice(0, end);
      }
      offset += bytesRead;
    }
    return text;
  } finally {
    await handle.close();
  }
}

/** Reads at most `limit` bytes from the start of a file. */
async function readHead(filePath: string, limit: number): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(buffer, 0, limit, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}
