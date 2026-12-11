import { isAxWorkerStopOwner } from "./task-execution-ownership.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { posix } from "node:path";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { AgentLog, TriggerType, Task } from "@ci-agent/shared";
import { providerResolvedFromTask } from "./provider-config.ts";
import { taskWritesToRepo } from "./worker-support/issue-plan.ts";
import { decrypt, encrypt } from "./token-cipher.ts";
import { codexControlledNativeCommand, type CodexBridgeQuietFence, type CodexBridgeStopFence } from "@ci-agent/runner/src/codex-controlled-bridge.ts";
import type { ControlledRuntimeRecord, ControlledRuntimeSnapshot } from "./task-control-types.ts";

export const MAX_TASK_CONTROL_OPERATIONS = 64;
export const MAX_TASK_CONTROL_TEXT_BYTES = 32 * 1024;
export const MAX_TASK_CONTROL_INITIAL_PROMPT_BYTES = 1024 * 1024;
export const MAX_TASK_CONTROL_INITIAL_COMMAND_BYTES = 2 * 1024 * 1024 + 1024;
const MAX_STATE_BYTES = 8 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const CURSOR = /^(0|[1-9][0-9]{0,18})$/;
export type TaskControlMode = "AUTO" | "REQUESTING" | "HUMAN" | "RETURNING" | "UNKNOWN";
type OperationKind = "takeover" | "input" | "return";
type ControlRequestKind = OperationKind | "withdraw_takeover";
type OperationPhase = "QUEUED" | "DISPATCHING" | "ACKNOWLEDGED" | "UNKNOWN" | "REJECTED";

/** Trusted executor snapshot, frozen before the original model input. It
 * authorizes observing an existing writer, never a new command or a report. */
export interface TaskControlAxMrWriteScope {
  kind: "ax-mr-writer";
  trigger: TriggerType;
  projectId: number;
  mergeRequestIid: number;
  headSha: string;
  generation: number;
  sourceProjectId: number;
  sourceBranch: string;
  targetBranch: string;
}

/** These launch facts come from the trusted executor, never from a CLI request. */
export interface TaskControlLaunch {
  taskId: string;
  userId: number;
  credentialId: string;
  provider: "default" | "copilot" | "custom";
  model: string;
  modelProvider: string;
  cwd: string;
  /** Docker host workspace; constructed only by the trusted executor. */
  sourceWorkspacePath?: string;
  home: string;
  executableHash: string;
  backend: "docker" | "ax";
  route: { name: string; atespace?: string };
  initialExecutionId: string;
  initialRequestHash: string;
  writeScope?: TaskControlAxMrWriteScope;
}

export interface TaskControlNative {
  processId: string;
  pid: number;
  birthTime: string;
  threadId: string;
  model: string;
  modelProvider: string;
  cwd: string;
  executableHash: string;
}

type CompletionEvidence = { quiescenceHash: string; terminalStopCursor?: never } | { terminalStopCursor: string; quiescenceHash?: never };
type TaskControlCompletion = { turnId: string; epoch: number; endReceiptHash: string; logCursor: string } & CompletionEvidence;

export interface TaskControlTurn {
  id: string;
  epoch: number;
  kind: "AUTO" | "HUMAN";
  startReceiptHash: string;
  status: "running" | "completed" | "interrupted" | "failed";
  endReceiptHash?: string;
  quiescence?: TaskControlQuiescence;
}

/** A turn/completed event alone cannot produce this receipt. The executor must
 * separately prove that the exact runtime and all its tool writers are quiet. */
export interface TaskControlQuiescence {
  kind: "codex_bridge_tools_quiescent";
  nativeHash: string;
  executionId: string;
  requestHash: string;
  turnId: string;
  epoch: number;
  turnEndReceiptHash: string;
  journalCursor: string;
  evidenceHash: string;
}

export interface TaskControlOperation {
  opId: string;
  kind: OperationKind;
  payloadHash: string;
  epoch: number;
  userId: number;
  connectionId: string;
  encryptedBody: string;
  bridgeInterruptOpId: string;
  bridgeTurnStartOpId: string;
  bridgeInterruptBodyHash?: string;
  bridgeTurnStartBodyHash?: string;
  /** Exact prior quiet observation authorized for this one native send. */
  bridgeTurnStartQuietFence?: CodexBridgeQuietFence;
  dispatch: "interrupt" | "turn_start";
  expectedTurnId?: string;
  phase: OperationPhase;
  interruptReceiptHash?: string;
  /** An already-ended receipt proves no native interrupt was sent. */
  interruptOutcome?: "native_ack" | "already_ended";
  startReceiptHash?: string;
  turnId?: string;
  rejection?: { reason: "original_auto_head_advanced"; priorPhase: "QUEUED" | "ACKNOWLEDGED"; proof: TaskControlWriterHeadProof }
    | { reason: "withdrawn_by_requester"; priorPhase: "QUEUED" | "ACKNOWLEDGED"; endReceiptHash: string };
}

/** Trusted Worker-only canonical result proof; no credentials or Git output. */
export interface TaskControlWriterHeadProof {
  version: 1; taskId: string; runOwner: string; stateHash: string; bindingHash: string;
  generation: number; finalHeadSha: string; attributionHash: string; quietHash: string; hash: string;
}

export interface TaskControlTokenTotals {
  inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number;
  outputTokens: number; reasoningOutputTokens: number; totalTokens: number;
}
export interface TaskControlUsageSample {
  turnId: string; epoch: number; eventId: string; journalSequence: number; model: string;
  /** Raw native tokenUsage.total, never tokenUsage.last or a guessed turn sum. */
  threadTotal: TaskControlTokenTotals;
}
export interface TaskControlUsageTurn {
  turnId: string; epoch: number; mode: "AUTO" | "HUMAN"; totals: TaskControlTokenTotals; events: number;
}
export interface TaskControlUsageBaseline { kind: "fresh_thread_zero"; receiptHash: string }
export interface TaskControlInitialTurn {
  opId: string; bodyHash: string; promptHash: string; promptBytes: number; encryptedPrompt: string;
  native: TaskControlNative; freshThreadReceiptHash: string;
  phase: "PLANNED" | "DISPATCHING" | "UNKNOWN" | "ACKNOWLEDGED";
  turnId?: string; receiptHash?: string;
}
export interface TaskControlInitialTurnInput { native: TaskControlNative; freshThreadReceiptHash: string; prompt: string }
export interface TaskControlInitialTurnAcknowledgement {
  native: TaskControlNative; bridgeOpId: string; bridgeBodyHash: string; turnId: string; receiptHash: string;
}
export interface TaskControlInitialTurnDispatch { bridgeOpId: string; bridgeBodyHash: string; text: string; native: TaskControlNative }
const TOKEN_FIELDS = ["inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"] as const;
const zeroTokens = (): TaskControlTokenTotals => ({ inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 });

export interface TaskControlState {
  version: 1;
  taskId: string;
  revision: number;
  epoch: number;
  mode: TaskControlMode;
  launch: TaskControlLaunch;
  bindingHash: string;
  taskBindingHash: string;
  native?: TaskControlNative;
  nativeLaunchReceipt?: { initialTurnId: string; receiptHash: string };
  controller?: { userId: number; connectionId: string };
  activeTurn?: TaskControlTurn;
  pendingOpId?: string;
  operations: TaskControlOperation[];
  /** Private, encrypted first AUTO input; independent of human control epochs. */
  initial?: TaskControlInitialTurn;
  /** Docker only. The AX adapter keeps its own existing checkpoint CAS. */
  runtime?: ControlledRuntimeSnapshot;
  usage?: {
    nativeHash: string; baselineReceiptHash: string; threadTotal: TaskControlTokenTotals; lastSequence: number;
    receipts: { eventId: string; bodyHash: string; sequence: number }[];
    turns: TaskControlUsageTurn[];
  };
  journal?: {
    offset: string; lastSequence: number; lastLogCursor: string;
    batches: { afterOffset: string; nextOffset: string; afterSequence: number; nextSequence: number; batchHash: string }[];
    turnLogs: { turnId: string; epoch: number; count: number; firstCursor: string; lastCursor: string }[];
  };
  completion?: TaskControlCompletion & { usageHash?: string };
  failure?: { reason: "writer_head_fenced_handoff"; opId: string; turnId: string; epoch: number;
    endReceiptHash: string; quiescenceHash: string; proofHash: string; logCursor: string; usageHash?: string };
}

export class TaskControlError extends Error {
  constructor(public readonly code: string) { super(`Task control: ${code}`); }
}
function fail(code: string): never { throw new TaskControlError(code); }
function id(value: string): void { if (typeof value !== "string" || !value || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) fail("invalid_identity"); }
function integer(value: number): void { if (!Number.isSafeInteger(value) || value < 0) fail("invalid_counter"); }
function digest(value: string): void { if (!SHA256.test(value)) fail("invalid_receipt_hash"); }
function cursor(value: string): void { if (!CURSOR.test(value) || BigInt(value) > 9_223_372_036_854_775_807n) fail("invalid_cursor"); }
function tokenTotals(value: TaskControlTokenTotals): void {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== TOKEN_FIELDS.length) fail("usage_sample_invalid");
  for (const field of TOKEN_FIELDS) integer(value[field]);
  // Codex's fill_to_context_window can fabricate a total with every actual
  // model counter zero. Such estimates cannot prove a model request occurred.
  if (value.totalTokens > 0 && !value.inputTokens && !value.outputTokens && !value.cacheWriteInputTokens && !value.reasoningOutputTokens) fail("usage_outcome_unconfirmed");
  // An estimate may survive until a later real call adds nonzero counters.
  // Accept only confirmed input/output totals, without inferring the gap.
  if (value.totalTokens !== value.inputTokens + value.outputTokens) fail("usage_outcome_unconfirmed");
}
function addTokens(left: TaskControlTokenTotals, right: TaskControlTokenTotals): TaskControlTokenTotals {
  const total = zeroTokens();
  for (const field of TOKEN_FIELDS) { total[field] = left[field] + right[field]; integer(total[field]); }
  return total;
}

/** Stable payload hashing makes key order irrelevant. Unsupported values fail
 * closed instead of disappearing during JSON serialisation. */
export function taskControlHash(value: unknown): string {
  function canonical(input: unknown): string {
    if (input === null || typeof input === "boolean" || typeof input === "string") return JSON.stringify(input);
    if (typeof input === "number" && Number.isFinite(input)) return JSON.stringify(input);
    if (Array.isArray(input)) return `[${input.map(canonical).join(",")}]`;
    if (input && typeof input === "object" && Object.getPrototypeOf(input) === Object.prototype) {
      return `{${Object.keys(input).sort().map(key => `${JSON.stringify(key)}:${canonical((input as Record<string, unknown>)[key])}`).join(",")}}`;
    }
    return fail("invalid_hash_payload");
  }
  return createHash("sha256").update(canonical(value)).digest("hex");
}

/** The private bridge hashes only its native launch binding, not the larger
 * TaskControl authority/route envelope. Keep the exact protocol fields. */
export function taskControlBridgeBindingHash(launch: TaskControlLaunch): string {
  return taskControlHash({ taskId: launch.taskId, userId: launch.userId, credentialId: launch.credentialId, provider: launch.provider,
    modelProvider: launch.modelProvider, model: launch.model, cwd: launch.cwd, home: launch.home });
}

function validateLaunch(launch: TaskControlLaunch): void {
  for (const value of [launch.taskId, launch.credentialId, launch.model, launch.modelProvider, launch.initialExecutionId, launch.route?.name]) id(value);
  if (!Number.isSafeInteger(launch.userId) || launch.userId < 1 || !["default", "copilot", "custom"].includes(launch.provider) || !["docker", "ax"].includes(launch.backend)) fail("invalid_launch");
  for (const value of [launch.cwd, launch.home, ...(launch.sourceWorkspacePath === undefined ? [] : [launch.sourceWorkspacePath])]) if (typeof value !== "string" || value === "/" || value.length > 4096 || !value.startsWith("/") || value.endsWith("/") || posix.normalize(value) !== value || /[\u0000-\u001f\u007f]/u.test(value)) fail("invalid_launch_path");
  if (launch.backend === "ax" && launch.sourceWorkspacePath !== undefined && launch.sourceWorkspacePath !== launch.cwd) fail("invalid_launch_source_workspace");
  if (launch.cwd === launch.home || launch.cwd.startsWith(`${launch.home}/`) || launch.home.startsWith(`${launch.cwd}/`)) fail("private_home_required");
  if (launch.backend === "ax") id(launch.route.atespace!);
  else if (launch.route.atespace !== undefined) fail("invalid_launch_route");
  digest(launch.executableHash); digest(launch.initialRequestHash);
  const scope = launch.writeScope;
  if (scope !== undefined && (!scope || launch.backend !== "ax" || !isDeepStrictEqual(Object.keys(scope).sort(), ["kind", "trigger", "projectId", "mergeRequestIid", "headSha", "generation", "sourceProjectId", "sourceBranch", "targetBranch"].sort())
    || scope.kind !== "ax-mr-writer" || !writableTrigger(scope.trigger) || !Number.isSafeInteger(scope.projectId) || scope.projectId < 1
    || !Number.isSafeInteger(scope.mergeRequestIid) || scope.mergeRequestIid < 1 || !/^[a-f0-9]{40}$/.test(scope.headSha)
    || !Number.isSafeInteger(scope.generation) || scope.generation < 0 || !Number.isSafeInteger(scope.sourceProjectId) || scope.sourceProjectId < 1)) fail("invalid_launch_write_scope");
  if (scope) { id(scope.sourceBranch); id(scope.targetBranch); }
}

function writableTrigger(trigger: unknown): trigger is TriggerType {
  try { return typeof trigger === "string" && taskWritesToRepo({ trigger: trigger as TriggerType }); }
  catch { return false; }
}

function validateNative(launch: TaskControlLaunch, native: TaskControlNative): void {
  for (const value of [native.processId, native.birthTime, native.threadId]) id(value);
  if (!Number.isSafeInteger(native.pid) || native.pid < 1 || native.model !== launch.model || native.modelProvider !== launch.modelProvider || native.cwd !== launch.cwd || native.executableHash !== launch.executableHash) fail("native_binding_changed");
}

/** Inert native startup notifications allowed before the first controlled turn. */
export function isBootstrapNotification(message: unknown, threadId: string): boolean {
  const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  const shape = (value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> =>
    object(value) && Object.keys(value).every(key => [...required, ...optional].includes(key)) && required.every(key => Object.hasOwn(value, key));
  const text = (value: unknown): value is string => typeof value === "string" && Buffer.byteLength(value) <= 65536 && !value.includes("\0");
  const nullableText = (value: unknown) => value === null || text(value);
  const position = (value: unknown): value is { line: number; column: number } => shape(value, ["line", "column"])
    && Number.isSafeInteger(value.line) && (value.line as number) >= 1 && Number.isSafeInteger(value.column) && (value.column as number) >= 1;
  if (!object(message)) return false;
  // The daemon already checks thread/started against the original thread
  // intent, model/provider and cwd. Preserve its existing startup contract.
  if (message.method === "thread/started") return true;
  // Codex 0.164 stamps every notification with a top-level emittedAtMs.
  if (!shape(message, ["method", "params"], ["jsonrpc", "emittedAtMs"]) || message.jsonrpc !== undefined && message.jsonrpc !== "2.0"
    || message.emittedAtMs !== undefined && !(Number.isSafeInteger(message.emittedAtMs) && (message.emittedAtMs as number) >= 0)) return false;
  const params = message.params;
  switch (message.method) {
    case "remoteControl/status/changed":
      // A connected/connecting remote control path is not inert startup.
      return shape(params, ["status", "serverName", "installationId", "environmentId"])
        && params.status === "disabled" && text(params.serverName) && text(params.installationId) && nullableText(params.environmentId);
    case "account/updated":
      return shape(params, ["authMode", "planType"])
        && (params.authMode === null || ["apikey", "chatgpt", "chatgptAuthTokens", "headers", "agentIdentity", "personalAccessToken", "bedrockApiKey", "bedrockAccessKeys"].includes(params.authMode as string))
        && (params.planType === null || ["free", "go", "plus", "pro", "prolite", "promax", "team", "self_serve_business_prolite", "self_serve_business_usage_based", "business", "ent26",
          "enterprise_cbp_automation", "enterprise_cbp_usage_based", "enterprise", "edu", "edu_plus", "edu_pro", "unknown"].includes(params.planType as string));
    case "mcpServer/startupStatus/updated":
      return shape(params, ["threadId", "name", "status", "error", "failureReason"])
        && (params.threadId === null || params.threadId === threadId) && text(params.name)
        && ["starting", "ready", "failed", "cancelled"].includes(params.status as string) && nullableText(params.error)
        && (params.failureReason === null || params.failureReason === "reauthenticationRequired");
    case "configWarning": {
      if (!shape(params, ["summary", "details"], ["path", "range"]) || !text(params.summary) || !nullableText(params.details)
        || Object.hasOwn(params, "path") && !text(params.path)) return false;
      if (!Object.hasOwn(params, "range")) return true;
      const range = params.range;
      return shape(range, ["start", "end"]) && position(range.start) && position(range.end)
        && (range.end.line > range.start.line || range.end.line === range.start.line && range.end.column >= range.start.column);
    }
    default: return false;
  }
}

/** Durable JSON validation is independent of the caller's transition closure.
 * These immutable identities originate in the model-before runtime census. */
function assertRuntimeIsolation(record: ControlledRuntimeRecord, launch: TaskControlLaunch): void {
  const policy = record.plan.isolationPolicy;
  const fields = (value: unknown, allowed: readonly string[]) => !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => allowed.includes(key));
  const hash = (value: unknown) => typeof value === "string" && SHA256.test(value);
  const command = (value: unknown): value is readonly string[] => Array.isArray(value) && value.length > 0 && value.length <= 32
    && value.every(arg => typeof arg === "string" && arg.length > 0 && !/[\x00-\x1f\x7f]/.test(arg)) && Buffer.byteLength(JSON.stringify(value)) <= 4096;
  const anchor = (value: readonly string[]) => isDeepStrictEqual(value, ["sleep", "infinity"]) || isDeepStrictEqual(value, ["/usr/bin/sleep", "infinity"]);
  // AX keeps its dedicated Guest alive with the image's own Node binary; the
  // runtime factory accepts exactly this anchor bound to the node pin.
  const axNodeAnchor = (value: { command: readonly string[]; executableHash: unknown }) => launch.backend === "ax"
    && isDeepStrictEqual(value.command, ["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"]) && value.executableHash === policy.nodeExecutableHash;
  if (!policy || !fields(policy, ["kind", "receiptHash", "pid1", "anchor", "nodeExecutableHash", "codeModeHostExecutableHash"]) || policy.kind !== "exclusive-linux-pid-namespace" || !hash(policy.receiptHash) || !hash(policy.nodeExecutableHash)
    || (policy.codeModeHostExecutableHash !== undefined && (launch.backend !== "ax" || !hash(policy.codeModeHostExecutableHash)))
    || !fields(policy.pid1, ["role", "command", "executableHash"]) || !command(policy.pid1.command) || !hash(policy.pid1.executableHash) || policy.pid1.role !== (launch.backend === "docker" ? "anchor" : "guest")
    || (launch.backend === "docker" && (policy.receiptHash !== record.plan.docker?.isolationReceiptHash || !anchor(policy.pid1.command) || policy.anchor))
    || (policy.anchor && (!fields(policy.anchor, ["command", "executableHash"]) || !command(policy.anchor.command)
      || !(anchor(policy.anchor.command) || axNodeAnchor(policy.anchor)) || !hash(policy.anchor.executableHash)))) fail("invalid_runtime_isolation_policy");
  const roles = record.isolationRoles;
  if (!roles) { if (record.executionWrapper) fail("invalid_runtime_isolation_roles"); return; }
  for (const stage of ["initialize", "threadStart"] as const) {
    const value = record[stage], intent = record.plan.bootstrap?.[stage], kind = stage === "initialize" ? "initialize" : "thread-start";
    if (!intent || !/^[a-zA-Z0-9_-]{1,64}$/.test(intent.opId)
      || intent.bodyHash !== taskControlHash({ version: 1, bindingHash: taskControlBridgeBindingHash(launch), kind, opId: intent.opId })
      || value?.state !== "ACKNOWLEDGED" || value.receipt?.state !== "ACKNOWLEDGED" || value.receipt.opId !== intent.opId
      || value.receipt.bodyHash !== intent.bodyHash || value.receipt.kind !== kind) fail("invalid_runtime_bootstrap");
  }
  if (!record.frozen || !["running", "exited"].includes(record.phase) || !fields(roles, ["isolation", "pid1", "anchor", "native", "daemon", "executionWrapper", "censusReceiptHash", "bootstrapJournalOffset"])
    || !fields(roles.isolation, ["kind", "pidNamespace", "bootId", "receiptHash"]) || roles.isolation.kind !== policy.kind
    || roles.isolation.receiptHash !== policy.receiptHash || !/^pid:\[[0-9]+\]$/.test(roles.isolation.pidNamespace)
    || typeof roles.isolation.bootId !== "string" || !/^[a-f0-9-]{36}$/.test(roles.isolation.bootId) || !hash(roles.censusReceiptHash)
    || typeof roles.bootstrapJournalOffset !== "string" || !CURSOR.test(roles.bootstrapJournalOffset) || BigInt(roles.bootstrapJournalOffset) <= 0n
    || BigInt(roles.bootstrapJournalOffset) > 9_223_372_036_854_775_807n || !fields(roles.pid1, ["role", "reference"]) || roles.pid1?.role !== policy.pid1.role || roles.pid1.reference?.pid !== 1
    || !!roles.anchor !== !!policy.anchor || !isDeepStrictEqual(record.executionWrapper, roles.executionWrapper)) fail("invalid_runtime_isolation_roles");
  const expected = [
    { ref: roles.pid1.reference, command: policy.pid1.command, exe: policy.pid1.executableHash },
    { ref: roles.native, command: codexControlledNativeCommand(record.plan.bridgeLaunch.executable, record.plan.pins.bridgeModuleHash), exe: launch.executableHash },
    { ref: roles.daemon, command: ["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "daemon", "--root", record.plan.root], exe: policy.nodeExecutableHash },
    { ref: roles.executionWrapper, command: ["node", "/opt/ci-agent/ax-execute.mjs", record.plan.execution.requestPath, record.plan.execution.directory, record.plan.execution.requestHash], exe: policy.nodeExecutableHash },
    ...(policy.anchor ? [{ ref: roles.anchor!, command: policy.anchor.command, exe: policy.anchor.executableHash }] : []),
  ];
  if (new Set(expected.map(value => value.ref?.pid)).size !== expected.length) fail("invalid_runtime_isolation_roles");
  for (const { ref, command, exe } of expected) {
    if (!ref || !fields(ref, ["pid", "birth", "commandHash", "cmdlineHash", "executableHash", ...(ref === roles.executionWrapper ? ["launchReceiptHash", "execution"] : [])])
      || !Number.isSafeInteger(ref.pid) || ref.pid < 1 || !fields(ref.birth, ["platform", "pid", "startTicks", "bootId"]) || ref.birth?.platform !== "linux" || ref.birth.pid !== ref.pid
      || typeof ref.birth.startTicks !== "string" || !/^[1-9][0-9]*$/.test(ref.birth.startTicks) || ref.birth.bootId !== roles.isolation.bootId
      || ref.commandHash !== taskControlHash(command) || !hash(ref.cmdlineHash) || ref.executableHash !== exe) fail("invalid_runtime_isolation_roles");
  }
  if (!isDeepStrictEqual(roles.native.birth, record.frozen.nativeBirth) || roles.native.pid !== record.frozen.native.pid
    || record.frozen.native.birthTime !== taskControlHash(roles.native.birth) || !isDeepStrictEqual(roles.daemon.birth, record.frozen.daemonBirth)
    || roles.executionWrapper.launchReceiptHash !== taskControlHash({ backend: launch.backend, processId: record.processId, ownerPid: record.ownerPid, execution: record.plan.execution, pins: record.plan.pins })
    || !isDeepStrictEqual(roles.executionWrapper.execution, { requestPath: record.plan.execution.requestPath, directory: record.plan.execution.directory, requestHash: record.plan.execution.requestHash })
    || (launch.backend === "ax" && roles.executionWrapper.pid !== record.ownerPid)) fail("invalid_runtime_isolation_roles");
}

function assertRuntimeShutdown(record: ControlledRuntimeRecord, launch: TaskControlLaunch): void {
  const stop = record.shutdown;
  if (!stop) { if (record.phase === "exited") fail("runtime_shutdown_receipt_required"); return; }
  if (!record.frozen || !record.isolationRoles || !["running", "exited"].includes(record.phase)
    || !isDeepStrictEqual(Object.keys(stop).sort(), ["opId", "bodyHash", "completionHash", "quietFence", "state", ...(stop.receipt ? ["receipt"] : [])].sort())
    || !["DISPATCHING", "UNKNOWN", "CONFIRMED"].includes(stop.state)) fail("invalid_runtime_shutdown");
  digest(stop.opId); digest(stop.bodyHash); digest(stop.completionHash!);
  const fence = stop.quietFence;
  if (!fence || !isDeepStrictEqual(Object.keys(fence).sort(), ["journalCursor", "turnEndReceiptHash", "turnId", "epoch", "threadId", "nativeBirthHash"].sort())) fail("invalid_runtime_shutdown");
  cursor(fence.journalCursor); digest(fence.turnEndReceiptHash); id(fence.turnId); integer(fence.epoch); id(fence.threadId); digest(fence.nativeBirthHash);
  const opId = taskControlHash({ kind: "shutdown", taskId: launch.taskId, executionId: record.plan.execution.executionId,
    requestHash: record.plan.execution.requestHash, completionHash: stop.completionHash, quietFence: fence });
  if (fence.threadId !== record.frozen.native.threadId || fence.nativeBirthHash !== record.frozen.native.birthTime || stop.opId !== opId
    || stop.bodyHash !== taskControlHash({ version: 1, bindingHash: taskControlBridgeBindingHash(launch), kind: "shutdown", opId, quietFence: fence })) fail("invalid_runtime_shutdown");
  if (stop.state !== "CONFIRMED") { if (stop.receipt || record.phase === "exited") fail("invalid_runtime_shutdown"); return; }
  const receipt = stop.receipt, owner = receipt?.owner;
  if (record.phase !== "exited" || !receipt || !owner
    || !isDeepStrictEqual(Object.keys(receipt).sort(), ["nativeExitHash", "acknowledgementHash", "journalCursor", "postCensusHash", "owner"].sort())
    || !isDeepStrictEqual(Object.keys(owner).sort(), ["processId", "executionId", "requestHash", "exitCode", "resultHash", "offsets"].sort())
    || owner.processId !== record.processId || owner.executionId !== record.plan.execution.executionId || owner.requestHash !== record.plan.execution.requestHash
    || owner.exitCode !== 0 || !owner.offsets || !isDeepStrictEqual(Object.keys(owner.offsets).sort(), ["stdout", "stderr"].sort())) fail("invalid_runtime_shutdown_receipt");
  for (const value of [receipt.nativeExitHash, receipt.acknowledgementHash, receipt.postCensusHash, owner.resultHash]) digest(value);
  cursor(receipt.journalCursor); integer(owner.offsets.stdout); integer(owner.offsets.stderr);
  if (BigInt(receipt.journalCursor) <= BigInt(fence.journalCursor)) fail("invalid_runtime_shutdown_receipt");
}

function assertRuntimeSnapshot(snapshot: ControlledRuntimeSnapshot, launch: TaskControlLaunch): void {
  const record = snapshot?.record, plan = record?.plan;
  if (!snapshot || !record || !plan || Buffer.byteLength(JSON.stringify(record)) > 64 * 1024 || record.version !== 1 || plan.version !== 1
    || launch.backend !== "docker" || !isDeepStrictEqual(plan.launch, launch) || !["prepared", "starting", "running", "unconfirmed", "exited"].includes(record.phase)
    || (["running", "exited"].includes(record.phase) && !record.processId)) fail("invalid_runtime_record");
  integer(snapshot.revision); taskControlHash(record);
  if (record.processId !== undefined) id(record.processId);
  if (record.ownerPid !== undefined && (!Number.isSafeInteger(record.ownerPid) || record.ownerPid < 1)) fail("invalid_runtime_record");
  if (!plan.docker || plan.docker.containerId !== launch.route.name || !SHA256.test(plan.docker.containerId) || !/^sha256:[a-f0-9]{64}$/.test(plan.docker.imageId)
    || !plan.docker.labels || typeof plan.docker.labels !== "object" || Array.isArray(plan.docker.labels) || !Object.keys(plan.docker.labels).length || Object.entries(plan.docker.labels).some(([key, value]) => !key || typeof value !== "string" || !value)
    || plan.execution?.executionId !== launch.initialExecutionId || plan.execution.requestHash !== launch.initialRequestHash
    || plan.execution.task?.name !== "controlled-docker" || plan.execution.task.atespace !== "docker") fail("runtime_backend_binding_changed");
  digest(plan.docker.isolationReceiptHash);
  assertRuntimeIsolation(record, launch);
  if (!plan.pins || Object.keys(plan.pins).length !== (plan.pins.gitProof?5:4) || ![plan.pins.bridgeModuleHash, plan.pins.censusModuleHash, plan.pins.executeModuleHash, plan.pins.environmentModuleHash].every(value => typeof value === "string" && SHA256.test(value))
    || plan.pins.gitProof && (Object.keys(plan.pins.gitProof).sort().join() !== "gitExecutableHash,workspaceModuleHash" || !Object.values(plan.pins.gitProof).every(value => typeof value === "string" && SHA256.test(value)))) fail("invalid_runtime_pins");
  const binding = { taskId: launch.taskId, userId: launch.userId, credentialId: launch.credentialId, provider: launch.provider,
    model: launch.model, modelProvider: launch.modelProvider, cwd: launch.cwd, home: launch.home };
  if (!isDeepStrictEqual(plan.bridgeLaunch?.binding, binding) || plan.bridgeLaunch.version !== 1 || plan.bridgeLaunch.executableSha256 !== launch.executableHash
    || plan.root !== `${plan.execution.directory}/private/bridge`) fail("runtime_launch_binding_changed");
  for (const stage of ["initialize", "threadStart"] as const) {
    const intent = plan.bootstrap?.[stage], value = record[stage], kind = stage === "initialize" ? "initialize" : "thread-start";
    if (!intent || !/^[a-zA-Z0-9_-]{1,64}$/.test(intent.opId) || intent.bodyHash !== taskControlHash({ version: 1, bindingHash: taskControlBridgeBindingHash(launch), kind, opId: intent.opId })
      || !value || !["PLANNED", "DISPATCHING", "ACKNOWLEDGED", "REJECTED", "UNKNOWN"].includes(value.state)
      || (value.receipt && (value.receipt.opId !== intent.opId || value.receipt.bodyHash !== intent.bodyHash || value.receipt.kind !== kind || value.receipt.state !== value.state))) fail("invalid_runtime_bootstrap");
  }
  if (record.frozen) {
    validateNative(launch, record.frozen.native); digest(record.frozen.threadStartReceiptHash);
    if (!["running", "exited"].includes(record.phase) || record.frozen.freshThread !== true || record.initialize.state !== "ACKNOWLEDGED" || record.threadStart.state !== "ACKNOWLEDGED") fail("invalid_runtime_frozen_native");
  }
  assertRuntimeShutdown(record, launch);
}

function assertPristineRuntimeInstall(state: TaskControlState): void {
  if (state.mode !== "AUTO" || state.epoch !== 0 || state.native || state.nativeLaunchReceipt || state.activeTurn || state.controller || state.pendingOpId
    || state.completion || state.operations.length || state.journal || state.usage || state.initial) fail("runtime_install_requires_pristine_control");
}

type RuntimeTransitionValidator = (previous: ControlledRuntimeRecord | undefined, next: ControlledRuntimeRecord) => void;
function nextRuntimeSnapshot(previous: ControlledRuntimeSnapshot | undefined, expectedRevision: number | undefined, record: ControlledRuntimeRecord, assertTransition: RuntimeTransitionValidator): ControlledRuntimeSnapshot {
  if (expectedRevision !== undefined) integer(expectedRevision);
  if (previous?.revision !== expectedRevision) fail("runtime_cas_rejected");
  if (!previous && (record.phase !== "prepared" || record.processId !== undefined || record.ownerPid !== undefined || record.frozen || record.executionWrapper || record.isolationRoles
    || record.shutdown || record.initialize.state !== "PLANNED" || record.threadStart.state !== "PLANNED" || record.initialize.receipt || record.threadStart.receipt)) fail("initial_runtime_intent_required");
  if (previous && !isDeepStrictEqual(previous.record.plan, record.plan)) fail("runtime_plan_already_frozen");
  if (previous?.record.isolationRoles && (!isDeepStrictEqual(previous.record.isolationRoles, record.isolationRoles)
    || !isDeepStrictEqual(previous.record.executionWrapper, record.executionWrapper))) fail("runtime_isolation_roles_already_frozen");
  if (previous?.record.shutdown) {
    const before = previous.record.shutdown, after = record.shutdown;
    if (!after || before.opId !== after.opId || before.bodyHash !== after.bodyHash || before.completionHash !== after.completionHash
      || !isDeepStrictEqual(before.quietFence, after.quietFence) || (before.state === "CONFIRMED" && !isDeepStrictEqual(before, after))
      || (before.state === "UNKNOWN" && after.state === "DISPATCHING")) fail("runtime_shutdown_already_frozen");
  } else if (record.shutdown && record.shutdown.state !== "DISPATCHING") fail("runtime_shutdown_intent_required");
  if (typeof assertTransition !== "function") fail("runtime_transition_validator_required");
  // The trusted adapter supplies a pure synchronous validator, never runner I/O.
  const result = assertTransition(previous && structuredClone(previous.record), structuredClone(record));
  if (result !== undefined) fail("synchronous_runtime_validation_required");
  const snapshot = { revision: (previous?.revision ?? -1) + 1, record: structuredClone(record) };
  assertRuntimeSnapshot(snapshot, record.plan.launch);
  return snapshot;
}

export function createTaskControl(launch: TaskControlLaunch, taskBindingHash: string): TaskControlState {
  validateLaunch(launch); digest(taskBindingHash);
  return { version: 1, taskId: launch.taskId, revision: 0, epoch: 0, mode: "AUTO", launch: structuredClone(launch), bindingHash: taskControlHash(launch), taskBindingHash, operations: [] };
}

function initialOperationId(state: TaskControlState): string {
  return taskControlHash({ taskId: state.taskId, bindingHash: state.bindingHash, taskBindingHash: state.taskBindingHash,
    executionId: state.launch.initialExecutionId, requestHash: state.launch.initialRequestHash, stage: "initial-auto-turn" });
}
function initialCommand(state: TaskControlState, prompt: string) {
  return { version: 1, bindingHash: taskControlBridgeBindingHash(state.launch), kind: "turn-start", opId: initialOperationId(state), input: prompt };
}
function initialPrompt(state: TaskControlState, prompt: string): { promptHash: string; promptBytes: number; bodyHash: string } {
  if (typeof prompt !== "string" || !/\S/u.test(prompt) || prompt.includes("\0") || Buffer.from(prompt).toString("utf8") !== prompt) fail("invalid_initial_prompt");
  const promptBytes = Buffer.byteLength(prompt);
  if (promptBytes > MAX_TASK_CONTROL_INITIAL_PROMPT_BYTES || Buffer.byteLength(JSON.stringify(initialCommand(state, prompt))) + 1 > MAX_TASK_CONTROL_INITIAL_COMMAND_BYTES) fail("initial_prompt_budget_exceeded");
  return { promptBytes, promptHash: createHash("sha256").update(prompt).digest("hex"), bodyHash: taskControlHash(initialCommand(state, prompt)) };
}
function assertInitialFrozen(state: TaskControlState, native: TaskControlNative, receiptHash: string): void {
  validateNative(state.launch, native); digest(receiptHash);
  if (state.runtime && (!state.runtime.record.frozen || !state.runtime.record.isolationRoles || !isDeepStrictEqual(state.runtime.record.frozen.native, native)
    || state.runtime.record.frozen.threadStartReceiptHash !== receiptHash)) fail("initial_fresh_thread_required");
}
function assertInitialPrebind(state: TaskControlState): void {
  if (state.epoch !== 0 || state.native || state.nativeLaunchReceipt || state.activeTurn || state.controller || state.pendingOpId
    || state.operations.length || state.journal || state.usage || state.completion) fail("initial_pristine_control_required");
}
function decodeInitialPrompt(state: TaskControlState, key: Buffer | undefined): string {
  const initial = state.initial!;
  let body: { version?: unknown; taskId?: unknown; bindingHash?: unknown; opId?: unknown; prompt?: unknown };
  try { body = JSON.parse(decrypt(initial.encryptedPrompt, key)); }
  catch (error) {
    // Missing encryption configuration must retain its actionable operator error.
    if (!key) throw error;
    fail("initial_ciphertext_invalid");
  }
  if (!body || typeof body !== "object" || !isDeepStrictEqual(Object.keys(body).sort(), ["bindingHash", "opId", "prompt", "taskId", "version"].sort())
    || body.version !== 1 || body.taskId !== state.taskId || body.bindingHash !== state.bindingHash || body.opId !== initial.opId || typeof body.prompt !== "string") fail("initial_ciphertext_binding_changed");
  const checked = initialPrompt(state, body.prompt);
  if (checked.promptHash !== initial.promptHash || checked.promptBytes !== initial.promptBytes || checked.bodyHash !== initial.bodyHash) fail("initial_ciphertext_binding_changed");
  return body.prompt;
}

/** Only the trusted executor supplies a fresh-thread receipt. The DB adapter
 * additionally checks it against the persisted Docker/AX runtime under lock. */
export function registerTaskControlInitialTurn(previous: TaskControlState, input: TaskControlInitialTurnInput, key: Buffer | undefined): TaskControlState {
  assertState(previous); assertInitialFrozen(previous, input.native, input.freshThreadReceiptHash);
  const checked = initialPrompt(previous, input.prompt);
  if (previous.initial) {
    if (!isDeepStrictEqual(previous.initial.native, input.native) || previous.initial.freshThreadReceiptHash !== input.freshThreadReceiptHash
      || previous.initial.promptHash !== checked.promptHash || previous.initial.promptBytes !== checked.promptBytes || previous.initial.bodyHash !== checked.bodyHash) fail("initial_intent_already_frozen");
    if (decodeInitialPrompt(previous, key) !== input.prompt) fail("initial_intent_already_frozen");
    return previous;
  }
  assertInitialPrebind(previous);
  if (previous.mode !== "AUTO") fail("initial_pristine_control_required");
  const state = structuredClone(previous), opId = initialOperationId(state);
  state.initial = { opId, ...checked, native: structuredClone(input.native), freshThreadReceiptHash: input.freshThreadReceiptHash, phase: "PLANNED",
    encryptedPrompt: encrypt(JSON.stringify({ version: 1, taskId: state.taskId, bindingHash: state.bindingHash, opId, prompt: input.prompt }), key) };
  return changed(state);
}

/** The returned plaintext is an ephemeral dispatch value. A committed claim
 * never becomes PLANNED again, including after a lost commit acknowledgement. */
export function claimTaskControlInitialTurn(previous: TaskControlState, key: Buffer | undefined): { state: TaskControlState; command: TaskControlInitialTurnDispatch } {
  assertState(previous);
  if (!previous.initial) fail("initial_intent_required");
  if (previous.initial.phase !== "PLANNED") fail("initial_dispatch_already_claimed");
  const text = decodeInitialPrompt(previous, key), state = structuredClone(previous);
  state.initial!.phase = "DISPATCHING";
  return { state: changed(state), command: { bridgeOpId: state.initial!.opId, bridgeBodyHash: state.initial!.bodyHash, text, native: structuredClone(state.initial!.native) } };
}

export function markTaskControlInitialTurnUnknown(previous: TaskControlState): TaskControlState {
  assertState(previous);
  if (!previous.initial) fail("initial_intent_required");
  if (previous.initial.phase === "UNKNOWN") return previous;
  if (previous.initial.phase !== "DISPATCHING") fail("initial_dispatch_not_claimed");
  const state = structuredClone(previous); state.initial!.phase = "UNKNOWN"; state.mode = "UNKNOWN";
  return changed(state);
}

function assertState(state: TaskControlState): void {
  if (!state || state.version !== 1 || state.taskId !== state.launch?.taskId || !["AUTO", "REQUESTING", "HUMAN", "RETURNING", "UNKNOWN"].includes(state.mode)) fail("invalid_saved_state");
  validateLaunch(state.launch); integer(state.revision); integer(state.epoch); digest(state.taskBindingHash);
  if (state.bindingHash !== taskControlHash(state.launch) || !Array.isArray(state.operations) || state.operations.length > MAX_TASK_CONTROL_OPERATIONS || Buffer.byteLength(JSON.stringify(state)) > MAX_STATE_BYTES) fail("invalid_saved_state");
  if (state.native) validateNative(state.launch, state.native);
  if (state.runtime) {
    assertRuntimeSnapshot(state.runtime, state.launch);
    if (state.runtime.revision > state.revision) fail("invalid_runtime_revision");
    if (state.native && (!state.runtime.record.frozen || !state.runtime.record.isolationRoles || !isDeepStrictEqual(state.runtime.record.frozen.native, state.native))) fail("runtime_native_binding_changed");
  }
  if (!!state.native !== !!state.nativeLaunchReceipt || !!state.native !== !!state.activeTurn) fail("invalid_saved_native_binding");
  if (state.nativeLaunchReceipt) { id(state.nativeLaunchReceipt.initialTurnId); digest(state.nativeLaunchReceipt.receiptHash); }
  if (state.initial) {
    const initial = state.initial;
    if (Object.keys(initial).some(field => !["opId", "bodyHash", "promptHash", "promptBytes", "encryptedPrompt", "native", "freshThreadReceiptHash", "phase", "turnId", "receiptHash"].includes(field))) fail("invalid_saved_initial_intent");
    digest(initial.opId); digest(initial.bodyHash); digest(initial.promptHash); integer(initial.promptBytes); digest(initial.freshThreadReceiptHash);
    assertInitialFrozen(state, initial.native, initial.freshThreadReceiptHash);
    if (initial.opId !== initialOperationId(state) || !initial.promptBytes || initial.promptBytes > MAX_TASK_CONTROL_INITIAL_PROMPT_BYTES
      || !["PLANNED", "DISPATCHING", "UNKNOWN", "ACKNOWLEDGED"].includes(initial.phase) || typeof initial.encryptedPrompt !== "string"
      || initial.encryptedPrompt.length > Math.ceil((MAX_TASK_CONTROL_INITIAL_COMMAND_BYTES + 4096) * 4 / 3) + 128
      || !/^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/.test(initial.encryptedPrompt)) fail("invalid_saved_initial_intent");
    if (initial.phase === "ACKNOWLEDGED") {
      id(initial.turnId!); digest(initial.receiptHash!);
      if (!isDeepStrictEqual(state.native, initial.native) || state.nativeLaunchReceipt?.initialTurnId !== initial.turnId
        || state.nativeLaunchReceipt?.receiptHash !== initial.receiptHash || state.usage?.baselineReceiptHash !== initial.freshThreadReceiptHash) fail("invalid_saved_initial_ack");
    } else {
      assertInitialPrebind(state);
      if (initial.turnId !== undefined || initial.receiptHash !== undefined || state.mode !== (initial.phase === "UNKNOWN" ? "UNKNOWN" : "AUTO")) fail("invalid_saved_initial_intent");
    }
  }
  if (state.controller) {
    id(state.controller.connectionId);
    if (state.controller.userId !== state.launch.userId) fail("invalid_saved_controller");
  }
  const initialUnknown = state.initial?.phase === "UNKNOWN" && !state.native;
  if ((state.mode === "AUTO" && state.controller) || (state.mode !== "AUTO" && !state.controller && !initialUnknown)) fail("invalid_saved_controller");
  if (state.activeTurn) {
    const turn = state.activeTurn;
    id(turn.id); integer(turn.epoch); digest(turn.startReceiptHash);
    if (turn.epoch > state.epoch || !["AUTO", "HUMAN"].includes(turn.kind) || !["running", "completed", "interrupted", "failed"].includes(turn.status) || (turn.status === "running" && (turn.endReceiptHash || turn.quiescence)) || (turn.status !== "running" && !turn.endReceiptHash)) fail("invalid_saved_turn");
    if (turn.endReceiptHash) digest(turn.endReceiptHash);
    if (turn.quiescence) assertQuiescence(state, turn.quiescence);
  }
  const seen = new Set<string>();
  for (const operation of state.operations) {
    id(operation.opId); id(operation.connectionId); digest(operation.payloadHash); integer(operation.epoch);
    if (seen.has(operation.opId) || operation.userId !== state.launch.userId || operation.epoch < 1 || operation.epoch > state.epoch || !["takeover", "input", "return"].includes(operation.kind) || !["QUEUED", "DISPATCHING", "ACKNOWLEDGED", "UNKNOWN", "REJECTED"].includes(operation.phase) || !["interrupt", "turn_start"].includes(operation.dispatch) || typeof operation.encryptedBody !== "string" || operation.encryptedBody.length > MAX_TASK_CONTROL_TEXT_BYTES * 2 + 4096) fail("invalid_saved_operation");
    if (operation.dispatch === "interrupt" && !operation.expectedTurnId) fail("invalid_saved_operation");
    if (operation.bridgeInterruptOpId !== bridgeOperationId(state, operation, "interrupt") || operation.bridgeTurnStartOpId !== bridgeOperationId(state, operation, "turn_start")) fail("invalid_saved_bridge_operation");
    if (operation.expectedTurnId) id(operation.expectedTurnId);
    if (operation.interruptReceiptHash) digest(operation.interruptReceiptHash);
    if (operation.startReceiptHash) digest(operation.startReceiptHash);
    if (operation.bridgeInterruptBodyHash) digest(operation.bridgeInterruptBodyHash);
    if (operation.bridgeTurnStartBodyHash) digest(operation.bridgeTurnStartBodyHash);
    if (operation.bridgeTurnStartQuietFence) {
      const fence = operation.bridgeTurnStartQuietFence;
      if (!isDeepStrictEqual(Object.keys(fence).sort(), ["journalCursor", "turnEndReceiptHash", "turnId", "epoch", "threadId", "nativeBirthHash"].sort())) fail("invalid_saved_quiet_fence");
      cursor(fence.journalCursor); digest(fence.turnEndReceiptHash); id(fence.turnId); integer(fence.epoch); id(fence.threadId); digest(fence.nativeBirthHash);
      if (!state.native || fence.threadId !== state.native.threadId || fence.nativeBirthHash !== state.native.birthTime || fence.epoch > operation.epoch
        || (operation.expectedTurnId && operation.expectedTurnId !== fence.turnId)) fail("invalid_saved_quiet_fence");
      if (operation.phase !== "ACKNOWLEDGED" && (state.activeTurn?.id !== fence.turnId || state.activeTurn.epoch !== fence.epoch
        || state.activeTurn.endReceiptHash !== fence.turnEndReceiptHash)) fail("invalid_saved_quiet_fence");
    }
    if (operation.interruptOutcome !== undefined && (!operation.interruptReceiptHash || !["native_ack", "already_ended"].includes(operation.interruptOutcome))) fail("invalid_saved_interrupt_outcome");
    if (["DISPATCHING", "ACKNOWLEDGED", "UNKNOWN"].includes(operation.phase) && !(operation.dispatch === "interrupt" ? operation.bridgeInterruptBodyHash : operation.bridgeTurnStartBodyHash)) fail("invalid_saved_bridge_body");
    if (!!operation.bridgeTurnStartBodyHash !== !!operation.bridgeTurnStartQuietFence) fail("invalid_saved_quiet_fence");
    if (operation.turnId) id(operation.turnId);
    if (operation.phase === "ACKNOWLEDGED" && (operation.dispatch === "interrupt" ? !operation.interruptReceiptHash : !operation.startReceiptHash || !operation.turnId)) fail("invalid_saved_operation");
    if ((operation.phase === "REJECTED") !== !!operation.rejection) fail("invalid_saved_rejection");
    if (operation.rejection) {
      const rejection = operation.rejection;
      if (rejection.reason === "withdrawn_by_requester") {
        digest(rejection.endReceiptHash);
        if (!isDeepStrictEqual(Object.keys(rejection).sort(), ["endReceiptHash", "priorPhase", "reason"])
          || !unsentTakeover(operation, rejection.priorPhase)) fail("invalid_saved_rejection");
      } else {
        validateWriterHeadProof(state, rejection.proof);
        if (rejection.reason !== "original_auto_head_advanced" || operation.kind !== "takeover"
        || (operation.dispatch === "interrupt" ? operation.expectedTurnId !== state.initial?.turnId : rejection.priorPhase !== "QUEUED" || !!operation.expectedTurnId)
        || operation.turnId || operation.startReceiptHash
        || operation.bridgeTurnStartBodyHash || !["QUEUED", "ACKNOWLEDGED"].includes(rejection.priorPhase)
        || (rejection.priorPhase === "QUEUED" ? !!operation.bridgeInterruptBodyHash || !!operation.interruptReceiptHash
          : !operation.bridgeInterruptBodyHash || !operation.interruptReceiptHash || !operation.interruptOutcome)) fail("invalid_saved_rejection");
      }
    }
    seen.add(operation.opId);
  }
  if (state.pendingOpId && !seen.has(state.pendingOpId)) fail("invalid_saved_pending_operation");
  const current = state.operations.find(operation => operation.opId === state.pendingOpId);
  if ((state.mode === "UNKNOWN" && current?.phase !== "UNKNOWN" && !initialUnknown) || (current?.phase === "UNKNOWN" && state.mode !== "UNKNOWN") || (state.mode === "REQUESTING" && current?.kind !== "takeover") || (state.mode === "RETURNING" && current?.kind !== "return")) fail("invalid_saved_pending_operation");
  if ((state.mode === "AUTO" && current) || (state.mode === "HUMAN" && current && current.kind !== "input") || (current && current.epoch !== state.epoch) || state.operations.some(operation => operation.phase === "UNKNOWN" && operation !== current)) fail("invalid_saved_pending_operation");
  if ((state.mode === "AUTO" && state.activeTurn && state.activeTurn.kind !== "AUTO") || (state.mode === "HUMAN" && state.activeTurn?.kind !== "HUMAN")) fail("invalid_saved_turn");
  if (state.usage) {
    const usage = state.usage;
    digest(usage.nativeHash); digest(usage.baselineReceiptHash); integer(usage.lastSequence); tokenTotals(usage.threadTotal);
    if (!state.native || usage.nativeHash !== taskControlHash(state.native) || !Array.isArray(usage.turns) || usage.turns.length > MAX_TASK_CONTROL_OPERATIONS + 1
      || !Array.isArray(usage.receipts) || usage.receipts.length > 64 || usage.lastSequence > (state.journal?.lastSequence ?? 0)) fail("invalid_saved_usage");
    const seenTurns = new Set<string>(); let total = zeroTokens();
    for (const turn of usage.turns) {
      id(turn.turnId); integer(turn.epoch); integer(turn.events); tokenTotals(turn.totals);
      if (seenTurns.has(turn.turnId) || turn.mode !== knownTurnMode(state, turn.turnId, turn.epoch) || !turn.events) fail("invalid_saved_usage");
      seenTurns.add(turn.turnId); total = addTokens(total, turn.totals);
    }
    if (!isDeepStrictEqual(total, usage.threadTotal)) fail("invalid_saved_usage");
    for (const receipt of usage.receipts) { digest(receipt.eventId); digest(receipt.bodyHash); integer(receipt.sequence); if (receipt.sequence > usage.lastSequence) fail("invalid_saved_usage"); }
  }
  if (state.completion) {
    const turn = state.activeTurn;
    cursor(state.completion.logCursor);
    if (state.mode !== "AUTO" || current || !turn || turn.kind !== "AUTO" || !["completed", "failed"].includes(turn.status) || state.completion.turnId !== turn.id || state.completion.epoch !== turn.epoch || state.completion.endReceiptHash !== turn.endReceiptHash || !completionEvidenceMatches(state, state.completion)) fail("invalid_saved_completion");
    if (state.usage ? state.completion.usageHash !== finalUsageHash(state, turn.id, turn.epoch) : state.completion.usageHash !== undefined) fail("invalid_saved_completion_usage");
  }
  if (state.failure) {
    const failure = state.failure, turn = state.activeTurn, operation = state.operations.find(value => value.opId === failure.opId);
    if (state.completion || state.mode !== "AUTO" || current || !turn || turn.kind !== "AUTO" || !["interrupted", "failed"].includes(turn.status)
      || !turn.quiescence || failure.reason !== "writer_head_fenced_handoff" || operation?.phase !== "REJECTED"
      || operation.rejection?.reason !== "original_auto_head_advanced" || failure.turnId !== turn.id || failure.epoch !== turn.epoch || turn.id !== state.initial?.turnId
      || failure.endReceiptHash !== turn.endReceiptHash || failure.quiescenceHash !== taskControlHash(turn.quiescence)
      || failure.proofHash !== operation.rejection.proof.hash || failure.logCursor !== state.journal?.lastLogCursor
      || (state.usage ? failure.usageHash !== finalUsageHash(state, turn.id, turn.epoch) : failure.usageHash !== undefined)) fail("invalid_saved_handoff_failure");
  }
  if (state.runtime?.record.shutdown) {
    const stop = state.runtime.record.shutdown, turn = state.activeTurn;
    if (!state.completion || stop.completionHash !== taskControlHash(state.completion) || !turn || !turn.quiescence
      || stop.quietFence.turnId !== turn.id || stop.quietFence.epoch !== turn.epoch || stop.quietFence.turnEndReceiptHash !== turn.endReceiptHash
      || stop.quietFence.journalCursor !== turn.quiescence.journalCursor) fail("runtime_shutdown_completion_required");
  }
  if (state.journal) {
    cursor(state.journal.offset); integer(state.journal.lastSequence); cursor(state.journal.lastLogCursor);
    if (!Array.isArray(state.journal.batches) || state.journal.batches.length > 64 || !Array.isArray(state.journal.turnLogs) || state.journal.turnLogs.length > MAX_TASK_CONTROL_OPERATIONS + 1) fail("invalid_saved_journal");
    for (const batch of state.journal.batches) {
      cursor(batch.afterOffset); cursor(batch.nextOffset); integer(batch.afterSequence); integer(batch.nextSequence); digest(batch.batchHash);
      if (BigInt(batch.afterOffset) > BigInt(batch.nextOffset) || BigInt(batch.nextOffset) > BigInt(state.journal.offset) || batch.afterSequence > batch.nextSequence || batch.nextSequence > state.journal.lastSequence) fail("invalid_saved_journal");
    }
    const seenTurns = new Set<string>();
    for (const log of state.journal.turnLogs) {
      id(log.turnId); integer(log.epoch); integer(log.count); cursor(log.firstCursor); cursor(log.lastCursor);
      if (!log.count || seenTurns.has(log.turnId) || BigInt(log.firstCursor) > BigInt(log.lastCursor) || BigInt(log.lastCursor) > BigInt(state.journal.lastLogCursor)) fail("invalid_saved_log_provenance");
      assertKnownTurn(state, log.turnId, log.epoch); seenTurns.add(log.turnId);
    }
  }
}

export interface TaskControlRequest {
  opId: string;
  observedEpoch: number;
  userId: number;
  /** Must be revalidated by the OAuth/project authorization adapter per write. */
  accessLevel: number;
  connectionId: string;
  text: string;
}

function requestHash(kind: OperationKind, input: TaskControlRequest): string {
  id(input.opId); id(input.connectionId); integer(input.observedEpoch);
  if (!Number.isSafeInteger(input.userId) || input.userId < 1 || !Number.isSafeInteger(input.accessLevel) || input.accessLevel < 30) fail("developer_required");
  if (typeof input.text !== "string" || !/\S/u.test(input.text) || Buffer.byteLength(input.text) > MAX_TASK_CONTROL_TEXT_BYTES || Buffer.from(input.text).toString("utf8") !== input.text || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(input.text)) fail("invalid_control_text");
  if (Buffer.byteLength(JSON.stringify({ version: 1, bindingHash: "a".repeat(64), kind: "turn-start", opId: "a".repeat(64), input: input.text }) + "\n") > 64 * 1024) fail("invalid_control_text");
  return taskControlHash({ kind, userId: input.userId, connectionId: input.connectionId, observedEpoch: input.observedEpoch, text: input.text });
}

function changed(state: TaskControlState): TaskControlState { state.revision++; assertState(state); return state; }
function pending(state: TaskControlState, opId: string): TaskControlOperation {
  const operation = state.operations.find(value => value.opId === opId);
  if (!operation || state.pendingOpId !== opId) fail("pending_operation_changed");
  return operation;
}
function bridgeOperationId(state: TaskControlState, operation: Pick<TaskControlOperation, "opId" | "payloadHash" | "epoch">, dispatch: "interrupt" | "turn_start"): string {
  return taskControlHash({ taskId: state.taskId, bindingHash: state.bindingHash, opId: operation.opId, payloadHash: operation.payloadHash, epoch: operation.epoch, dispatch });
}
function quiet(state: TaskControlState): boolean {
  const turn = state.activeTurn;
  return !!turn && turn.status !== "running" && !!turn.endReceiptHash && !!turn.quiescence
    && (!state.journal || turn.quiescence.journalCursor === state.journal.offset);
}

function completionEvidenceMatches(state: TaskControlState, evidence: CompletionEvidence): boolean {
  if (evidence.terminalStopCursor !== undefined) {
    cursor(evidence.terminalStopCursor);
    return evidence.quiescenceHash === undefined && state.launch.backend === "ax" && state.journal?.offset === evidence.terminalStopCursor;
  }
  digest(evidence.quiescenceHash);
  return quiet(state) && evidence.quiescenceHash === taskControlHash(state.activeTurn!.quiescence);
}

export function controlledCompletionStopFence(state: TaskControlState): CodexBridgeStopFence | undefined {
  const { native, activeTurn: turn, completion } = state;
  const journalCursor = completion?.terminalStopCursor ?? turn?.quiescence?.journalCursor;
  if (!completion || !native || !turn?.endReceiptHash || !journalCursor) return undefined;
  return { journalCursor, turnEndReceiptHash: turn.endReceiptHash, turnId: turn.id, epoch: turn.epoch, threadId: native.threadId,
    nativeBirthHash: native.birthTime, ...(completion.terminalStopCursor !== undefined ? { terminalOnly: true } : {}) };
}

function unsentTakeover(operation: TaskControlOperation, phase: OperationPhase): phase is "QUEUED" | "ACKNOWLEDGED" {
  return operation.kind === "takeover" && !operation.bridgeTurnStartBodyHash && !operation.startReceiptHash && !operation.turnId
    && ((phase === "QUEUED" && !operation.bridgeInterruptBodyHash && !operation.interruptReceiptHash)
      || (["QUEUED", "ACKNOWLEDGED"].includes(phase) && !!operation.bridgeInterruptBodyHash && !!operation.interruptReceiptHash
        && operation.interruptOutcome === "already_ended"));
}

function withdrawTakeover(previous: TaskControlState, input: TaskControlRequest): TaskControlState {
  const operation = previous.operations.find(value => value.opId === input.opId), turn = previous.activeTurn;
  if (!operation || operation.userId !== input.userId || operation.connectionId !== input.connectionId
    || !Number.isInteger(input.accessLevel) || input.accessLevel < 30) fail("controller_changed");
  if (input.observedEpoch !== operation.epoch) fail("stale_epoch");
  if (operation.rejection?.reason === "withdrawn_by_requester") return previous;
  if (previous.launch.backend !== "ax" || previous.mode !== "REQUESTING" || previous.pendingOpId !== operation.opId || previous.controller?.connectionId !== input.connectionId
    || turn?.kind !== "AUTO" || !turn.endReceiptHash || !["completed", "failed"].includes(turn.status)
    || (operation.expectedTurnId && operation.expectedTurnId !== turn.id) || !unsentTakeover(operation, operation.phase)) fail("takeover_withdrawal_unavailable");
  const state = structuredClone(previous), saved = pending(state, input.opId);
  saved.phase = "REJECTED";
  saved.rejection = { reason: "withdrawn_by_requester", priorPhase: operation.phase, endReceiptHash: turn.endReceiptHash };
  state.mode = "AUTO";
  delete state.pendingOpId;
  delete state.controller;
  return changed(state);
}

/** Pure transition: an identical op returns its saved state, even after its ACK.
 * Encryption happens only for a new operation and plaintext is never retained. */
export function requestTaskControl(previous: TaskControlState, kind: ControlRequestKind, input: TaskControlRequest, key: Buffer | undefined): TaskControlState {
  assertState(previous);
  if (kind === "withdraw_takeover") return withdrawTakeover(previous, input);
  if (!["takeover", "input", "return"].includes(kind)) fail("invalid_control_kind");
  const payloadHash = requestHash(kind, input);
  if (input.userId !== previous.launch.userId) fail("original_user_required");
  const existing = previous.operations.find(value => value.opId === input.opId);
  if (existing) {
    if (existing.payloadHash !== payloadHash || existing.kind !== kind) fail("operation_payload_changed");
    return previous;
  }
  if (previous.completion || previous.failure) fail("completion_already_claimed");
  if (previous.mode === "UNKNOWN") fail("outcome_unknown");
  if (previous.pendingOpId) fail("control_operation_pending");
  if (!previous.native || !previous.activeTurn) fail("native_binding_required");
  if (input.observedEpoch !== previous.epoch) fail("stale_epoch");
  // Reserve the last ledger slot for explicit return so the input limit cannot
  // strand a HUMAN controller while the original writer fence is retained.
  if (previous.operations.length >= MAX_TASK_CONTROL_OPERATIONS || (kind !== "return" && previous.operations.length >= MAX_TASK_CONTROL_OPERATIONS - 1)) fail("operation_limit_reached");
  if (kind === "takeover") {
    if (previous.mode !== "AUTO") fail("automatic_control_required");
  } else if (previous.mode !== "HUMAN" || previous.controller?.userId !== input.userId || previous.controller.connectionId !== input.connectionId) fail("controller_changed");
  if (kind === "input" && !quiet(previous)) fail("human_turn_still_active");
  const state = structuredClone(previous);
  if (kind === "takeover") { state.epoch++; state.controller = { userId: input.userId, connectionId: input.connectionId }; state.mode = "REQUESTING"; }
  if (kind === "return") state.mode = "RETURNING";
  const operation: TaskControlOperation = {
    opId: input.opId, kind, payloadHash, epoch: state.epoch, userId: input.userId, connectionId: input.connectionId,
    encryptedBody: encrypt(JSON.stringify({ version: 1, taskId: state.taskId, bindingHash: state.bindingHash, opId: input.opId, payloadHash, epoch: state.epoch, text: input.text }), key),
    bridgeInterruptOpId: bridgeOperationId(state, { opId: input.opId, payloadHash, epoch: state.epoch }, "interrupt"),
    bridgeTurnStartOpId: bridgeOperationId(state, { opId: input.opId, payloadHash, epoch: state.epoch }, "turn_start"),
    dispatch: quiet(state) ? "turn_start" : "interrupt", phase: "QUEUED",
    ...(quiet(state) ? {} : { expectedTurnId: state.activeTurn!.id }),
  };
  state.operations.push(operation); state.pendingOpId = operation.opId;
  return changed(state);
}

export type TaskControlDispatch = { opId: string; bridgeOpId: string; bridgeBodyHash: string; payloadHash: string; epoch: number; native: TaskControlNative } &
  ({ kind: "interrupt"; turnId: string } | { kind: "turn_start"; turnKind: "AUTO" | "HUMAN"; text: string; quietFence: CodexBridgeQuietFence });

/** Persist DISPATCHING before performing external I/O. The returned plaintext
 * command is ephemeral; invoking this twice can never authorize a second send. */
export function dispatchTaskControl(previous: TaskControlState, opId: string, key: Buffer | undefined): { state: TaskControlState; command: TaskControlDispatch } {
  assertState(previous);
  if (previous.completion || previous.failure || previous.mode === "UNKNOWN") fail("outcome_unknown");
  const state = structuredClone(previous), operation = pending(state, opId);
  if (operation.phase !== "QUEUED") fail("dispatch_already_claimed");
  if (!state.native) fail("native_binding_required");
  const common = { opId, bridgeOpId: operation.dispatch === "interrupt" ? operation.bridgeInterruptOpId : operation.bridgeTurnStartOpId, bridgeBodyHash: "",
    payloadHash: operation.payloadHash, epoch: operation.epoch, native: structuredClone(state.native) };
  let command: TaskControlDispatch;
  if (operation.dispatch === "interrupt") command = { ...common, kind: "interrupt", turnId: operation.expectedTurnId! };
  else {
    if (!quiet(state)) fail("handoff_quiescence_required");
    let body: Record<string, unknown>;
    try { body = JSON.parse(decrypt(operation.encryptedBody, key)) as Record<string, unknown>; } catch { return fail("encrypted_input_unavailable"); }
    if (!isDeepStrictEqual(Object.keys(body).sort(), ["bindingHash", "epoch", "opId", "payloadHash", "taskId", "text", "version"].sort()) || body.version !== 1 || body.taskId !== state.taskId || body.bindingHash !== state.bindingHash || body.opId !== opId || body.payloadHash !== operation.payloadHash || body.epoch !== operation.epoch || typeof body.text !== "string") fail("encrypted_input_binding_changed");
    if (requestHash(operation.kind, { opId, observedEpoch: operation.kind === "takeover" ? operation.epoch - 1 : operation.epoch, userId: operation.userId, accessLevel: 30, connectionId: operation.connectionId, text: body.text }) !== operation.payloadHash) fail("encrypted_input_binding_changed");
    const turn = state.activeTurn!;
    command = { ...common, kind: "turn_start", turnKind: operation.kind === "return" ? "AUTO" : "HUMAN", text: body.text,
      quietFence: { journalCursor: turn.quiescence!.journalCursor, turnEndReceiptHash: turn.endReceiptHash!, turnId: turn.id, epoch: turn.epoch,
        threadId: state.native.threadId, nativeBirthHash: state.native.birthTime } };
  }
  const bridgeBindingHash = taskControlBridgeBindingHash(state.launch);
  command.bridgeBodyHash = taskControlHash(command.kind === "interrupt"
    ? { version: 1, bindingHash: bridgeBindingHash, kind: "turn-interrupt", opId: command.bridgeOpId, turnId: command.turnId }
    : { version: 1, bindingHash: bridgeBindingHash, kind: "turn-start", opId: command.bridgeOpId, input: command.text, quietFence: command.quietFence });
  if (command.kind === "interrupt") operation.bridgeInterruptBodyHash = command.bridgeBodyHash;
  else { operation.bridgeTurnStartBodyHash = command.bridgeBodyHash; operation.bridgeTurnStartQuietFence = structuredClone(command.quietFence); }
  operation.phase = "DISPATCHING";
  return { state: changed(state), command };
}

export type TaskControlAction =
  | { kind: "bind_native"; native: TaskControlNative; initialTurnId: string; receiptHash: string; usageBaseline?: TaskControlUsageBaseline }
  | ({ kind: "initial_turn_ack" } & TaskControlInitialTurnAcknowledgement)
  | { kind: "unknown"; opId: string }
  | { kind: "interrupt_ack"; opId: string; bridgeOpId: string; bridgeBodyHash: string; nativeHash: string; turnId: string; receiptHash: string }
  | { kind: "turn_start_ack"; opId: string; bridgeOpId: string; bridgeBodyHash: string; native: TaskControlNative; turnId: string; receiptHash: string }
  | { kind: "turn_end"; nativeHash: string; turnId: string; epoch: number; status: "completed" | "interrupted" | "failed"; receiptHash: string }
  | { kind:"interrupt_already_ended"; opId:string; bridgeOpId:string; bridgeBodyHash:string; nativeHash:string; turnId:string; turnEndReceiptHash:string; receiptHash:string }
  | { kind: "quiescence"; receipt: TaskControlQuiescence }
  | { kind: "advance_handoff"; opId: string }
  | { kind: "reject_fenced_takeover"; opId: string; proof: TaskControlWriterHeadProof }
  | ({ kind: "claim_completion" } & TaskControlCompletion);

function nativeObservationAction(action: TaskControlAction): boolean {
  return ["initial_turn_ack", "unknown", "interrupt_ack", "turn_start_ack", "turn_end", "interrupt_already_ended", "quiescence", "claim_completion", "reject_fenced_takeover"].includes(action.kind);
}

function validateWriterHeadProof(state: TaskControlState, proof: TaskControlWriterHeadProof): void {
  if (!proof || !isDeepStrictEqual(Object.keys(proof).sort(), ["version", "taskId", "runOwner", "stateHash", "bindingHash", "generation", "finalHeadSha", "attributionHash", "quietHash", "hash"].sort())
    || proof.version !== 1 || proof.taskId !== state.taskId || proof.bindingHash !== state.bindingHash
    || state.launch.backend !== "ax" || !state.launch.writeScope || proof.generation !== state.launch.writeScope.generation
    || !/^[a-f0-9]{40}$/.test(proof.finalHeadSha) || proof.finalHeadSha === state.launch.writeScope.headSha) fail("writer_head_proof_required");
  id(proof.runOwner); digest(proof.stateHash); digest(proof.attributionHash); digest(proof.quietHash);
  const { hash, ...body } = proof;
  if (hash !== taskControlHash(body)) fail("writer_head_proof_changed");
}

export function createTaskControlWriterHeadProof(state: TaskControlState, runOwner: string,
  local: { baseSha: string; finalHeadSha: string; sourceProjectId: number; sourceBranch: string; attributionHash: string }): TaskControlWriterHeadProof {
  const scope = state.launch.writeScope;
  if (!scope || local.baseSha !== scope.headSha || local.sourceProjectId !== scope.sourceProjectId || local.sourceBranch !== scope.sourceBranch
    || !state.activeTurn?.quiescence) fail("writer_head_proof_required");
  const body = { version: 1 as const, taskId: state.taskId, runOwner, stateHash: taskControlHash(state), bindingHash: state.bindingHash,
    generation: scope.generation, finalHeadSha: local.finalHeadSha, attributionHash: local.attributionHash, quietHash: taskControlHash(state.activeTurn.quiescence) };
  const proof = { ...body, hash: taskControlHash(body) }; validateWriterHeadProof(state, proof); return proof;
}

function assertNativeHash(state: TaskControlState, hash: string): void { if (!state.native || hash !== taskControlHash(state.native)) fail("native_binding_changed"); }

function assertQuiescence(state: TaskControlState, receipt: TaskControlQuiescence): void {
  const turn = state.activeTurn;
  assertNativeHash(state, receipt.nativeHash); digest(receipt.evidenceHash); cursor(receipt.journalCursor);
  if (receipt.kind !== "codex_bridge_tools_quiescent" || receipt.executionId !== state.launch.initialExecutionId || receipt.requestHash !== state.launch.initialRequestHash || !turn || turn.status === "running" || receipt.turnId !== turn.id || receipt.epoch !== turn.epoch || receipt.turnEndReceiptHash !== turn.endReceiptHash) fail("quiescence_binding_changed");
  if (state.journal && receipt.journalCursor !== state.journal.offset) fail("quiescence_cursor_changed");
}

function bindNative(state: TaskControlState, action: Extract<TaskControlAction, { kind: "bind_native" }>): boolean {
  validateNative(state.launch, action.native); id(action.initialTurnId); digest(action.receiptHash);
  if (state.initial && (state.initial.phase !== "ACKNOWLEDGED" || !isDeepStrictEqual(state.initial.native, action.native)
    || state.initial.turnId !== action.initialTurnId || state.initial.receiptHash !== action.receiptHash)) fail("initial_acknowledgement_required");
  if (action.usageBaseline) { if (action.usageBaseline.kind !== "fresh_thread_zero") fail("usage_baseline_invalid"); digest(action.usageBaseline.receiptHash); }
  if (state.native) {
    if (!isDeepStrictEqual(state.native, action.native) || state.nativeLaunchReceipt?.initialTurnId !== action.initialTurnId || state.nativeLaunchReceipt.receiptHash !== action.receiptHash) fail("native_binding_changed");
    if (action.usageBaseline && state.usage?.baselineReceiptHash !== action.usageBaseline.receiptHash) fail("usage_baseline_changed");
    return false;
  }
  if (state.operations.length || state.completion) fail("native_binding_changed");
  state.native = structuredClone(action.native);
  state.nativeLaunchReceipt = { initialTurnId: action.initialTurnId, receiptHash: action.receiptHash };
  state.activeTurn = { id: action.initialTurnId, epoch: 0, kind: "AUTO", status: "running", startReceiptHash: action.receiptHash };
  if (action.usageBaseline) state.usage = { nativeHash: taskControlHash(action.native), baselineReceiptHash: action.usageBaseline.receiptHash,
    threadTotal: zeroTokens(), lastSequence: 0, receipts: [], turns: [] };
  return true;
}

export function reduceTaskControl(previous: TaskControlState, action: TaskControlAction): TaskControlState {
  assertState(previous);
  const state = structuredClone(previous);
  if (action.kind === "bind_native") {
    if (!bindNative(state, action)) return previous;
  } else if (action.kind === "initial_turn_ack") {
    validateNative(state.launch, action.native); id(action.turnId); digest(action.receiptHash);
    const initial = state.initial;
    if (!initial) fail("initial_intent_required");
    if (!isDeepStrictEqual(initial.native, action.native) || initial.opId !== action.bridgeOpId || initial.bodyHash !== action.bridgeBodyHash) fail("initial_receipt_changed");
    if (initial.phase === "ACKNOWLEDGED") {
      if (initial.turnId !== action.turnId || initial.receiptHash !== action.receiptHash) fail("initial_receipt_changed");
      return previous;
    }
    if (!["DISPATCHING", "UNKNOWN"].includes(initial.phase)) fail("initial_dispatch_not_claimed");
    initial.phase = "ACKNOWLEDGED"; initial.turnId = action.turnId; initial.receiptHash = action.receiptHash; state.mode = "AUTO";
    bindNative(state, { kind: "bind_native", native: action.native, initialTurnId: action.turnId, receiptHash: action.receiptHash,
      usageBaseline: { kind: "fresh_thread_zero", receiptHash: initial.freshThreadReceiptHash } });
  } else if (action.kind === "unknown") {
    const operation = pending(state, action.opId);
    if (operation.phase === "UNKNOWN" && state.mode === "UNKNOWN") return previous;
    if (operation.phase !== "DISPATCHING") fail("dispatch_not_claimed");
    operation.phase = "UNKNOWN"; state.mode = "UNKNOWN";
  } else if (action.kind === "interrupt_ack") {
    assertNativeHash(state, action.nativeHash); digest(action.receiptHash);
    const operation = state.operations.find(value => value.opId === action.opId);
    if (!operation || operation.expectedTurnId !== action.turnId || operation.bridgeInterruptOpId !== action.bridgeOpId || operation.bridgeInterruptBodyHash !== action.bridgeBodyHash) fail("interrupt_receipt_changed");
    if (operation.interruptReceiptHash) {
      if (operation.interruptReceiptHash !== action.receiptHash || operation.interruptOutcome === "already_ended") fail("interrupt_receipt_changed");
      return previous;
    }
    if (state.pendingOpId !== action.opId || operation.dispatch !== "interrupt") fail("interrupt_receipt_changed");
    if (!["DISPATCHING", "UNKNOWN"].includes(operation.phase)) fail("dispatch_not_claimed");
    operation.phase = "ACKNOWLEDGED"; operation.interruptReceiptHash = action.receiptHash; operation.interruptOutcome = "native_ack";
    state.mode = operation.kind === "return" ? "RETURNING" : "REQUESTING";
  } else if (action.kind === "interrupt_already_ended") {
    assertNativeHash(state,action.nativeHash); digest(action.receiptHash); digest(action.turnEndReceiptHash);
    const operation = state.operations.find(value=>value.opId===action.opId), turn=state.activeTurn;
    if (!operation || operation.expectedTurnId!==action.turnId || operation.bridgeInterruptOpId!==action.bridgeOpId
      || operation.bridgeInterruptBodyHash!==action.bridgeBodyHash) fail("ended_interrupt_receipt_changed");
    if (operation.interruptReceiptHash) {
      if (operation.interruptReceiptHash!==action.receiptHash || operation.interruptOutcome!=="already_ended") fail("ended_interrupt_receipt_changed");
      return previous;
    }
    if (!turn || turn.id!==action.turnId || turn.status==="running" || turn.endReceiptHash!==action.turnEndReceiptHash) fail("ended_interrupt_receipt_changed");
    if (state.pendingOpId!==action.opId || operation.dispatch!=="interrupt" || !["DISPATCHING","UNKNOWN"].includes(operation.phase)) fail("dispatch_not_claimed");
    operation.phase="ACKNOWLEDGED"; operation.interruptReceiptHash=action.receiptHash; operation.interruptOutcome="already_ended";
    state.mode=operation.kind==="return" ? "RETURNING" : "REQUESTING";
  } else if (action.kind === "turn_start_ack") {
    validateNative(state.launch, action.native); id(action.turnId); digest(action.receiptHash);
    if (!isDeepStrictEqual(state.native, action.native)) fail("native_binding_changed");
    const operation = state.operations.find(value => value.opId === action.opId);
    if (!operation || operation.dispatch !== "turn_start" || operation.bridgeTurnStartOpId !== action.bridgeOpId || operation.bridgeTurnStartBodyHash !== action.bridgeBodyHash) fail("start_receipt_changed");
    if (operation.phase === "ACKNOWLEDGED") {
      if (operation.startReceiptHash !== action.receiptHash || operation.turnId !== action.turnId) fail("start_receipt_changed");
      return previous;
    }
    if (state.pendingOpId !== action.opId || !["DISPATCHING", "UNKNOWN"].includes(operation.phase)) fail("dispatch_not_claimed");
    if (state.nativeLaunchReceipt?.initialTurnId === action.turnId || state.activeTurn?.id === action.turnId || state.operations.some(value => value.turnId === action.turnId)) fail("turn_identity_reused");
    operation.phase = "ACKNOWLEDGED"; operation.startReceiptHash = action.receiptHash; operation.turnId = action.turnId;
    state.activeTurn = { id: action.turnId, epoch: operation.epoch, kind: operation.kind === "return" ? "AUTO" : "HUMAN", status: "running", startReceiptHash: action.receiptHash };
    state.mode = operation.kind === "return" ? "AUTO" : "HUMAN";
    delete state.pendingOpId;
    if (state.mode === "AUTO") delete state.controller;
  } else if (action.kind === "turn_end") {
    assertNativeHash(state, action.nativeHash); digest(action.receiptHash);
    if (!state.activeTurn || action.turnId !== state.activeTurn.id || action.epoch !== state.activeTurn.epoch || !["completed", "interrupted", "failed"].includes(action.status)) fail("turn_receipt_changed");
    if (state.activeTurn.status !== "running") {
      if (state.activeTurn.status !== action.status || state.activeTurn.endReceiptHash !== action.receiptHash) fail("turn_receipt_changed");
      return previous;
    }
    state.activeTurn.status = action.status; state.activeTurn.endReceiptHash = action.receiptHash;
  } else if (action.kind === "quiescence") {
    const receipt = action.receipt;
    assertQuiescence(state, receipt);
    const turn = state.activeTurn!;
    if (turn.quiescence) {
      if (!isDeepStrictEqual(turn.quiescence, receipt)) fail("quiescence_binding_changed");
      return previous;
    }
    turn.quiescence = structuredClone(receipt);
  } else if (action.kind === "advance_handoff") {
    const operation = pending(state, action.opId);
    if (state.mode === "UNKNOWN" || operation.dispatch !== "interrupt" || operation.phase !== "ACKNOWLEDGED" || !operation.interruptReceiptHash || state.activeTurn?.id !== operation.expectedTurnId || !quiet(state)) fail("handoff_quiescence_required");
    operation.dispatch = "turn_start"; operation.phase = "QUEUED";
  } else if (action.kind === "reject_fenced_takeover") {
    validateWriterHeadProof(state, action.proof);
    const existing = state.operations.find(operation => operation.opId === action.opId);
    if (existing?.phase === "REJECTED") {
      if (existing.rejection?.reason !== "original_auto_head_advanced" || !isDeepStrictEqual(existing.rejection.proof, action.proof)) fail("writer_head_proof_changed");
      return previous;
    }
    const operation = pending(state, action.opId), turn = state.activeTurn;
    if (action.proof.stateHash !== taskControlHash(previous) || action.proof.quietHash !== taskControlHash(turn?.quiescence)
      || state.mode !== "REQUESTING" || operation.kind !== "takeover"
      || !["QUEUED", "ACKNOWLEDGED"].includes(operation.phase) || operation.bridgeTurnStartBodyHash || operation.startReceiptHash || operation.turnId
      || !turn || turn.kind !== "AUTO" || turn.id !== state.initial?.turnId
      // A quiet takeover is only settled before its first send; any claimed turn_start stays held.
      || (operation.dispatch === "interrupt" ? operation.expectedTurnId !== turn.id : operation.phase !== "QUEUED" || !!operation.expectedTurnId)
      || turn.epoch !== 0 || turn.status === "running" || !quiet(state)
      || (operation.phase === "QUEUED" ? !!operation.bridgeInterruptBodyHash || !!operation.interruptReceiptHash
        : !operation.interruptReceiptHash || !operation.interruptOutcome)) fail("fenced_takeover_outcome_unknown");
    operation.rejection = { reason: "original_auto_head_advanced", priorPhase: operation.phase as "QUEUED" | "ACKNOWLEDGED", proof: structuredClone(action.proof) };
    operation.phase = "REJECTED"; state.mode = "AUTO"; delete state.pendingOpId; delete state.controller;
    if (turn.status !== "completed") state.failure = { reason: "writer_head_fenced_handoff", opId: operation.opId, turnId: turn.id,
      epoch: turn.epoch, endReceiptHash: turn.endReceiptHash!, quiescenceHash: taskControlHash(turn.quiescence), proofHash: action.proof.hash,
      logCursor: state.journal!.lastLogCursor, ...(state.usage ? { usageHash: finalUsageHash(state, turn.id, turn.epoch) } : {}) };
  } else {
    id(action.turnId); integer(action.epoch); digest(action.endReceiptHash); cursor(action.logCursor);
    const evidence = action.terminalStopCursor !== undefined ? { terminalStopCursor: action.terminalStopCursor } : { quiescenceHash: action.quiescenceHash };
    const completion = { turnId: action.turnId, epoch: action.epoch, endReceiptHash: action.endReceiptHash, ...evidence, logCursor: action.logCursor,
      ...(state.usage ? { usageHash: finalUsageHash(state, action.turnId, action.epoch) } : {}) };
    if (state.completion) {
      if (!isDeepStrictEqual(state.completion, completion)) fail("completion_receipt_changed");
      return previous;
    }
    const turn = state.activeTurn;
    // A failed final AUTO turn (e.g. a rejected credential) is still terminal: it
    // is finalized (native stopped, credential synced) and reported as failed.
    // Interrupted turns come from a takeover and keep their handoff semantics.
    if (state.mode !== "AUTO" || state.pendingOpId || !turn || turn.kind !== "AUTO" || !["completed", "failed"].includes(turn.status) || state.failure || !completionEvidenceMatches(state, action) || turn.id !== action.turnId || turn.epoch !== action.epoch || turn.endReceiptHash !== action.endReceiptHash) fail("final_auto_turn_required");
    if (state.journal) {
      const logs = state.journal.turnLogs.find(value => value.turnId === turn.id && value.epoch === turn.epoch);
      if (!logs || action.logCursor !== logs.lastCursor) fail("final_auto_log_provenance_required");
    }
    state.completion = completion;
  }
  return changed(state);
}

export interface TaskControlClaim { taskId: string; runOwner: string }
interface TaskFacts {
  id: string; status: string; agent: string; projectId: number; projectPath: string; mergeRequestIid: number | null; issueIid: number | null;
  trigger: TriggerType;
  sourceBranch: string | null; targetBranch: string | null; sourceProjectId: number | null;
  headSha: string | null; generation: number | null; workspacePath: string | null; payloadJson: unknown;
  triggerActorJson: unknown; approvalActorJson: unknown; runOwner: string | null; runClaimUntil: Date | null;
  runnerExecutionJson: unknown;
  /** Read only while holding the Task lock; never part of the frozen facts. */
  lifecycleHeadChanged?: boolean;
  lifecycleHeadSha?: string;
}
interface ControlRow { taskId: string; revision: number; epoch: number; mode: TaskControlMode; bindingHash: string; stateJson: unknown }

export interface TaskControlJournalBatch {
  afterOffset: string; nextOffset: string; afterSequence: number; nextSequence: number; batchHash: string;
  actions: TaskControlAction[];
  /** Trusted projection of complete, already-redacted Codex stdout frames.
   * Raw RPC envelopes, request/input parameters and stderr are not accepted. */
  logs: { turnId: string; epoch: number; stream: "stdout"; message: string }[];
  usage?: TaskControlUsageSample[];
}

export function taskControlJournalBatchHash(batch: Omit<TaskControlJournalBatch, "batchHash">): string { return taskControlHash(batch); }

function assertJournalBatch(batch: TaskControlJournalBatch): void {
  cursor(batch.afterOffset); cursor(batch.nextOffset); integer(batch.afterSequence); integer(batch.nextSequence); digest(batch.batchHash);
  if (!Array.isArray(batch.actions) || !Array.isArray(batch.logs) || (batch.usage !== undefined && !Array.isArray(batch.usage)) || (batch.usage?.length ?? 0) > 100 || batch.actions.length > 100 || batch.logs.length > 100 || batch.nextSequence < batch.afterSequence || batch.nextSequence - batch.afterSequence > 100 || BigInt(batch.nextOffset) < BigInt(batch.afterOffset) || Buffer.byteLength(JSON.stringify(batch)) > 1024 * 1024) fail("journal_batch_limit");
  const { batchHash: _hash, ...body } = batch;
  if (taskControlJournalBatchHash(body) !== batch.batchHash) fail("journal_batch_hash_changed");
  if (batch.actions.some(action => action.kind === "claim_completion")) fail("completion_requires_durable_journal");
  if (batch.actions.some(action => action.kind === "quiescence")) fail("quiescence_requires_durable_journal");
  if (batch.actions.some(action => !nativeObservationAction(action))) fail("journal_action_not_observation");
  if ((batch.nextSequence === batch.afterSequence && (batch.nextOffset !== batch.afterOffset || batch.actions.length || batch.logs.length || batch.usage?.length)) || (batch.nextSequence > batch.afterSequence && BigInt(batch.nextOffset) <= BigInt(batch.afterOffset))) fail("journal_cursor_changed");
  let usageSequence = batch.afterSequence;
  for (const sample of batch.usage ?? []) {
    integer(sample.journalSequence);
    if (sample.journalSequence <= usageSequence || sample.journalSequence > batch.nextSequence) fail("usage_sequence_changed");
    usageSequence = sample.journalSequence;
  }
}

function assertKnownTurn(state: TaskControlState, turnId: string, epoch: number): void {
  id(turnId); integer(epoch);
  if (state.nativeLaunchReceipt?.initialTurnId === turnId && epoch === 0) return;
  if (!state.operations.some(operation => operation.turnId === turnId && operation.epoch === epoch && operation.startReceiptHash)) fail("log_turn_binding_changed");
}

function knownTurnMode(state: TaskControlState, turnId: string, epoch: number): "AUTO" | "HUMAN" {
  assertKnownTurn(state, turnId, epoch);
  if (state.nativeLaunchReceipt?.initialTurnId === turnId) return "AUTO";
  return state.operations.find(value => value.turnId === turnId && value.epoch === epoch)!.kind === "return" ? "AUTO" : "HUMAN";
}

function finalUsageHash(state: TaskControlState, turnId: string, epoch: number): string {
  const turn = state.usage?.turns.find(value => value.turnId === turnId && value.epoch === epoch);
  // A failed AUTO turn may be rejected before any model call (e.g. a revoked
  // credential); its receipt binds explicit zero usage instead of none.
  const active = state.activeTurn;
  if (!turn && active?.id === turnId && active.epoch === epoch && active.kind === "AUTO" && active.status === "failed") {
    return taskControlHash({ nativeHash: state.usage!.nativeHash, turnId, epoch, mode: "AUTO", model: state.launch.model, totals: {
      inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 } });
  }
  if (!turn || turn.mode !== "AUTO" || turn.totals.totalTokens <= 0) return fail("final_auto_usage_required");
  return taskControlHash({ nativeHash: state.usage!.nativeHash, turnId, epoch, mode: "AUTO", model: state.launch.model, totals: turn.totals });
}

/**
 * Usage the final report carries for the frozen final AUTO turn. A failed turn
 * that ended before any model call (e.g. a rejected credential) has no usage
 * turn; finalUsageHash binds explicit zero for exactly that case, so the report
 * carries zero too instead of dereferencing a missing turn.
 */
export function finalAutoReportUsage(state: TaskControlState): TaskControlTokenTotals {
  const final = state.completion;
  if (!state.usage || !final || final.usageHash !== finalUsageHash(state, final.turnId, final.epoch)) fail("final_auto_usage_provenance_required");
  const turn = state.usage.turns.find(value => value.turnId === final.turnId && value.epoch === final.epoch);
  return structuredClone(turn?.totals ?? zeroTokens());
}

/** The journal sequence has already advanced in this transaction. Only the
 * confirmed raw thread counter is subtracted; counters never reset to zero. */
export function reduceTaskControlUsage(previous: TaskControlState, sample: TaskControlUsageSample): { state: TaskControlState; delta: TaskControlTokenTotals; mode: "AUTO" | "HUMAN" } {
  assertState(previous); id(sample.turnId); integer(sample.epoch); digest(sample.eventId); integer(sample.journalSequence); tokenTotals(sample.threadTotal);
  if (!previous.usage) fail("usage_baseline_required");
  if (previous.completion || previous.failure) fail("completion_usage_provenance_frozen");
  if (sample.model !== previous.launch.model) fail("usage_model_changed");
  if (sample.journalSequence <= previous.usage.lastSequence || sample.journalSequence > (previous.journal?.lastSequence ?? 0)) fail("usage_sequence_changed");
  const mode = knownTurnMode(previous, sample.turnId, sample.epoch), bodyHash = taskControlHash(sample);
  const saved = previous.usage.receipts.find(value => value.eventId === sample.eventId);
  if (saved && saved.bodyHash !== bodyHash) fail("usage_event_changed");
  const delta = zeroTokens();
  for (const field of TOKEN_FIELDS) {
    if (sample.threadTotal[field] < previous.usage.threadTotal[field]) fail("usage_outcome_unconfirmed");
    delta[field] = sample.threadTotal[field] - previous.usage.threadTotal[field];
  }
  tokenTotals(delta);
  if (delta.totalTokens === 0 && TOKEN_FIELDS.some(field => delta[field] !== 0)) fail("usage_outcome_unconfirmed");
  const state = structuredClone(previous), usage = state.usage!;
  usage.threadTotal = structuredClone(sample.threadTotal); usage.lastSequence = sample.journalSequence;
  usage.receipts.push({ eventId: sample.eventId, bodyHash, sequence: sample.journalSequence });
  if (usage.receipts.length > 64) usage.receipts.shift();
  if (delta.totalTokens > 0) {
    let turn = usage.turns.find(value => value.turnId === sample.turnId && value.epoch === sample.epoch);
    if (!turn) { turn = { turnId: sample.turnId, epoch: sample.epoch, mode, totals: zeroTokens(), events: 0 }; usage.turns.push(turn); }
    turn.totals = addTokens(turn.totals, delta); turn.events++;
  }
  return { state: changed(state), delta, mode };
}

function assertCompleteCodexStdout(log: TaskControlJournalBatch["logs"][number]): Record<string, unknown> {
  if (log.stream !== "stdout" || typeof log.message !== "string") fail("complete_codex_stdout_required");
  let frame: unknown;
  try { frame = JSON.parse(log.message); } catch { return fail("complete_codex_stdout_required"); }
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) fail("complete_codex_stdout_required");
  const event = frame as Record<string, unknown>;
  if (typeof event.type !== "string" || !["thread.started", "turn.started", "turn.completed", "turn.failed", "item.started", "item.updated", "item.completed", "error", "controlled.output.delta"].includes(event.type)) fail("complete_codex_stdout_required");
  if (event.usage !== undefined || event.token_usage !== undefined || event.tokenUsage !== undefined) fail("usage_projection_required");
  if (event.type === "controlled.output.delta" && (Object.keys(event).length !== 4 || (event.kind !== "assistant" && event.kind !== "command") || typeof event.item_id !== "string" || !event.item_id || typeof event.text !== "string")) fail("complete_codex_stdout_required");
  return event;
}

function factsHash(task: TaskFacts): string {
  const provider = providerResolvedFromTask({ payload: task.payloadJson });
  const execution = task.runnerExecutionJson as { backend?: unknown; execution?: unknown } | null;
  return taskControlHash({ id: task.id, agent: task.agent, projectId: task.projectId, mergeRequestIid: task.mergeRequestIid, issueIid: task.issueIid,
    headSha: task.headSha, generation: task.generation, workspacePath: task.workspacePath, actor: task.approvalActorJson ?? task.triggerActorJson,
    provider: provider ? { actual: provider.actual, credentialId: provider.credentialId ?? null, nativeMethod: provider.nativeMethod ?? null, model: provider.model ?? null } : null,
    execution: execution ? { backend: execution.backend ?? null, execution: execution.execution ?? null } : null });
}

function assertTaskLaunch(task: TaskFacts, launch: TaskControlLaunch): void {
  const actor = (task.approvalActorJson ?? task.triggerActorJson) as { gitlabUserId?: unknown } | null;
  const provider = providerResolvedFromTask({ payload: task.payloadJson });
  if (task.agent !== "codex" || task.id !== launch.taskId || actor?.gitlabUserId !== launch.userId || provider?.actual !== launch.provider || provider?.credentialId !== launch.credentialId || (provider.model !== undefined && provider.model !== launch.model) || task.workspacePath !== (launch.sourceWorkspacePath ?? launch.cwd)) fail("task_launch_binding_changed");
  if (launch.backend === "docker" && task.runnerExecutionJson !== null) fail("initial_execution_binding_changed");
  if (launch.backend === "ax") {
    const checkpoint = task.runnerExecutionJson as { backend?: unknown; execution?: { task?: { name?: unknown; atespace?: unknown }; executionId?: unknown; requestHash?: unknown } } | null;
    if (checkpoint?.backend !== "ax" || checkpoint.execution?.task?.name !== launch.route.name || checkpoint.execution.task.atespace !== launch.route.atespace || checkpoint.execution.executionId !== launch.initialExecutionId || checkpoint.execution.requestHash !== launch.initialRequestHash) fail("initial_execution_binding_changed");
  }
  const scope = launch.writeScope;
  if (scope && (task.trigger !== scope.trigger || !taskWritesToRepo({ trigger: task.trigger }) || task.projectId !== scope.projectId
    || task.mergeRequestIid !== scope.mergeRequestIid || task.issueIid !== null || task.headSha !== scope.headSha || task.generation !== scope.generation
    || task.sourceBranch !== scope.sourceBranch || task.targetBranch !== scope.targetBranch
    || task.sourceProjectId !== null && task.sourceProjectId !== scope.sourceProjectId)) fail("task_write_scope_changed");
}

/** Postflight replaces the checkpoint. Its caller must first validate the
 * confirmed normal-stop record supplying this original execution; the Task's
 * frozen actor/provider/workspace/head/generation are still checked exactly. */
export function assertTaskControlTaskSnapshot(task: Task, state: TaskControlState, initialExecution: ControlledRuntimeRecord["plan"]["execution"]): void {
  const facts: TaskFacts = { id: task.id, status: task.status, agent: task.agent, trigger: task.trigger,
    projectId: task.project.id, projectPath: task.project.pathWithNamespace, mergeRequestIid: task.mergeRequest?.iid ?? null,
    sourceBranch: task.mergeRequest?.sourceBranch ?? null, targetBranch: task.mergeRequest?.targetBranch ?? null,
    sourceProjectId: task.mergeRequest?.sourceProject?.id ?? null, issueIid: task.issue?.iid ?? null, headSha: task.headSha ?? null,
    generation: task.generation ?? null, workspacePath: task.workspacePath ?? null, payloadJson: task.payload,
    triggerActorJson: task.triggerActor ?? null, approvalActorJson: task.approvalActor ?? null,
    runOwner: task.runOwner ?? null, runClaimUntil: task.runClaimUntil ? new Date(task.runClaimUntil) : null,
    runnerExecutionJson: { backend: "ax", execution: initialExecution } };
  validateLaunch(state.launch);
  assertTaskLaunch(facts, state.launch);
  if (factsHash(facts) !== state.taskBindingHash) fail("task_binding_changed");
}

/** Same-generation HEAD movement does not revoke the original writer's
 * receipt authority. Existing native/initial facts must still come from its
 * frozen runtime. No scope is inferred or installed for an old launch. */
function assertExistingWriterObservation(task: TaskFacts, state: TaskControlState): void {
  if (!task.lifecycleHeadChanged) return;
  if (state.launch.backend !== "ax" || !state.launch.writeScope || !state.initial
    || !["DISPATCHING", "UNKNOWN", "ACKNOWLEDGED"].includes(state.initial.phase)) fail("merge_request_freshness_required");
  assertInitialSource(task, state, state.initial);
}

/** A receipt supplied by a caller is insufficient: it must match the runtime
 * frozen by the trusted bootstrap adapter in this same Task transaction. */
function assertInitialSource(task: TaskFacts, state: TaskControlState, input: Pick<TaskControlInitialTurnInput, "native" | "freshThreadReceiptHash">): void {
  assertInitialFrozen(state, input.native, input.freshThreadReceiptHash);
  const checkpoint = task.runnerExecutionJson as { phase?: unknown; processId?: unknown; controlledRuntime?: ControlledRuntimeRecord } | null;
  const record = state.launch.backend === "docker" ? state.runtime?.record : checkpoint?.controlledRuntime;
  if (!record || record.version !== 1 || record.phase !== "running" || !record.processId || record.processId !== input.native.processId
    || !isDeepStrictEqual(record.plan?.launch, state.launch) || record.plan?.execution?.executionId !== state.launch.initialExecutionId
    || record.plan?.execution?.requestHash !== state.launch.initialRequestHash || !record.frozen || !record.isolationRoles || record.frozen.freshThread !== true
    || !isDeepStrictEqual(record.frozen.native, input.native) || record.frozen.threadStartReceiptHash !== input.freshThreadReceiptHash
    || record.initialize?.state !== "ACKNOWLEDGED" || record.threadStart?.state !== "ACKNOWLEDGED"
    || (state.launch.backend === "ax" && (checkpoint?.phase !== "running" || checkpoint.processId !== record.processId))) fail("initial_fresh_thread_required");
  assertRuntimeIsolation(record, state.launch);
}

/** One durable row; no new service, coordinator lease, or Task status semantics.
 * All mutation callbacks contain DB/domain work only, never runner I/O. */
export class PrismaTaskControlStore {
  constructor(private readonly db: PrismaClient, private readonly encryptionKey: Buffer | undefined) {}

  async get(taskId: string): Promise<TaskControlState | undefined> {
    id(taskId);
    const rows = await this.db.$queryRawUnsafe<ControlRow[]>('SELECT "taskId", "revision", "epoch", "mode", "bindingHash", "stateJson" FROM "TaskControl" WHERE "taskId" = $1', taskId);
    return rows[0] ? readControl(rows[0]) : undefined;
  }

  async getRuntime(taskId: string): Promise<ControlledRuntimeSnapshot | undefined> {
    const state = await this.get(taskId);
    return state?.runtime && structuredClone(state.runtime);
  }

  /** Private Docker persistence. A prepared intent and frozen launch exist in
   * one row before upload/start; unknown commit acknowledgements are not retried. */
  async compareAndSetRuntime(input: TaskControlClaim & { expectedRevision: number | undefined; record: ControlledRuntimeRecord; assertTransition: RuntimeTransitionValidator }): Promise<ControlledRuntimeSnapshot> {
    if (!input.record?.plan?.launch) fail("invalid_runtime_record");
    const record = structuredClone(input.record), launch = record.plan.launch;
    validateLaunch(launch); assertRuntimeSnapshot({ revision: 0, record }, launch);
    return this.transaction(async tx => {
      const task = await lockTask(tx, input);
      assertTaskLaunch(task, launch);
      const rows = await tx.$queryRawUnsafe<ControlRow[]>('SELECT * FROM "TaskControl" WHERE "taskId" = $1 FOR UPDATE', input.taskId);
      const previous = rows[0] ? readControl(rows[0]) : undefined;
      if (previous && (!isDeepStrictEqual(previous.launch, launch) || previous.taskBindingHash !== factsHash(task))) fail("runtime_task_binding_changed");
      if (previous && !previous.runtime) assertPristineRuntimeInstall(previous);
      if (previous?.runtime && !previous.runtime.record.isolationRoles && record.isolationRoles) assertPristineRuntimeInstall(previous);
      const runtime = nextRuntimeSnapshot(previous?.runtime, input.expectedRevision, record, input.assertTransition);
      const state = previous ? structuredClone(previous) : createTaskControl(launch, factsHash(task));
      state.runtime = runtime;
      if (previous) changed(state); else assertState(state);
      await assertLiveTaskClaim(tx, input);
      if (!previous) {
        await tx.$executeRawUnsafe('INSERT INTO "TaskControl" ("taskId", "revision", "epoch", "mode", "bindingHash", "stateJson", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6::jsonb, clock_timestamp())', state.taskId, state.revision, state.epoch, state.mode, state.bindingHash, JSON.stringify(state));
      } else {
        const count = await tx.$executeRawUnsafe('UPDATE "TaskControl" SET "revision" = $2, "stateJson" = $3::jsonb, "updatedAt" = clock_timestamp() WHERE "taskId" = $1 AND "revision" = $4', input.taskId, state.revision, JSON.stringify(state), previous.revision);
        if (count !== 1) fail("control_revision_changed");
      }
      return structuredClone(runtime);
    });
  }

  async registerLaunch(input: TaskControlClaim & { launch: TaskControlLaunch }): Promise<TaskControlState> {
    validateLaunch(input.launch);
    return this.transaction(async tx => {
      const task = await lockTask(tx, input);
      assertTaskLaunch(task, input.launch);
      const rows = await tx.$queryRawUnsafe<ControlRow[]>('SELECT * FROM "TaskControl" WHERE "taskId" = $1 FOR UPDATE', input.taskId);
      if (rows[0]) {
        const state = readControl(rows[0]);
        if (!isDeepStrictEqual(state.launch, input.launch) || state.taskBindingHash !== factsHash(task)) fail("launch_already_frozen");
        await assertLiveTaskClaim(tx, input);
        return state;
      }
      const state = createTaskControl(input.launch, factsHash(task));
      await assertLiveTaskClaim(tx, input);
      await tx.$executeRawUnsafe('INSERT INTO "TaskControl" ("taskId", "revision", "epoch", "mode", "bindingHash", "stateJson", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6::jsonb, clock_timestamp())', state.taskId, state.revision, state.epoch, state.mode, state.bindingHash, JSON.stringify(state));
      return state;
    });
  }

  /** Watch callers use get(), never registerLaunch/request(). */
  async request(input: TaskControlClaim & { kind: ControlRequestKind; request: TaskControlRequest }): Promise<TaskControlState> {
    return this.mutate(input, state => requestTaskControl(state, input.kind, input.request, this.encryptionKey), input.kind === "withdraw_takeover");
  }

  async apply(input: TaskControlClaim & { action: TaskControlAction }): Promise<TaskControlState> {
    return this.mutate(input, async (state, tx, task) => {
      if (input.action.kind === "reject_fenced_takeover") {
        const proof = input.action.proof;
        if (proof.runOwner !== input.runOwner || task.lifecycleHeadSha !== proof.finalHeadSha) fail("writer_head_proof_changed");
        const lifecycle = await tx.$queryRawUnsafe<{ status: string; headSha: string | null; generation: number }[]>(
          'SELECT status, "headSha", generation FROM "MergeRequestLifecycle" WHERE "projectId" = $1 AND "mergeRequestIid" = $2 FOR SHARE NOWAIT', task.projectId, task.mergeRequestIid);
        if (lifecycle[0]?.status !== "OPEN" || lifecycle[0]?.generation !== proof.generation || lifecycle[0]?.headSha !== proof.finalHeadSha) fail("writer_head_proof_changed");
      }
      return reduceTaskControl(state, input.action);
    }, nativeObservationAction(input.action));
  }

  async registerInitialTurn(input: TaskControlClaim & TaskControlInitialTurnInput): Promise<TaskControlState> {
    return this.mutate(input, (state, _tx, task) => {
      assertInitialSource(task, state, input);
      return registerTaskControlInitialTurn(state, input, this.encryptionKey);
    });
  }

  async claimInitialTurn(input: TaskControlClaim): Promise<TaskControlInitialTurnDispatch> {
    let command: TaskControlInitialTurnDispatch | undefined;
    await this.mutate(input, state => {
      const claimed = claimTaskControlInitialTurn(state, this.encryptionKey);
      command = claimed.command; return claimed.state;
    });
    return command!;
  }

  async markInitialTurnUnknown(input: TaskControlClaim): Promise<TaskControlState> {
    return this.mutate(input, state => markTaskControlInitialTurnUnknown(state), true);
  }

  /** Root supplies a verified durable operation-receipt, never the immediate
   * dispatch acknowledgement. The same action can lead an atomic journal batch. */
  async acknowledgeInitialTurn(input: TaskControlClaim & TaskControlInitialTurnAcknowledgement): Promise<TaskControlState> {
    return this.apply({ ...input, action: { kind: "initial_turn_ack", native: input.native, bridgeOpId: input.bridgeOpId,
      bridgeBodyHash: input.bridgeBodyHash, turnId: input.turnId, receiptHash: input.receiptHash } });
  }

  async claimDispatch(input: TaskControlClaim & { opId: string }): Promise<TaskControlDispatch> {
    let command: TaskControlDispatch | undefined;
    await this.mutate(input, state => {
      const dispatched = dispatchTaskControl(state, input.opId, this.encryptionKey);
      command = dispatched.command;
      return dispatched.state;
    });
    return command!;
  }

  async ingestBridgeBatch(input: TaskControlClaim & { batch: TaskControlJournalBatch }): Promise<TaskControlState> {
    assertJournalBatch(input.batch);
    return this.mutate(input, async (previous, tx, task) => {
      const batch = input.batch, before = previous.journal ?? { offset: "0", lastSequence: 0, lastLogCursor: "0", batches: [], turnLogs: [] };
      const duplicate = before.batches.find(value => value.afterOffset === batch.afterOffset && value.nextOffset === batch.nextOffset && value.afterSequence === batch.afterSequence && value.nextSequence === batch.nextSequence);
      if (duplicate) {
        if (duplicate.batchHash !== batch.batchHash) fail("journal_batch_changed");
        return previous;
      }
      if (batch.afterOffset !== before.offset || batch.afterSequence !== before.lastSequence) fail("journal_cursor_changed");
      if (batch.nextOffset === batch.afterOffset) return previous;
      if ((previous.completion || previous.failure) && batch.logs.length) fail("completion_log_provenance_frozen");
      if ((previous.completion || previous.failure) && batch.usage?.length) fail("completion_usage_provenance_frozen");
      if (previous.completion || previous.failure) fail("completion_journal_provenance_frozen");
      let state = structuredClone(previous);
      // A new native event invalidates the old process census even if this
      // batch has no control action or user-visible output. Invalidate before
      // reducing actions so an in-batch handoff cannot consume stale evidence.
      if (state.activeTurn) delete state.activeTurn.quiescence;
      for (const action of batch.actions) state = reduceTaskControl(state, action);
      state = structuredClone(state);
      state.journal = structuredClone(before);
      state.journal.offset = batch.nextOffset; state.journal.lastSequence = batch.nextSequence;
      for (const log of batch.logs) {
        assertCompleteCodexStdout(log); assertKnownTurn(state, log.turnId, log.epoch);
        const row = await tx.agentLog.create({ data: { taskId: input.taskId, stream: "stdout", message: log.message, controlTurnId: log.turnId, controlEpoch: log.epoch } });
        const sequence = row.sequence.toString();
        let turn = state.journal.turnLogs.find(value => value.turnId === log.turnId && value.epoch === log.epoch);
        if (!turn) { turn = { turnId: log.turnId, epoch: log.epoch, count: 0, firstCursor: sequence, lastCursor: sequence }; state.journal.turnLogs.push(turn); }
        turn.count++; turn.lastCursor = sequence; state.journal.lastLogCursor = sequence;
      }
      for (const sample of batch.usage ?? []) {
        const result = reduceTaskControlUsage(state, sample);
        state = result.state;
        if (result.delta.totalTokens === 0) continue;
        const row = await tx.agentLog.create({ data: { taskId: input.taskId, stream: "system", controlTurnId: sample.turnId, controlEpoch: sample.epoch,
          message: JSON.stringify({ type: "controlled.token_usage", mode: result.mode, epoch: sample.epoch, ...result.delta }) } });
        const actor = task.triggerActorJson as { username?: unknown } | null;
        await tx.tokenUsageEvent.create({ data: {
          id: taskControlHash({ taskId: input.taskId, bindingHash: state.bindingHash, usageEventId: sample.eventId }),
          logId: row.id, frameIndex: 0, taskId: task.id, projectId: task.projectId, projectPath: task.projectPath,
          source: state.native!.threadId, model: state.launch.model, agent: task.agent,
          triggerActorUsername: typeof actor?.username === "string" ? actor.username : undefined, timestamp: row.timestamp,
          inputTokens: BigInt(result.delta.inputTokens), cachedInputTokens: BigInt(result.delta.cachedInputTokens),
          outputTokens: BigInt(result.delta.outputTokens), totalTokens: BigInt(result.delta.totalTokens),
          controlTurnId: sample.turnId, controlEpoch: sample.epoch, controlMode: result.mode,
        } });
        state.journal!.lastLogCursor = row.sequence.toString();
      }
      state.journal!.batches.push({ afterOffset: batch.afterOffset, nextOffset: batch.nextOffset, afterSequence: batch.afterSequence, nextSequence: batch.nextSequence, batchHash: batch.batchHash });
      if (state.journal!.batches.length > 64) state.journal!.batches.shift();
      return changed(state);
    }, true);
  }

  /** Final/retry reporting can read only the frozen final AUTO turn. The
   * provenance count also detects retention/manual deletion or truncation. */
  async getControlledReportLogs(input: { taskId: string; turnId: string; epoch: number; logCursor: string }): Promise<AgentLog[]> {
    id(input.taskId); id(input.turnId); integer(input.epoch); cursor(input.logCursor);
    const state = await this.get(input.taskId), final = state?.completion;
    if (!state || !final || final.turnId !== input.turnId || final.epoch !== input.epoch || final.logCursor !== input.logCursor) fail("final_auto_log_provenance_required");
    const saved = state.journal?.turnLogs.find(value => value.turnId === final.turnId && value.epoch === final.epoch);
    if (!saved || !saved.count || saved.lastCursor !== final.logCursor) fail("report_logs_unavailable");
    // Count/cursor/byte limits apply to every original row, including live
    // deltas. Page the raw rows in one stable snapshot, retaining only full
    // report frames so long streamed answers do not hit the old 5000-row cap.
    const { logs, lastTimestamp } = await this.db.$transaction(async tx => {
      const logs: AgentLog[] = [];
      let count = 0, bytes = 0, after = 0n, firstCursor: string | undefined, lastCursor: string | undefined, lastTimestamp: Date | undefined;
      for (;;) {
        const rows = await tx.agentLog.findMany({ where: { taskId: input.taskId, controlTurnId: final.turnId, controlEpoch: final.epoch, stream: "stdout",
          sequence: { gt: after, lte: BigInt(final.logCursor) } }, orderBy: { sequence: "asc" }, take: Math.min(250, saved.count - count + 1) });
        if (!rows.length) break;
        for (const row of rows) {
          count++; bytes += Buffer.byteLength(row.message);
          if (count > saved.count || bytes > 8 * 1024 * 1024) fail("report_logs_unavailable");
          firstCursor ??= row.sequence.toString(); lastCursor = row.sequence.toString(); lastTimestamp = row.timestamp; after = row.sequence;
          const frame = assertCompleteCodexStdout({ turnId: final.turnId, epoch: final.epoch, stream: "stdout", message: row.message });
          if (frame.type !== "controlled.output.delta") {
            if (logs.length >= 5000) fail("report_logs_unavailable");
            logs.push({ id: row.id, taskId: row.taskId, stream: "stdout", message: row.message, timestamp: row.timestamp.toISOString() });
          }
        }
        if (rows.length < 250) break;
      }
      if (count !== saved.count || firstCursor !== saved.firstCursor || lastCursor !== saved.lastCursor) fail("report_logs_unavailable");
      return { logs, lastTimestamp: lastTimestamp! };
    }, { isolationLevel: "RepeatableRead", timeout: 15_000 });
    if (state.usage) {
      const usage = finalAutoReportUsage(state);
      // This aggregate represents an already confirmed completed AUTO turn,
      // not a live usage notification or the cumulative thread history.
      logs.push({ id: `controlled-usage-${final.usageHash}`, taskId: input.taskId, stream: "stdout", timestamp: lastTimestamp.toISOString(),
        message: JSON.stringify({ type: "turn.completed", model: state.launch.model, usage: {
          input_tokens: usage.inputTokens, cached_input_tokens: usage.cachedInputTokens, cache_write_input_tokens: usage.cacheWriteInputTokens,
          output_tokens: usage.outputTokens, reasoning_output_tokens: usage.reasoningOutputTokens, total_tokens: usage.totalTokens,
        } }) + "\n" });
    }
    if (logs.reduce((bytes, log) => bytes + Buffer.byteLength(log.message), 0) > 8 * 1024 * 1024) fail("report_logs_unavailable");
    return logs;
  }

  /** Read the same durable accounting used by the ledger/report selector;
   * controlled tasks do not reparse cumulative native history from zero. */
  async getControlledUsageTotals(taskId: string): Promise<{ AUTO: TaskControlTokenTotals; HUMAN: TaskControlTokenTotals; turns: TaskControlUsageTurn[]; finalAuto?: TaskControlUsageTurn } | undefined> {
    const state = await this.get(taskId);
    if (!state?.usage) return undefined;
    const result = { AUTO: zeroTokens(), HUMAN: zeroTokens(), turns: structuredClone(state.usage.turns) };
    for (const turn of result.turns) result[turn.mode] = addTokens(result[turn.mode], turn.totals);
    const finalAuto = state.completion ? result.turns.find(turn => turn.turnId === state.completion!.turnId && turn.epoch === state.completion!.epoch) : undefined;
    return { ...result, ...(finalAuto ? { finalAuto } : {}) };
  }

  private async mutate(input: TaskControlClaim, transition: (state: TaskControlState, tx: Prisma.TransactionClient, task: TaskFacts) => TaskControlState | Promise<TaskControlState>, nativeObservation = false): Promise<TaskControlState> {
    return this.transaction(async tx => {
      const task = await lockTask(tx, input, nativeObservation);
      const rows = await tx.$queryRawUnsafe<ControlRow[]>('SELECT * FROM "TaskControl" WHERE "taskId" = $1 FOR UPDATE', input.taskId);
      if (!rows[0]) fail("durable_control_required");
      const previous = readControl(rows[0]);
      assertTaskLaunch(task, previous.launch);
      if (factsHash(task) !== previous.taskBindingHash) fail("task_binding_changed");
      if (nativeObservation) assertExistingWriterObservation(task, previous);
      if (previous.initial) assertInitialSource(task, previous, previous.initial);
      const next = await transition(previous, tx, task);
      if (next.initial) assertInitialSource(task, next, next.initial);
      // clock_timestamp() is checked again immediately before the write. A
      // blocked transaction must not commit after its coordinator lease expires.
      await assertLiveTaskClaim(tx, input);
      if (next === previous) return previous;
      const count = await tx.$executeRawUnsafe('UPDATE "TaskControl" SET "revision" = $2, "epoch" = $3, "mode" = $4, "stateJson" = $5::jsonb, "updatedAt" = clock_timestamp() WHERE "taskId" = $1 AND "revision" = $6', input.taskId, next.revision, next.epoch, next.mode, JSON.stringify(next), previous.revision);
      if (count !== 1) fail("control_revision_changed");
      // Watchers (CLI, console) only see the log, so each mode change is one
      // system row. It carries no turn and leaves journal.turnLogs and
      // lastLogCursor alone: report provenance counts per-turn stdout rows only.
      if (next.mode !== previous.mode) {
        await tx.agentLog.create({ data: { taskId: input.taskId, stream: "system",
          message: JSON.stringify({ type: "controlled.mode", from: previous.mode, to: next.mode, epoch: next.epoch }) } });
      }
      return next;
    });
  }

  private async transaction<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.db.$transaction(operation, { isolationLevel: "Serializable" }); }
      catch (error) {
        // Only PostgreSQL's confirmed serialization/deadlock rollback is safe
        // to retry. Unknown commit acknowledgements must propagate unchanged.
        if (attempt >= 2 || !confirmedRollback(error)) throw error;
      }
    }
  }
}

function confirmedRollback(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  if (error.code === "P2034") return true;
  // Raw SQL uses P2010 plus the PostgreSQL SQLSTATE rather than P2034.
  if (error.code !== "P2010" || !("meta" in error) || !error.meta || typeof error.meta !== "object" || !("code" in error.meta)) return false;
  return error.meta.code === "40001" || error.meta.code === "40P01";
}

function readControl(row: ControlRow): TaskControlState {
  const state = row.stateJson as TaskControlState;
  assertState(state);
  if (row.taskId !== state.taskId || row.revision !== state.revision || row.epoch !== state.epoch || row.mode !== state.mode || row.bindingHash !== state.bindingHash) fail("saved_columns_changed");
  return state;
}

async function lockTask(tx: Prisma.TransactionClient, input: TaskControlClaim, nativeObservation = false): Promise<TaskFacts> {
  id(input.taskId); id(input.runOwner);
  const tasks = await tx.$queryRawUnsafe<Array<TaskFacts & { privateReviewQuestion: boolean }>>('SELECT id, status::text, agent::text, trigger::text, "privateReviewQuestion", "projectId", "projectPath", "mergeRequestIid", "sourceBranch", "targetBranch", "sourceProjectId", "issueIid", "headSha", generation, "workspacePath", "payloadJson", "triggerActorJson", "approvalActorJson", "runOwner", "runClaimUntil", "runnerExecutionJson" FROM "Task" WHERE id = $1 FOR UPDATE', input.taskId);
  const task = tasks[0];
  if (!task || task.privateReviewQuestion || task.status !== "RUNNING" || isAxWorkerStopOwner(task.runOwner)) fail("running_task_required");
  await assertLiveTaskClaim(tx, input);
  if (task.mergeRequestIid !== null) {
    const lifecycles = await tx.$queryRawUnsafe<{ status: string; headSha: string | null; generation: number }[]>('SELECT status, "headSha", generation FROM "MergeRequestLifecycle" WHERE "projectId" = $1 AND "mergeRequestIid" = $2', task.projectId, task.mergeRequestIid);
    const lifecycle = lifecycles[0];
    if (!lifecycle || lifecycle.status !== "OPEN" || lifecycle.generation !== task.generation) fail("merge_request_freshness_required");
    if (lifecycle.headSha !== task.headSha) {
      if (!nativeObservation || typeof lifecycle.headSha !== "string" || !/^[a-f0-9]{40}$/.test(lifecycle.headSha)) fail("merge_request_freshness_required");
      task.lifecycleHeadChanged = true;
      task.lifecycleHeadSha = lifecycle.headSha;
    }
  }
  return task;
}

async function assertLiveTaskClaim(tx: Prisma.TransactionClient, input: TaskControlClaim): Promise<void> {
  const live = await tx.$queryRawUnsafe<{ live: boolean }[]>('SELECT "runOwner" = $2 AND "runClaimUntil" > clock_timestamp() AS live FROM "Task" WHERE id = $1', input.taskId, input.runOwner);
  if (!live[0]?.live) fail("live_task_claim_required");
}

/** The finalized original AUTO turn ended failed (for example a rejected
 * credential): the agent exits 1, yet its stopped writer is still proven. */
export function failedFinalTurn(state: TaskControlState): boolean {
  return !!state.completion && state.activeTurn?.id === state.completion.turnId && state.activeTurn.status === "failed";
}
