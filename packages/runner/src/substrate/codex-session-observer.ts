import { randomUUID } from "node:crypto";
import { projectCodexCompletedTurn } from "../agents/codex-completed-turn.ts";
import {
  CodexSessionCensus,
  type CodexCensusRequest,
  type CodexMainTurnReceipt,
  type CodexSessionActivity,
} from "./codex-session-census.ts";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const unknown: CodexSessionActivity = { main: "unknown", descendants: "unknown" };

type RecordValue = Record<string, unknown>;
type Root = { threadId: string; sessionId: string };
type Id = string | number;
type ReadRequest = { resolve(value: unknown): void; reject(error: Error): void };

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function isId(value: unknown): value is Id {
  return Number.isSafeInteger(value) || (typeof value === "string" && value.length > 0 && value.length <= 128);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value) && value !== "00000000-0000-0000-0000-000000000000";
}

/** Owns the observation of one authenticated, private app-server/TUI connection. */
export class CodexSessionObserver {
  private readonly namespace = `ci-agent-census-${randomUUID()}-`;
  private nextRead = 0;
  private selecting = false;
  private paginated = false;
  private projection?: { turnId: string; bytes: number; items: Map<string, string> };
  private connected = true;
  private initialized = false;
  private pristine = true;
  private opening?: { id: Id; threadId?: string };
  private readonly temporaryStarts = new Set<Id>();
  private census?: CodexSessionCensus;
  private rootThreadId?: string;
  private readonly reads = new Map<string, ReadRequest>();

  private readonly workspace: string;
  private readonly sendNative: (line: string) => Promise<void>;
  private readonly onMainTurn?: (receipt: CodexMainTurnReceipt) => void;

  constructor(workspace: string, sendNative: (line: string) => Promise<void>,
    onMainTurn?: (receipt: CodexMainTurnReceipt) => void) {
    this.workspace = workspace;
    this.sendNative = sendNative;
    this.onMainTurn = onMainTurn;
  }

  relayFrame(direction: "tui" | "native", data: Buffer, binary: boolean): boolean {
    if (binary || data.length > 1024 * 1024) {
      // rust-v0.174.0 OutgoingResponse serializes id before result. Never
      // parse an oversized transcript, forward it, or forget the idle census.
      if (!binary && direction === "native") {
        const response = /^\{"id":"([^"]{1,96})","result":/.exec(data.subarray(0, 128).toString("latin1"));
        const id = response?.[1];
        if (id?.startsWith(this.namespace + "turn-")) {
          this.reads.get(id)?.reject(new Error("Session selection exceeds the frame limit"));
          return false;
        }
      }
      this.disconnect();
      // The TUI still owns normal traffic. Only the idle watcher loses authority.
      return direction === "tui" || !data.includes("ci-agent-census-");
    }
    try {
      const frame = JSON.parse(data.toString("utf8"));
      return direction === "tui" ? this.tuiFrame(frame) : this.nativeFrame(frame);
    } catch {
      this.disconnect();
      return false;
    }
  }

  tuiFrame(value: unknown): boolean {
    const request = record(value);
    if (!request) return false;
    const id = request.id;
    if (typeof id === "string" && id.startsWith(this.namespace)) return false;
    if (request.method === "initialized") this.initialized = true;
    if (["thread/start", "thread/resume", "thread/fork", "thread/unsubscribe", "turn/start", "turn/steer",
      "command/exec", "review/start"].includes(String(request.method))) this.pristine = false;
    if (!this.connected || !isId(id)) return true;
    const params = record(request.params);
    if (request.method === "thread/unsubscribe") {
      if (!isUuid(params?.threadId) || params.threadId === this.rootThreadId) {
        this.opening = undefined;
        this.clearCensus();
      } else this.census?.invalidateRoster();
      return true;
    }
    // The stock TUI starts an ephemeral app-server thread to generate its title or recap.
    // Close cannot rely on a roster read while such a thread is still being created.
    if (request.method === "thread/start" && params?.ephemeral === true) {
      this.temporaryStarts.add(id);
      this.census?.invalidateRoster();
      return true;
    }
    if (request.method === "thread/resume" && isUuid(params?.threadId) && !params.path && !params.history
      && this.census?.isKnownDescendant(params.threadId)) {
      this.census.invalidateRoster();
      return true;
    }
    if (request.method === "thread/start" || request.method === "thread/resume" || request.method === "thread/fork") {
      const overlap = this.opening !== undefined;
      this.clearCensus();
      this.opening = undefined;
      if (!overlap && params
        && (params.cwd === undefined || params.cwd === null || params.cwd === this.workspace)
        && (request.method !== "thread/resume" || (isUuid(params.threadId) && !params.path && !params.history))) {
        this.opening = { id, ...(request.method === "thread/resume" ? { threadId: params.threadId as string } : {}) };
      }
    } else this.census?.nativeRequest(request);
    return true;
  }

  /** Return false for observer-owned RPC responses, including late replies. */
  nativeFrame(value: unknown): boolean {
    const message = record(value);
    if (!message) return false;
    const id = message.id;
    if (typeof id === "string" && id.startsWith(this.namespace)) {
      const request = this.reads.get(id);
      if (message.error) request?.reject(new Error("Codex census RPC failed"));
      else request?.resolve(message.result);
      return false;
    }
    if (!this.connected) return true;
    if (message.method === "thread/started" || message.method === "turn/started" || message.method === "item/started") {
      this.pristine = false;
    }
    if (isId(id) && this.temporaryStarts.delete(id)) return true;
    if (this.opening !== undefined && id === this.opening.id) {
      const opening = this.opening;
      this.opening = undefined;
      const thread = record(record(message.result)?.thread);
      if (!message.error && thread?.cwd === this.workspace && thread.parentThreadId === null
        && isUuid(thread.id) && isUuid(thread.sessionId) && (!opening.threadId || thread.id === opening.threadId)) {
        this.bind({ threadId: thread.id, sessionId: thread.sessionId });
        this.paginated = thread.historyMode === "paginated";
      }
    } else {
      if (this.paginated) this.observeItemIds(message);
      const receipt = this.census?.nativeEvent(message);
      if (receipt) this.onMainTurn?.(receipt);
    }
    return true;
  }

  // Remember only opaque item identities on the live root, never text. The
  // paginated store's thread/items/read returns just these immutable items.
  private observeItemIds(message: RecordValue) {
    const params = record(message.params);
    if (!params || params.threadId !== this.rootThreadId) return;
    if (message.method === "turn/started") {
      const turnId = record(params.turn)?.id;
      this.projection = isUuid(turnId) ? { turnId, bytes: 0, items: new Map() } : undefined;
      return;
    }
    const projection = this.projection;
    if (!projection || message.method !== "item/completed" || params.turnId !== projection.turnId) return;
    const item = record(params.item);
    if (!item || (item.type !== "agentMessage" && item.type !== "userMessage")) return;
    if (item.type === "agentMessage" && item.phase === "commentary") return;
    projection.bytes += Buffer.byteLength(JSON.stringify(item));
    if (typeof item.id !== "string" || !item.id || item.id.length > 128 || projection.items.has(item.id) ||
        projection.items.size >= 100 || projection.bytes > 256 * 1024 ||
        (item.type === "userMessage" && (!Array.isArray(item.content) ||
          item.content.some(part => record(part)?.type !== "text")))) {
      this.projection = undefined;
      return;
    }
    projection.items.set(item.id, item.type);
  }

  async snapshot(signal: AbortSignal): Promise<CodexSessionActivity> {
    const census = this.census;
    if (!this.connected || this.temporaryStarts.size > 0 || signal.aborted) return unknown;
    // The TUI can wait for folder approval before opening its first thread.
    // Never infer quiet from a missing root after a start or failed resume.
    if (!census) {
      if (!this.initialized || !this.pristine) return unknown;
      try {
        const page = record(await this.request("thread/loaded/list", {}, signal));
        if (this.connected && this.pristine && !signal.aborted && Array.isArray(page?.data)
          && page.data.length === 0 && page.nextCursor === null) return { main: "idle", descendants: "idle" };
      } catch { /* A failed live probe cannot authorize closure. */ }
      return unknown;
    }
    const activity = await census.snapshot(signal);
    return this.connected && census === this.census && !signal.aborted ? activity : unknown;
  }

  ownedRootThreadId(): string | undefined { return this.rootThreadId; }

  /** Only a direct selection can request text. Never invoked by the idle monitor.
   * A confirmation may narrow the selection, but cannot address an older turn. */
  async readLatestCompletedTurn(signal: AbortSignal, expectedTurnId?: string) {
    const census = this.census;
    const threadId = this.rootThreadId;
    const turnId = census?.latestSuccessfulMainTurn();
    const projection = this.projection;
    if (!projection || !projection.items.size || projection.turnId !== turnId ||
      !census || !threadId || !turnId || this.selecting || this.temporaryStarts.size ||
      (expectedTurnId !== undefined && expectedTurnId !== turnId) || signal.aborted) return;
    this.selecting = true;
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
      const itemIds = [...projection.items.keys()];
      const page = record(await this.request("thread/items/read", { threadId, turnId, itemIds }, deadline));
      if (deadline.aborted || this.census !== census || this.temporaryStarts.size ||
          census.latestSuccessfulMainTurn() !== turnId || this.projection !== projection ||
          projection.items.size !== itemIds.length || !Array.isArray(page?.data) || page.data.length !== itemIds.length) return;
      const items = [];
      for (const [index, entry] of page.data.entries()) {
        const item = record(record(entry)?.item);
        if (entry?.turnId !== turnId || !item || item.id !== itemIds[index] || item.type !== projection.items.get(itemIds[index])) return;
        items.push(item);
      }
      const preview = projectCodexCompletedTurn([{ id: turnId, status: "completed", items }], turnId);
      if (!preview || preview.text.length > 16_384 || preview.answer.length > 16_384) return;
      return { threadId, turnId, preview };
    } catch {
      // No raw reply or provider error crosses this boundary.
      return;
    } finally {
      this.selecting = false;
    }
  }

  disconnect(): void {
    this.connected = false;
    this.temporaryStarts.clear();
    this.opening = undefined;
    this.clearCensus();
  }

  private clearCensus(): void {
    this.census?.disconnect();
    this.census = undefined;
    this.rootThreadId = undefined;
    this.paginated = false;
    this.projection = undefined;
    for (const request of this.reads.values()) request.reject(new Error("Codex census session changed"));
    this.reads.clear();
  }

  private readonly request = async (
    method: Parameters<CodexCensusRequest>[0] | "thread/items/read",
    params: Parameters<CodexCensusRequest>[1] | { threadId: string; turnId: string; itemIds: string[] },
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    const id = this.namespace + (method === "thread/items/read" ? "turn-" : "") + ++this.nextRead;
    let pending!: ReadRequest;
    const response = new Promise<unknown>((resolve, reject) => { pending = { resolve, reject }; });
    const abort = () => pending.reject(new Error("Codex census RPC timed out"));
    signal.addEventListener("abort", abort, { once: true });
    this.reads.set(id, pending);
    try {
      void this.sendNative(JSON.stringify({ id, method, params })).catch(pending.reject);
      return await response;
    } finally {
      signal.removeEventListener("abort", abort);
      this.reads.delete(id);
    }
  };

  private bind(root: Root): void {
    this.census = new CodexSessionCensus(root, this.request);
    this.rootThreadId = root.threadId;
  }
}
