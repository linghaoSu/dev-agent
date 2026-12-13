type WireRecord = Record<string, unknown>;
type Activity = "idle" | "active" | "unknown";
type ChildState = "active" | "seen-active" | "terminal" | "unknown";
type TerminalStatus = "completed" | "interrupted" | "failed";

export type CodexCensusRequest = (
  method: "thread/loaded/list" | "thread/read",
  params: { cursor?: string; threadId?: string; includeTurns?: false },
  signal: AbortSignal,
) => Promise<unknown>;

export interface CodexSessionActivity { readonly main: Activity; readonly descendants: Activity; }
export interface CodexMainTurnReceipt { threadId: string; turnId: string; status: TerminalStatus; }

const unknown: CodexSessionActivity = Object.freeze({ main: "unknown", descendants: "unknown" });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const frame = (value: unknown): value is WireRecord => value !== null && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === "string" && uuid.test(value) && value !== "00000000-0000-0000-0000-000000000000";
const requestId = (value: unknown): value is string | number => Number.isSafeInteger(value) ||
  (typeof value === "string" && value.length > 0 && value.length <= 128);

interface OwnedThread { parent: string | null; activity: Activity; }

/** Pinned rust-v0.174.0 app-server protocol. One observer owns one native session tree. */
export class CodexSessionCensus {
  private revision = 0;
  private connected = true;
  private mainTurn?: string;
  private submittedTurn?: string;
  private incompleteActivity = false;
  private pendingStart?: string | number;
  private terminal?: CodexMainTurnReceipt;
  private earlyTerminal?: CodexMainTurnReceipt;
  private children = new Map<string, ChildState>();
  private owned = new Set<string>();

  private readonly root: { threadId: string; sessionId: string };
  private readonly request: CodexCensusRequest;

  constructor(root: { threadId: string; sessionId: string }, request: CodexCensusRequest) {
    if (!id(root.threadId) || !id(root.sessionId)) throw new Error("Invalid Codex session thread binding");
    this.root = root;
    this.request = request;
  }

  disconnect(): void {
    this.connected = false;
    this.mainTurn = undefined;
    this.submittedTurn = undefined;
    this.pendingStart = undefined;
    this.terminal = undefined;
    this.earlyTerminal = undefined;
    this.children.clear();
    this.owned.clear();
    this.revision++;
  }

  isKnownDescendant(threadId: string): boolean {
    return threadId !== this.root.threadId && (this.children.has(threadId) || this.owned.has(threadId));
  }

  invalidateRoster(): void { this.revision++; }

  /** Observe a queued native main turn before forwarding the TUI request. */
  nativeRequest(value: unknown): void {
    if (!this.connected || !frame(value) || value.method !== "turn/start" || !frame(value.params) ||
      value.params.threadId !== this.root.threadId || !requestId(value.id)) return;
    this.submittedTurn = undefined;
    if (this.pendingStart !== undefined) this.incompleteActivity = true;
    else this.pendingStart = value.id;
    this.revision++;
  }

  /** Observe only native messages from the original TUI's authenticated peer. */
  nativeEvent(value: unknown): CodexMainTurnReceipt | undefined {
    if (!this.connected || !frame(value)) return;
    if (this.pendingStart !== undefined && value.id === this.pendingStart) {
      this.pendingStart = undefined;
      this.revision++;
      const early = this.earlyTerminal;
      this.earlyTerminal = undefined;
      if (value.error) return;
      const turn = frame(value.result) ? value.result.turn : undefined;
      if (!frame(turn) || !id(turn.id)) this.incompleteActivity = true;
      else {
        this.submittedTurn = turn.id;
        if (turn.id === early?.turnId) return this.complete(early);
        if (turn.id !== this.terminal?.turnId) this.mainTurn = turn.id;
      }
      return;
    }
    if (!frame(value.params)) return;
    const params = value.params;
    if (value.method === "turn/started" || value.method === "turn/completed") {
      this.revision++;
      if (params.threadId !== this.root.threadId) return;
      if (!frame(params.turn) || !id(params.turn.id)) {
        this.incompleteActivity = true;
        return;
      }
      if (value.method === "turn/started") {
        if (this.terminal?.turnId !== params.turn.id) this.mainTurn = params.turn.id;
      } else {
        const status = params.turn.status;
        if (status === "completed" || status === "interrupted" || status === "failed") {
          const receipt: CodexMainTurnReceipt = { threadId: this.root.threadId, turnId: params.turn.id, status };
          if (this.mainTurn === receipt.turnId) return this.complete(receipt);
          if (this.pendingStart !== undefined && this.terminal?.turnId !== receipt.turnId) this.earlyTerminal = receipt;
        }
      }
      return;
    }
    if (value.method === "thread/closed" && params.threadId === this.root.threadId) this.submittedTurn = undefined;
    if (value.method === "thread/closed" || value.method === "thread/status/changed" || value.method === "thread/started") {
      this.revision++;
      return;
    }
    if (value.method !== "item/started" && value.method !== "item/completed") return;
    const item = params.item;
    if (!frame(item) || (item.type !== "subAgentActivity" && item.type !== "collabAgentToolCall")) return;
    this.revision++;
    if (!id(params.threadId) || (params.threadId !== this.root.threadId &&
      !this.children.has(params.threadId) && !this.owned.has(params.threadId))) return;
    if (item.type === "subAgentActivity" && id(item.agentThreadId)) {
      const state = item.kind === "interrupted" || item.kind === "completed" ? "terminal" :
        item.kind === "started" || item.kind === "interacted" ? "active" : "unknown";
      this.children.set(item.agentThreadId, state);
    } else if (item.type === "collabAgentToolCall" && item.senderThreadId === params.threadId && Array.isArray(item.receiverThreadIds)) {
      const actors = new Set([...item.receiverThreadIds, ...Object.keys(frame(item.agentsStates) ? item.agentsStates : {})]);
      for (const child of actors) {
        if (!id(child)) {
          this.incompleteActivity = true;
          continue;
        }
        const value = frame(item.agentsStates) ? item.agentsStates[child] : undefined;
        const status = frame(value) ? value.status : undefined;
        const state = status === "completed" || status === "interrupted" || status === "errored" || status === "shutdown" ? "terminal" :
          status === "pendingInit" || status === "running" || item.status === "inProgress" ? "active" : "unknown";
        this.children.set(child, state);
      }
    } else this.incompleteActivity = true;
  }

  private complete(receipt: CodexMainTurnReceipt): CodexMainTurnReceipt {
    if (this.mainTurn === receipt.turnId) this.mainTurn = undefined;
    this.terminal = receipt;
    return receipt;
  }

  /** Never select history from a resumed thread or infer a turn from a roster read. */
  latestSuccessfulMainTurn(): string | undefined {
    if (!this.connected || this.incompleteActivity || this.pendingStart !== undefined || this.mainTurn) return;
    return this.terminal?.status === "completed" && this.terminal.turnId === this.submittedTurn ? this.submittedTurn : undefined;
  }

  private async loadedThreads(signal: AbortSignal): Promise<Set<string>> {
    const loaded = new Set<string>(), cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      signal.throwIfAborted();
      const page = await this.request("thread/loaded/list", cursor === undefined ? {} : { cursor }, signal);
      if (!frame(page) || !Array.isArray(page.data) || (page.nextCursor !== null && typeof page.nextCursor !== "string")) {
        throw new Error("Codex session census is incomplete");
      }
      for (const threadId of page.data) {
        if (!id(threadId) || loaded.has(threadId)) throw new Error("Invalid Codex session census");
        loaded.add(threadId);
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor !== undefined) {
        if (!cursor || cursors.has(cursor)) throw new Error("Repeated Codex session census cursor");
        cursors.add(cursor);
      }
    } while (cursor !== undefined);
    return loaded;
  }

  private async readOwned(threadId: string, signal: AbortSignal): Promise<OwnedThread> {
    signal.throwIfAborted();
    const value = await this.request("thread/read", { threadId, includeTurns: false }, signal);
    const thread = frame(value) ? value.thread : undefined;
    if (!frame(thread) || thread.id !== threadId || thread.sessionId !== this.root.sessionId ||
      (thread.parentThreadId !== null && !id(thread.parentThreadId))) throw new Error("Codex session thread is not owned");
    const type = frame(thread.status) ? thread.status.type : undefined;
    return { parent: thread.parentThreadId, activity: type === "idle" ? "idle" : type === "active" ? "active" : "unknown" };
  }

  /** Read a complete recursive census without attributing output or child completion to the main turn. */
  async snapshot(signal: AbortSignal): Promise<CodexSessionActivity> {
    if (!this.connected || this.incompleteActivity) return unknown;
    const version = this.revision;
    try {
      const ids = await this.loadedThreads(signal);
      const threads = new Map<string, OwnedThread>();
      for (const threadId of ids) threads.set(threadId, await this.readOwned(threadId, signal));
      const main = threads.get(this.root.threadId);
      if (signal.aborted || this.revision !== version || !main || main.parent !== null) return unknown;
      const owned = new Set([this.root.threadId]);
      for (const threadId of ids) {
        const visited = new Set<string>();
        let cursor = threadId;
        while (!owned.has(cursor)) {
          const parent = threads.get(cursor)?.parent;
          if (!parent || visited.has(cursor)) return unknown;
          visited.add(cursor);
          cursor = parent;
        }
        for (const child of visited) owned.add(child);
      }
      this.owned = owned;
      const children = [...threads].filter(([threadId]) => threadId !== this.root.threadId).map(([, child]) => child.activity);
      for (const [childId, state] of this.children) {
        if (state === "terminal") {
          if (!ids.has(childId)) this.children.delete(childId);
        } else if (state === "active" || state === "seen-active") {
          const live = threads.get(childId)?.activity;
          // An idle read before observing this occurrence run cannot disprove queued work.
          // After seeing it run, the same live descendant can confirm completion without an event.
          if (state === "seen-active" && live === "idle") this.children.delete(childId);
          else {
            if (live === "active") this.children.set(childId, "seen-active");
            children.push("active");
          }
        } else if (!ids.has(childId)) children.push("unknown");
      }
      return { main: this.mainTurn || this.pendingStart !== undefined ? "active" : main.activity,
        descendants: children.includes("active") ? "active" : children.includes("unknown") ? "unknown" : "idle" };
    } catch {
      // Protocol and transport errors are unconfirmed status, independent of any prompt or auth.
      return unknown;
    }
  }
}
