import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isCodexUsageLog, splitStdout, type SecretRedactor, type Task } from "@ci-agent/shared";
import {
  normalizeLogPageInput,
  type GetLogPageInput,
  type SequencedAgentLog,
  type TaskLogStore,
} from "../store.ts";
import { logsForOperatorApi } from "./operator-api.ts";

export const CLI_WATCH_MAX_RAW_ROWS = 1024;
export const CLI_WATCH_MAX_BYTES = 8 * 1024 * 1024;
const EOF_OMISSION = "[Incomplete stdout frame omitted at end of task]";

export interface CliWatchDependencies {
  store: Pick<TaskLogStore, "getLogPage">;
  /** Root supplies fresh task grant + Reporter authorization; no Session tokens. */
  authorizeWatch(request: FastifyRequest, reply: FastifyReply, taskId: string): Promise<Task | undefined>;
  redactor?: SecretRedactor;
}

export function parseCliWatchQuery(query: unknown): Required<GetLogPageInput> {
  if (!query || typeof query !== "object" || Array.isArray(query)) throw new Error("Invalid watch query");
  const values = query as Record<string, unknown>;
  if (Object.keys(values).some((key) => key !== "after" && key !== "limit")) throw new Error("Unknown watch query field");
  if (values.after !== undefined && typeof values.after !== "string") throw new Error("after must be a sequence string");
  if (values.limit !== undefined && (typeof values.limit !== "string" || !/^[1-9][0-9]{0,2}$/.test(values.limit))) {
    throw new Error("limit must be a positive decimal integer");
  }
  return normalizeLogPageInput({ after: values.after as string | undefined, limit: values.limit === undefined ? undefined : Number(values.limit) });
}

class CliWatchReadLimitError extends Error {}

/** Rows a single request may read while skipping one oversized stdout frame. */
export const CLI_WATCH_MAX_SCAN_ROWS = 16384;
const OVERSIZE_OMISSION = "[Oversized stdout frame omitted]";
const OVERSIZE_ROW_OMISSION = "[Oversized log row omitted]";

/** Sequential, validated rows after a cursor; only fetches the next page when asked to. */
class WatchLogReader {
  private buffer: SequencedAgentLog[] = [];
  private index = 0;
  private storeHasMore = true;
  scanned = 0;

  constructor(
    private readonly store: Pick<TaskLogStore, "getLogPage">,
    private readonly taskId: string,
    private cursor: string,
  ) {}

  get hasMore(): boolean {
    return this.index < this.buffer.length || this.storeHasMore;
  }

  async next(pageSize: number): Promise<SequencedAgentLog | undefined> {
    if (this.index >= this.buffer.length) {
      if (!this.storeHasMore) return undefined;
      const page = await this.store.getLogPage(this.taskId, { after: this.cursor, limit: pageSize });
      this.buffer = page.logs;
      this.index = 0;
      this.storeHasMore = page.hasMore && page.logs.length > 0;
      if (page.logs.length === 0) return undefined;
    }
    const row = this.buffer[this.index++]!;
    // A faulty store must not make this loop replay rows or cross a Task boundary.
    if (row.taskId !== this.taskId || !/^[1-9][0-9]{0,18}$/.test(row.sequence) || BigInt(row.sequence) <= BigInt(this.cursor)) {
      throw new Error("Invalid task watch log order");
    }
    normalizeLogPageInput({ after: row.sequence, limit: 1 });
    this.cursor = row.sequence;
    this.scanned += 1;
    return row;
  }
}

/** Per-row JSON envelope (id, taskId, sequence, timestamp, keys) budgeted against the response limit. */
const ROW_OVERHEAD_BYTES = 200;

/**
 * Stateless reads: an unfinished stdout frame and all following rows remain
 * before the cursor. The cursor only ever advances to a row boundary where no
 * stdout frame is pending, so the next read never starts inside a frame.
 *
 * A frame too large for one response (over 8 MiB, or spanning 1024 rows) is
 * replaced by a placeholder up to the first newline after it: JSONL frames
 * contain no raw newline, so that newline is the frame boundary. Whatever
 * follows it in the same row is processed normally. While skipping, rows are
 * only checked for a newline, so the scan is linear and keeps no stdout text.
 */
export async function readCliWatchPage(
  store: Pick<TaskLogStore, "getLogPage">,
  task: Pick<Task, "id" | "status">,
  input: GetLogPageInput = {},
  redactor?: SecretRedactor,
) {
  const { after, limit } = normalizeLogPageInput(input);
  const reader = new WatchLogReader(store, task.id, after);
  const terminal = task.status !== "PENDING" && task.status !== "RUNNING";
  const out: SequencedAgentLog[] = [];
  let bytes = 0, completeRows = 0;
  let pending: string | undefined;
  let pendingStart = 0;
  let skipping = false;
  let stopped = false;
  const size = (message: string) => Buffer.byteLength(message, "utf8");
  const recount = () => { bytes = out.reduce((sum, row) => sum + size(row.message) + ROW_OVERHEAD_BYTES, 0); };
  const keepSide = (row: SequencedAgentLog): SequencedAgentLog =>
    bytes + size(row.message) + ROW_OVERHEAD_BYTES <= CLI_WATCH_MAX_BYTES / 2 ? row : { ...row, message: OVERSIZE_ROW_OMISSION };
  /** Placeholder from `start` on; complete frames before the oversized one in its first row are kept. */
  const enterSkip = (start: number) => {
    const first = out[start]!;
    const tail = splitStdout(first.message, first.timestamp).pending?.message;
    const prefix = tail === undefined ? "" : first.message.slice(0, first.message.length - tail.length);
    out[start] = { ...first, message: `${prefix}${OVERSIZE_OMISSION}` };
    for (let i = start + 1; i < out.length; i++) {
      if (out[i]!.stream === "stdout") out[i] = { ...out[i]!, message: "" };
    }
    recount();
    for (let i = start + 1; i < out.length; i++) {
      if (out[i]!.stream !== "stdout" && bytes > CLI_WATCH_MAX_BYTES / 2) {
        out[i] = { ...out[i]!, message: OVERSIZE_ROW_OMISSION };
        recount();
      }
    }
    pending = undefined;
    skipping = true;
  };
  /** The row holding the newline that ends the skipped frame: keep what follows it. */
  const leaveSkip = (row: SequencedAgentLog, leadingOmission: boolean) => {
    const rest = row.message.slice(row.message.indexOf("\n") + 1);
    if (bytes + size(rest) + ROW_OVERHEAD_BYTES > CLI_WATCH_MAX_BYTES / 2) {
      // What follows the boundary is too large as well: omit it too, and keep
      // skipping when it ends inside a frame so no fragment is ever returned.
      const message = leadingOmission ? OVERSIZE_OMISSION : "";
      out.push({ ...row, message });
      bytes += size(message) + ROW_OVERHEAD_BYTES;
      pending = undefined;
      skipping = splitStdout(rest, row.timestamp).pending !== undefined;
      if (!skipping) completeRows = out.length;
      return;
    }
    const message = leadingOmission ? (rest ? `${OVERSIZE_OMISSION}\n${rest}` : OVERSIZE_OMISSION) : rest;
    out.push({ ...row, message });
    bytes += size(message) + ROW_OVERHEAD_BYTES;
    skipping = false;
    pending = splitStdout(message, row.timestamp).pending?.message;
    if (pending === undefined) completeRows = out.length;
    else pendingStart = out.length - 1;
  };

  while (true) {
    if (reader.scanned >= CLI_WATCH_MAX_SCAN_ROWS) {
      if (completeRows > 0) { stopped = true; break; }
      throw new CliWatchReadLimitError(`Task watch stdout frame exceeds the ${CLI_WATCH_MAX_SCAN_ROWS}-row scan limit`);
    }
    const pageSize = skipping || out.length >= CLI_WATCH_MAX_RAW_ROWS
      ? 200
      : Math.min(out.length === 0 ? limit : 200, CLI_WATCH_MAX_RAW_ROWS - out.length);
    let row = await reader.next(pageSize);
    if (!row) break;
    if (row.stream !== "stdout") {
      // A lone oversized stderr/system row is not a frame: omit just that row.
      if (size(row.message) > CLI_WATCH_MAX_BYTES / 2) row = { ...row, message: OVERSIZE_ROW_OMISSION };
      if (skipping) row = keepSide(row);
      out.push(row);
      bytes += size(row.message) + ROW_OVERHEAD_BYTES;
      if (!skipping && pending === undefined) completeRows = out.length;
    } else if (skipping) {
      if (row.message.includes("\n")) leaveSkip(row, false);
      else { out.push({ ...row, message: "" }); bytes += ROW_OVERHEAD_BYTES; }
    } else {
      const previousComplete = completeRows;
      const pendingBefore = pending;
      out.push(row);
      bytes += size(row.message) + ROW_OVERHEAD_BYTES;
      const startBefore = pendingStart;
      const split = splitStdout(`${pending ?? ""}${row.message}`, row.timestamp);
      // A tail after a completed frame is a new frame that starts on this row.
      if (pending === undefined || split.frames.length > 0) pendingStart = out.length - 1;
      pending = split.pending?.message;
      if (pending === undefined) completeRows = out.length;
      if (bytes > CLI_WATCH_MAX_BYTES) {
        if (previousComplete > 0) {
          // Return what is complete; the frame is skipped from a clean row next read.
          out.length = previousComplete;
          completeRows = previousComplete;
          stopped = true;
          break;
        }
        if (split.frames.length === 0) {
          // Still inside the frame (pendingStart did not move): skip from its start.
          enterSkip(pendingStart);
        } else {
          // This row completed the oversized frame, or holds one by itself —
          // whether or not it also opens a new frame. Re-process it as the boundary.
          out.pop();
          recount();
          if (pendingBefore !== undefined) {
            // The frame started on an earlier row, still in `out` after the pop.
            enterSkip(startBefore);
            if (row.message.includes("\n")) leaveSkip(row, false);
            else {
              // Closed without a newline: the frame ends exactly at this row.
              out.push({ ...row, message: "" });
              bytes += ROW_OVERHEAD_BYTES;
              skipping = false;
              pending = undefined;
              completeRows = out.length;
            }
          } else if (row.message.includes("\n")) {
            leaveSkip(row, true);
          } else {
            out.push({ ...row, message: OVERSIZE_OMISSION });
            bytes += size(OVERSIZE_OMISSION) + ROW_OVERHEAD_BYTES;
            pending = undefined;
            completeRows = out.length;
          }
        }
      }
    }
    if (!skipping && pending !== undefined && out.length >= CLI_WATCH_MAX_RAW_ROWS) {
      if (completeRows > 0) { stopped = true; break; }
      enterSkip(pendingStart);
    }
    // Do not read/return the remaining batch after the first complete block.
    if (out.length >= limit && completeRows > 0) break;
  }
  let more = stopped || reader.hasMore;
  if (!more && terminal) {
    if (skipping) {
      // The log ended inside the omitted frame: nothing more will arrive.
      completeRows = out.length;
    } else if (pending !== undefined) {
      // Never flush partial JSON as raw text, even when the process has ended.
      // Complete frames that share rows with the unfinished one are kept.
      let joined = "";
      for (let i = pendingStart; i < out.length; i++) {
        if (out[i]!.stream === "stdout") joined += out[i]!.message;
      }
      const complete = joined.slice(0, joined.length - pending.length);
      for (let i = pendingStart; i < out.length; i++) {
        const row = out[i]!;
        if (row.stream === "stdout") out[i] = { ...row, message: i === pendingStart ? `${complete}${EOF_OMISSION}` : "" };
      }
      completeRows = out.length;
    }
  }
  if (completeRows < out.length) more = true;
  const rows = out.slice(0, completeRows);
  return finishCliWatchPage({ rows, hasMore: rows.length > 0 && more }, after, task.status, redactor);
}

function finishCliWatchPage(
  page: { rows: SequencedAgentLog[]; hasMore: boolean },
  after: string,
  status: Task["status"],
  redactor?: SecretRedactor,
) {
  const consumed = page.rows;
  // Paging still consumes internal rows. Only public rows own a rendered sequence.
  const visible = consumed.filter(log => !isCodexUsageLog(log));
  const rendered = logsForOperatorApi(visible, redactor);
  const logs = rendered.map((log, index) => ({ ...log, sequence: visible[index]!.sequence }));
  const result = {
    logs,
    cursor: consumed.at(-1)?.sequence ?? after,
    status,
    hasMore: page.hasMore,
    control: { mode: "AUTO" as const, capabilities: { watch: true as const, takeover: false as const } },
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > CLI_WATCH_MAX_BYTES) {
    throw new CliWatchReadLimitError("Task watch response exceeds the 8 MiB limit");
  }
  return result;
}

export function registerCliWatchRoutes(app: FastifyInstance, dependencies: CliWatchDependencies): void {
  app.get("/api/tasks/:taskId/watch", async (request, reply) => {
    const taskId = (request.params as { taskId: string }).taskId;
    const task = await dependencies.authorizeWatch(request, reply, taskId);
    if (!task) return reply;
    if (task.id !== taskId) return reply.code(404).send({ error: "Task not found" });
    let input: Required<GetLogPageInput>;
    try { input = parseCliWatchQuery(request.query); }
    catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : "Invalid watch query" }); }
    try { return await readCliWatchPage(dependencies.store, task, input, dependencies.redactor); }
    catch (error) {
      if (error instanceof CliWatchReadLimitError) return reply.code(413).send({ error: error.message });
      throw error;
    }
  });
}
