import { createHash } from "node:crypto";

/** Digest of the bundled daemon that seals both subagent controls. */
export const CONTROLLED_SINGLE_THREAD_BRIDGE_HASH = "d25d06beefa3fde4eb1738ee4b978039f88147b079875e1f938bca9cf5122e83";
const SUBAGENT_DISABLED_BRIDGE_HASHES = [CONTROLLED_SINGLE_THREAD_BRIDGE_HASH,
  "489edc06ed4d6bb9e48049db6d05663b6343c6a687dcb2a6e19bdad1d5d928f7",
  "6e9ea395c10cf3cd3c5c198a5c5dedbe3f89cc5a6e85510e3fc72e4847e4becd"];

/** Mirrors the fixed daemon argv selected by the execution's original image
 * pin. Existing executions must still verify their original process command. */
export function codexControlledNativeCommand(executable: string, bridgeModuleHash: string): string[] {
  const subagentFence = SUBAGENT_DISABLED_BRIDGE_HASHES.includes(bridgeModuleHash)
    ? ["--disable", "multi_agent_v2", "-c", "agents.enabled=false"]
    : [];
  return [executable, "app-server", "--stdio", "--disable", "multi_agent", ...subagentFence,
    "--disable", "plugins", "--disable", "remote_plugin", "--disable", "apps"];
}

/** Private runner primitive. Public TaskControl authorization is a separate gate. */
export interface CodexBridgeBinding {
  taskId: string;
  userId: number;
  credentialId: string;
  /** CI credential provider identity; distinct from the native provider name. */
  provider: string;
  modelProvider: string;
  model: string;
  cwd: string;
  home: string;
}

export interface CodexBridgeLaunch {
  version: 1;
  binding: CodexBridgeBinding;
  /** Canonical actual executable, pinned by hash; arguments are never supplied. */
  executable: string;
  executableSha256: string;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  /** Fixed native preference from Worker, never supplied through CLI input. */
  reasoningEffort?: "low" | "medium" | "high" | "xhigh";
  /** Hash of the trusted Worker's fixed private bridge/task-env.json file. */
  environment?: { sha256: string };
}

type OperationKind = "initialize" | "thread-start" | "thread-read" | "turn-start" | "turn-interrupt" | "shutdown";
export interface CodexBridgeQuietFence {
  journalCursor: string;
  turnEndReceiptHash: string;
  turnId: string;
  epoch: number;
  threadId: string;
  nativeBirthHash: string;
}
export type CodexBridgeStopFence = CodexBridgeQuietFence & { terminalOnly?: true };
/** Separate business failure stop; it never relabels a native turn completed. */
export interface CodexBridgeFailureStop { reason: "writer_head_fenced_handoff"; hash: string }
type CommandBody =
  | { kind: "status" }
  | { kind: "observe"; afterOffset: string; limit: number }
  | { kind: "execution-exit"; executionId: string; requestHash: string }
  | { kind: "initialize" | "thread-start" | "thread-read"; opId: string }
  | { kind: "turn-start"; opId: string; input: string; quietFence?: CodexBridgeQuietFence }
  | { kind: "shutdown"; opId: string; quietFence: CodexBridgeStopFence; failure?: CodexBridgeFailureStop }
  | { kind: "turn-interrupt"; opId: string; turnId: string };
export type CodexBridgeCommand = CommandBody & { version: 1; bindingHash: string };

export interface CodexBridgeOperation {
  opId: string;
  kind: OperationKind;
  bodyHash: string;
  state: "DISPATCHING" | "ACKNOWLEDGED" | "REJECTED" | "UNKNOWN";
  code?: string;
}

export interface CodexBridgeProcessBirth {
  platform: "linux" | "darwin";
  pid: number;
  startTicks?: string;
  bootId?: string;
  ps?: string;
}

export interface CodexBridgeStatus {
  kind: "status";
  runtime: "LIVE" | "UNKNOWN";
  code?: string;
  native?: { pid: number; birth: CodexBridgeProcessBirth; exit?: { code: number | null; signal: string | null } };
  initialized?: boolean;
  threadId?: string;
  activeTurnId?: string;
  journalOffset?: string;
  operations?: CodexBridgeOperation[];
  /** Metadata from observed native item lifecycles; still requires the whole
   * isolated Linux process census before a tools-quiescent receipt exists. */
  turnObservation?: { turnId: string; activeToolItems: string[]; unknownNativeRequests: number; unsupportedChildThreads: boolean; activeChildThreads?: number;
    turnEnded: boolean; turnEndReceiptHash?: string; terminalStopReady?: true };
  /** A native turn receipt cannot prove that tools stopped writing. */
  toolsQuiescent: false;
  capabilities: { watch: true; takeover: false };
}

export interface CodexBridgeJournalRecord {
  version: 1;
  bindingHash: string;
  sequence: number;
  kind: string;
  [field: string]: unknown;
}

export interface CodexBridgeObservation {
  kind: "observe";
  records: CodexBridgeJournalRecord[];
  nextOffset: string;
  hasMore: boolean;
}
export interface CodexBridgeExecutionExit {
  executionId: string; requestHash: string; exitCode: number; resultHash: string;
  offsets: { stdout: number; stderr: number };
}

export interface CodexBridgeInvocation {
  /** Fixed helper only. No shell, user RPC, environment or native arguments. */
  argv: readonly ["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "client", "--root", string];
  stdin: string;
}
export type CodexBridgeTransport = (invocation: CodexBridgeInvocation) => Promise<string>;

const canonical = (value: unknown): string => JSON.stringify(value, (_, item: unknown) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, (item as Record<string, unknown>)[key]]))
    : item);

export function codexBridgeBindingHash(binding: CodexBridgeBinding): string {
  return createHash("sha256").update(canonical(binding)).digest("hex");
}

/** Transport failures have an unknown dispatch outcome. This client never retries. */
export class CodexBridgeError extends Error {
  constructor(readonly code: string) { super(code); this.name = "CodexBridgeError"; }
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const cursor = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,8})$/.test(value) && Number(value) <= 64 * 1024 * 1024;
const operation = (value: unknown): value is CodexBridgeOperation => object(value)
  && typeof value.opId === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value.opId)
  && typeof value.kind === "string" && ["initialize", "thread-start", "thread-read", "turn-start", "turn-interrupt", "shutdown"].includes(value.kind)
  && typeof value.bodyHash === "string" && /^[a-f0-9]{64}$/.test(value.bodyHash)
  && typeof value.state === "string" && ["DISPATCHING", "ACKNOWLEDGED", "REJECTED", "UNKNOWN"].includes(value.state);

export class CodexControlledBridgeClient {
  readonly bindingHash: string;

  constructor(private readonly root: string, binding: CodexBridgeBinding, private readonly transport: CodexBridgeTransport) {
    if (!root.startsWith("/") || root.includes("\0")) throw new CodexBridgeError("unsafe_path");
    this.bindingHash = codexBridgeBindingHash(binding);
  }

  private async send(body: CommandBody): Promise<Record<string, unknown>> {
    const command: CodexBridgeCommand = { version: 1, bindingHash: this.bindingHash, ...body };
    const stdin = JSON.stringify(command) + "\n";
    if (Buffer.byteLength(stdin) > 2 * 1024 * 1024 + 1024) throw new CodexBridgeError("command_limit");
    let raw: string;
    try {
      raw = await this.transport({ argv: ["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "client", "--root", this.root], stdin });
    } catch { throw new CodexBridgeError("transport_unknown"); }
    if (Buffer.byteLength(raw) > 1024 * 1024 + 64 * 1024) throw new CodexBridgeError("response_limit");
    let response: unknown;
    try { response = JSON.parse(raw); } catch { throw new CodexBridgeError("transport_unknown"); }
    if (!object(response) || response.version !== 1 || response.bindingHash !== this.bindingHash) throw new CodexBridgeError("binding_mismatch");
    if (response.kind === "error") throw new CodexBridgeError(typeof response.code === "string" ? response.code : "bridge_unknown");
    if (body.kind === "observe") {
      if (response.kind !== "observe" || !Array.isArray(response.records) || response.records.length > body.limit
        || !cursor(response.nextOffset) || BigInt(response.nextOffset) < BigInt(body.afterOffset) || typeof response.hasMore !== "boolean"
        || response.records.some((record) => !object(record) || record.version !== 1 || record.bindingHash !== this.bindingHash
          || !Number.isSafeInteger(record.sequence) || Number(record.sequence) < 1 || typeof record.kind !== "string")) throw new CodexBridgeError("invalid_response");
    } else if (body.kind === "execution-exit") {
      const result = response.result;
      if (response.kind !== "execution-exit" || (result !== undefined && (!object(result) || result.executionId !== body.executionId || result.requestHash !== body.requestHash
        || !Number.isSafeInteger(result.exitCode) || Number(result.exitCode) < 0 || Number(result.exitCode) > 255
        || typeof result.resultHash !== "string" || !/^[a-f0-9]{64}$/.test(result.resultHash) || !object(result.offsets)
        || [result.offsets.stdout, result.offsets.stderr].some(value => !Number.isSafeInteger(value) || Number(value) < 0)))) throw new CodexBridgeError("invalid_response");
    } else if (body.kind === "status") {
      if (response.kind !== "status" || typeof response.runtime !== "string" || !["LIVE", "UNKNOWN"].includes(response.runtime) || response.toolsQuiescent !== false
        || !object(response.capabilities) || response.capabilities.watch !== true || response.capabilities.takeover !== false
        || (response.operations !== undefined && (!Array.isArray(response.operations) || response.operations.length > 512 || response.operations.some((item) => !operation(item))))) throw new CodexBridgeError("invalid_response");
      const observed = response.turnObservation;
      if (observed !== undefined && (!object(observed) || typeof observed.turnId !== "string" || !observed.turnId.length || observed.turnId.length > 256
        || !Array.isArray(observed.activeToolItems) || observed.activeToolItems.length > 512 || observed.activeToolItems.some(value => typeof value !== "string" || value.length > 256)
        || !Number.isSafeInteger(observed.unknownNativeRequests) || Number(observed.unknownNativeRequests) < 0
        || typeof observed.unsupportedChildThreads !== "boolean" || typeof observed.turnEnded !== "boolean"
        || (observed.terminalStopReady !== undefined && observed.terminalStopReady !== true)
        || (observed.activeChildThreads !== undefined && (!Number.isSafeInteger(observed.activeChildThreads)
          || Number(observed.activeChildThreads) < 0 || Number(observed.activeChildThreads) > 64))
        || (observed.turnEndReceiptHash !== undefined && (typeof observed.turnEndReceiptHash !== "string" || !/^[a-f0-9]{64}$/.test(observed.turnEndReceiptHash)))
        || (observed.turnEnded && observed.turnEndReceiptHash === undefined))) throw new CodexBridgeError("invalid_response");
    } else if (response.kind !== "operation" || response.toolsQuiescent !== false || !operation(response.operation)
      || response.operation.opId !== body.opId || response.operation.kind !== body.kind
      || response.operation.bodyHash !== createHash("sha256").update(canonical(command)).digest("hex")) throw new CodexBridgeError("invalid_response");
    return response;
  }

  async status(): Promise<CodexBridgeStatus> { return await this.send({ kind: "status" }) as unknown as CodexBridgeStatus; }
  async observe(afterOffset = "0", limit = 100): Promise<CodexBridgeObservation> {
    if (!cursor(afterOffset) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new CodexBridgeError("invalid_cursor");
    return await this.send({ kind: "observe", afterOffset, limit }) as unknown as CodexBridgeObservation;
  }
  private async perform(body: Exclude<CommandBody, { kind: "status" } | { kind: "observe" } | {kind:"execution-exit"}>): Promise<CodexBridgeOperation> {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(body.opId)) throw new CodexBridgeError("invalid_op_id");
    return (await this.send(body)).operation as unknown as CodexBridgeOperation;
  }
  initialize(opId: string): Promise<CodexBridgeOperation> { return this.perform({ kind: "initialize", opId }); }
  startThread(opId: string): Promise<CodexBridgeOperation> { return this.perform({ kind: "thread-start", opId }); }
  readThread(opId: string): Promise<CodexBridgeOperation> { return this.perform({ kind: "thread-read", opId }); }
  async readExecutionExit(executionId:string,requestHash:string):Promise<CodexBridgeExecutionExit|undefined> {
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(executionId) || !/^[a-f0-9]{64}$/.test(requestHash)) throw new CodexBridgeError("invalid_execution_identity");
    return (await this.send({kind:"execution-exit",executionId,requestHash})).result as CodexBridgeExecutionExit|undefined;
  }
  shutdown(opId:string,quietFence:CodexBridgeStopFence,failure?:CodexBridgeFailureStop):Promise<CodexBridgeOperation> {
    this.assertQuietFence(quietFence, !failure && quietFence?.terminalOnly === true);
    if(failure && (Object.keys(failure).sort().join()!=="hash,reason" || failure.reason!=="writer_head_fenced_handoff"
      || !/^[a-f0-9]{64}$/.test(failure.hash) || quietFence.epoch!==0)) throw new CodexBridgeError("invalid_failure_stop");
    return this.perform({kind:"shutdown",opId,quietFence,...(failure?{failure}:{})});
  }
  private assertQuietFence(quietFence:CodexBridgeQuietFence, terminal = false):void {
    const keys = terminal ? "epoch,journalCursor,nativeBirthHash,terminalOnly,threadId,turnEndReceiptHash,turnId" : "epoch,journalCursor,nativeBirthHash,threadId,turnEndReceiptHash,turnId";
    if (!quietFence || typeof quietFence !== "object" || Array.isArray(quietFence) || Object.keys(quietFence).sort().join(",") !== keys
      || !cursor(quietFence.journalCursor) || !Number.isSafeInteger(quietFence.epoch) || quietFence.epoch < 0
      || !/^[a-f0-9]{64}$/.test(quietFence.turnEndReceiptHash) || !/^[a-f0-9]{64}$/.test(quietFence.nativeBirthHash)
      || [quietFence.turnId, quietFence.threadId].some(value => typeof value !== "string" || !value.length || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value))) throw new CodexBridgeError("invalid_quiet_fence");
  }
  startTurn(opId: string, input: string, quietFence?: CodexBridgeQuietFence): Promise<CodexBridgeOperation> {
    if (typeof input !== "string" || !input.length || input.includes("\0") || Buffer.byteLength(input) > 1024 * 1024) throw new CodexBridgeError("invalid_text");
    if (quietFence !== undefined) {
      this.assertQuietFence(quietFence);
    }
    return this.perform({ kind: "turn-start", opId, input, ...(quietFence ? { quietFence } : {}) });
  }
  interruptTurn(opId: string, turnId: string): Promise<CodexBridgeOperation> {
    if (!turnId.length || turnId.includes("\0") || Buffer.byteLength(turnId) > 256) throw new CodexBridgeError("invalid_text");
    return this.perform({ kind: "turn-interrupt", opId, turnId });
  }
}
