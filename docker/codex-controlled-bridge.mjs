// Private, single-use stdio owner. This is not a public control or shell endpoint.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { codexControlledTaskChildEnvironment } from "./codex-controlled-environment.mjs";

const VERSION = 1;
const MAX_INPUT = 1024 * 1024;
// The initial task prompt can exceed the human-control input budget. Both its
// UTF-8 bytes and escaped command have independent limits; neither is clipped.
const MAX_COMMAND = 2 * 1024 * 1024 + 1024;
const MAX_FRAME = 2 * 1024 * 1024 + 64 * 1024;
const MAX_LAUNCH = 64 * 1024;
const MAX_RECORD = 1024 * 1024;
const MAX_RESPONSE = MAX_RECORD + 64 * 1024;
const MAX_JOURNAL = 64 * 1024 * 1024;
const MAX_OPERATIONS = 512;
// Retain the native app server's task-local agent support. Account plugins/apps
// remain disabled because their processes are outside the task's ownership.
const NATIVE_ARGS = [
  "app-server", "--stdio", "--disable", "multi_agent", "--disable", "plugins", "--disable", "remote_plugin", "--disable", "apps",
];
const MAX_CHILDREN = 64;
const MAX_CHILD_RECORDS = 32;
const CHILD_READ_RETRY_DELAYS_MS = [250, 1000, 2500];
// The native recorder can spend two five-second Git reads before writing a fresh header.
const CHILD_HEADER_RETRY_DELAYS_MS = [250, 1250, 9000];
const NON_WRITING_ITEMS = ["userMessage", "agentMessage", "reasoning", "hookPrompt", "plan", "contextCompaction"];
const passiveChildNotice = record => record.kind === "native-child-evidence" && (record.method === "thread/closed" ||
  (record.method === "thread/status/changed" && ["idle", "notLoaded"].includes(record.status)) || (record.method === "turn/completed" && record.replay === true));
const nativeId = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/u.test(value);
const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
const canonical = (value) => JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// Fixed Codex 0.174 thread/read error paths. Keep only a code from this list:
// RPC messages can contain private workspace paths, thread IDs or store data.
function childReadInternalFailure(message) {
  if (typeof message !== "string") return "other";
  if (message.startsWith("failed to read pending thread metadata: ")) return "pending_metadata";
  if (message === "cannot encode thread cwd: path contains invalid UTF-8") return "cwd_encoding";
  const storePrefix = "failed to read thread: thread-store internal error: ";
  if (!message.startsWith(storePrefix)) return "other";
  const reason = message.slice(storePrefix.length);
  if (reason.startsWith("failed to read thread metadata for ")) return "stored_metadata_query";
  if (reason.startsWith("session metadata ") && reason.includes(" belongs to thread ")) return "rollout_header_thread_mismatch";
  if (reason.startsWith("failed to read session metadata ")) {
    if (reason.includes(": rollout at ") && reason.endsWith(" is empty")) return "rollout_header_empty";
    if (reason.includes(": rollout at ") && reason.endsWith(" does not start with session metadata")) return "rollout_header_out_of_order";
    if (reason.endsWith(" (os error 2)")) return "rollout_header_missing_file";
    if (reason.endsWith(" (os error 13)")) return "rollout_header_permission_denied";
    return "rollout_header_read";
  }
  if (reason.startsWith("failed to read thread id from ")) return "rollout_thread_id";
  return "stored_thread_other";
}
function childRolloutHeaderPending(message, threadId) {
  if (typeof message !== "string" || message.length > 16 * 1024) return false;
  // Both Rust layers report the same path. Only ordinary fresh rollouts use
  // the thread UUID as the sole ID in the filename.
  const error = /^failed to read thread: thread-store internal error: failed to read session metadata (\/[^\x00-\x1f\x7f]+): rollout at \1 is empty$/u.exec(message);
  if (!error || error[0] !== message) return false;
  const file = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/u.exec(path.basename(error[1]));
  return file !== null && file[1] === threadId;
}
// User-message echoes are input provenance, not report output. Hash them before
// any durable append or deferred queue, so a large initial prompt cannot double
// the journal budget or retain its plaintext outside the encrypted intent.
function journalMessage(message) {
  const item = (value) => {
    if (!object(value)) return value;
    if (["collabAgentToolCall", "subAgentActivity"].includes(value.type)) return { type: value.type, id: value.id };
    if (value.type !== "userMessage") return value;
    if (typeof value.id !== "string" || !Array.isArray(value.content)) fail("native_user_message_invalid");
    const content = canonical(value.content);
    return { type: value.type, id: value.id, contentSha256: hash(content), contentBytes: Buffer.byteLength(content) };
  };
  const turn = (value) => {
    if (!object(value) || value.items === undefined) return value;
    if (!Array.isArray(value.items)) fail("native_turn_items_invalid");
    return { ...value, items: value.items.map(item) };
  };
  const thread = (value) => {
    if (!object(value) || value.turns === undefined) return value;
    if (!Array.isArray(value.turns)) fail("native_thread_turns_invalid");
    return { ...value, turns: value.turns.map(turn) };
  };
  const section = (value) => !object(value) ? value : {
    ...value,
    ...(value.item === undefined ? {} : { item: item(value.item) }),
    ...(value.turn === undefined ? {} : { turn: turn(value.turn) }),
    ...(value.thread === undefined ? {} : { thread: thread(value.thread) }),
  };
  return { ...message,
    ...(message.params === undefined ? {} : { params: section(message.params) }),
    ...(message.result === undefined ? {} : { result: section(message.result) }),
  };
}
function exact(value, keys) {
  if (!object(value) || Object.keys(value).some((key) => !keys.includes(key))) fail("invalid_shape");
}
function text(value, max = 256) {
  if (typeof value !== "string" || !value.length || Buffer.byteLength(value) > max || value.includes("\0")) fail("invalid_text");
  return value;
}
function safeDirectory(value) {
  text(value, 4096);
  if (!path.isAbsolute(value) || path.normalize(value) !== value || fs.realpathSync(value) !== value) fail("unsafe_path");
  const info = fs.lstatSync(value);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.()) fail("unsafe_directory");
  return value;
}
function entryExists(filename) {
  try { fs.lstatSync(filename); return true; } catch (error) { if (error.code === "ENOENT") return false; throw error; }
}
function privateHome(home) {
  let entries = 0;
  const visit = (directory) => {
    for (const name of fs.readdirSync(directory)) {
      if (++entries > 4096) fail("private_home_entry_limit");
      const filename = path.join(directory, name), info = fs.lstatSync(filename);
      if (info.isSymbolicLink() || info.uid !== process.getuid?.()) fail("unsafe_private_home");
      if (info.isDirectory()) { safeDirectory(filename); visit(filename); }
      else if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.nlink !== 1) fail("unsafe_private_home");
    }
  };
  visit(home); // Metadata checks only: never read credential/config contents.
}
function safeFile(filename, maxBytes) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.uid !== process.getuid?.() || info.size > maxBytes) fail("unsafe_file");
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}
function syncDirectory(root) {
  const fd = fs.openSync(root, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function exclusiveFile(filename, value) {
  const fd = fs.openSync(filename, "wx", 0o600);
  try { fs.writeFileSync(fd, canonical(value) + "\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  syncDirectory(path.dirname(filename));
}
function birth(pid) {
  if (process.platform === "linux") {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    return { platform: "linux", pid, startTicks: fields[19], bootId: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() };
  }
  if (process.platform === "darwin") {
    return { platform: "darwin", pid, ps: execFileSync("/bin/ps", ["-p", String(pid), "-o", "pid=,ppid=,pgid=,lstart="], { encoding: "utf8" }).trim() };
  }
  fail("unsupported_process_identity");
}
function load(root, startup = false) {
  safeDirectory(root);
  const launchBytes = safeFile(path.join(root, "launch.json"), MAX_LAUNCH);
  let launch;
  try { launch = JSON.parse(launchBytes); } catch { fail("invalid_launch"); }
  exact(launch, ["version", "binding", "executable", "executableSha256", "sandbox", "environment", "reasoningEffort"]);
  exact(launch.binding, ["taskId", "userId", "credentialId", "provider", "modelProvider", "model", "cwd", "home"]);
  if (launch.version !== VERSION || !["read-only", "workspace-write", "danger-full-access"].includes(launch.sandbox)
    || launch.reasoningEffort !== undefined && !["low", "medium", "high", "xhigh"].includes(launch.reasoningEffort)) fail("invalid_launch");
  for (const key of ["taskId", "credentialId", "provider", "modelProvider", "model"]) text(launch.binding[key]);
  if (!Number.isSafeInteger(launch.binding.userId) || launch.binding.userId < 1) fail("invalid_user");
  safeDirectory(launch.binding.cwd); safeDirectory(launch.binding.home);
  const executable = text(launch.executable, 4096);
  if (!path.isAbsolute(executable) || path.normalize(executable) !== executable || !/^[a-f0-9]{64}$/.test(launch.executableSha256)) fail("executable_mismatch");
  if (startup) {
    privateHome(launch.binding.home);
    if (fs.realpathSync(executable) !== executable || !fs.lstatSync(executable).isFile() || hash(fs.readFileSync(executable)) !== launch.executableSha256) fail("executable_mismatch");
  }
  if (launch.environment !== undefined) {
    exact(launch.environment, ["sha256"]);
    if (!/^[a-f0-9]{64}$/.test(launch.environment.sha256 ?? "")) fail("invalid_environment_descriptor");
  }
  return { launch, bindingHash: hash(canonical(launch.binding)), launchHash: hash(launchBytes) };
}
function validateCommand(command, bindingHash) {
  const fields = {
    status: [], observe: ["afterOffset", "limit"], "execution-exit":["executionId","requestHash"], initialize: ["opId"], "thread-start": ["opId"], shutdown:["opId","quietFence",...(command?.failure!==undefined?["failure"]:[])],
    "thread-read": ["opId"], "turn-start": ["opId", "input", ...(command?.quietFence !== undefined ? ["quietFence"] : [])], "turn-interrupt": ["opId", "turnId"],
  };
  if (!object(command) || !Object.hasOwn(fields, command.kind)) fail("operation_not_allowed");
  exact(command, ["version", "bindingHash", "kind", ...fields[command.kind]]);
  if (command.version !== VERSION || command.bindingHash !== bindingHash) fail("binding_mismatch");
  if (!["status", "observe","execution-exit"].includes(command.kind) && !/^[a-zA-Z0-9_-]{1,64}$/.test(command.opId ?? "")) fail("invalid_op_id");
  if(command.kind==="execution-exit" && (!/^[A-Za-z0-9_-]{1,128}$/.test(command.executionId??"") || !/^[a-f0-9]{64}$/.test(command.requestHash??""))) fail("invalid_execution_identity");
  if (command.kind === "turn-start" || command.kind === "shutdown") {
    if(command.kind==="turn-start") text(command.input, MAX_INPUT);
    if (command.quietFence !== undefined || command.kind==="shutdown") {
      const fence = command.quietFence;
      const terminal = command.kind === "shutdown" && !command.failure && fence?.terminalOnly === true;
      exact(fence, ["journalCursor", "turnEndReceiptHash", "turnId", "epoch", "threadId", "nativeBirthHash", ...(terminal ? ["terminalOnly"] : [])]);
      text(fence.turnId); text(fence.threadId);
      if (typeof fence.journalCursor !== "string" || !/^(0|[1-9][0-9]{0,8})$/.test(fence.journalCursor) || Number(fence.journalCursor) > MAX_JOURNAL
        || !Number.isSafeInteger(fence.epoch) || fence.epoch < 0 || !/^[a-f0-9]{64}$/.test(fence.turnEndReceiptHash ?? "")
        || !/^[a-f0-9]{64}$/.test(fence.nativeBirthHash ?? "")) fail("invalid_quiet_fence");
    }
  }
  if (command.kind === "turn-interrupt") text(command.turnId);
  if(command.kind==="shutdown" && command.failure!==undefined){
    exact(command.failure,["reason","hash"]);
    if(command.failure.reason!=="writer_head_fenced_handoff" || !/^[a-f0-9]{64}$/.test(command.failure.hash??"") || command.quietFence.epoch!==0) fail("invalid_failure_stop");
  }
  if (command.kind === "observe") {
    if (typeof command.afterOffset !== "string" || !/^(0|[1-9][0-9]{0,8})$/.test(command.afterOffset)
      || Number(command.afterOffset) > MAX_JOURNAL || !Number.isInteger(command.limit) || command.limit < 1 || command.limit > 100) fail("invalid_cursor");
  }
}
function executionExit(root,command){
  const directory=path.dirname(path.dirname(root)),filename=path.join(directory,"result.json");
  if(root!==path.join(directory,"private","bridge")) fail("unsafe_execution_root");
  safeDirectory(path.join(directory,"private"));
  safeDirectory(directory);
  if(!entryExists(filename)) return {kind:"execution-exit"};
  const bytes=safeFile(filename,16_384),result=JSON.parse(bytes);
  if(result.version!==VERSION || result.executionId!==command.executionId || result.requestHash!==command.requestHash
    || !Number.isInteger(result.exitCode) || result.exitCode<0 || result.exitCode>255) fail("execution_result_changed");
  const size=(name)=>{
    const fd=fs.openSync(path.join(directory,name+".log"),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try{const info=fs.fstatSync(fd);if(!info.isFile()||(info.mode&0o777)!==0o600||info.uid!==process.getuid?.()||info.size>MAX_JOURNAL) fail("unsafe_file");return info.size;}
    finally{fs.closeSync(fd);}
  };
  return {kind:"execution-exit",result:{executionId:result.executionId,requestHash:result.requestHash,exitCode:result.exitCode,resultHash:hash(bytes),offsets:{stdout:size("stdout"),stderr:size("stderr")}}};
}
// Replay reads a bounded disk range, never an in-memory event history. A cursor is
// the byte immediately after a complete fsynced record, not a native sequence.
function observe(root, command, bindingHash) {
  const filename = path.join(root, "events.ndjson");
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.uid !== process.getuid?.() || info.size > MAX_JOURNAL) fail("unsafe_journal");
    const after = Number(command.afterOffset);
    if (after > info.size) fail("invalid_cursor");
    if (after) {
      const previous = Buffer.alloc(1); fs.readSync(fd, previous, 0, 1, after - 1);
      if (previous[0] !== 10) fail("invalid_cursor_boundary");
    }
    const buffer = Buffer.alloc(Math.min(MAX_RECORD, info.size - after));
    const count = fs.readSync(fd, buffer, 0, buffer.length, after);
    let position = 0; const records = [];
    while (position < count && records.length < command.limit) {
      const end = buffer.indexOf(10, position);
      if (end < 0) break;
      let record;
      try { record = JSON.parse(buffer.subarray(position, end).toString("utf8")); } catch { fail("invalid_journal"); }
      if (record.bindingHash !== bindingHash) fail("journal_binding_mismatch");
      records.push(record); position = end + 1;
    }
    if (count && !position && count >= MAX_RECORD) fail("journal_record_limit");
    if (position < count && after + count === info.size && buffer.at(count - 1) !== 10) fail("journal_partial_record");
    return { kind: "observe", records, nextOffset: String(after + position), hasMore: after + position < info.size };
  } finally { fs.closeSync(fd); }
}
function envelope(bindingHash, data) { return { version: VERSION, bindingHash, ...data }; }

async function daemon(root) {
  const { launch, bindingHash, launchHash } = load(root, true);
  // Even a dead or absent PID does not authorize replay of an old start intent.
  if (entryExists(path.join(root, "launch-intent.json")) || entryExists(path.join(root, "events.ndjson")) || entryExists(path.join(root, "control.sock"))) fail("existing_launch_unknown");
  process.umask(0o077);
  const journal = fs.openSync(path.join(root, "events.ndjson"), "wx", 0o600);
  let offset = 0, sequence = 0, nextId = 0, native, nativeBirth, nativeExit, fault, threadId, activeTurnId;
  let initialized = false, initializeIntent = false, threadIntent = false, pendingTurn = false, closing = false;
  let notifiedThreadId, notifiedTurnId;
  let deferredNotifications = [], deferredBytes = 0;
  let observedTurnId, endedTurnReceiptHash, endedTurnStatus, shutdownPending, sessionId, unknownNativeRequests = 0;
  let terminalStop = false;
  const children = new Map(), childReads = new Map();
  let childReadCount = 0;
  const activeToolItems = new Map();
  const operations = new Map(), pending = new Map(), completedTurns = new Set(), interruptIntents = new Set();
  const append = (kind, data = {}) => {
    const record = { ...data, version: VERSION, bindingHash, sequence: ++sequence, kind };
    const bytes = Buffer.from(canonical(record) + "\n");
    if (bytes.length > MAX_RECORD || offset + bytes.length > MAX_JOURNAL) fail("journal_limit");
    let written = 0;
    while (written < bytes.length) written += fs.writeSync(journal, bytes, written, bytes.length - written);
    fs.fsyncSync(journal); offset += bytes.length;
    return record;
  };
  exclusiveFile(path.join(root, "launch-intent.json"), { version: VERSION, bindingHash, launchHash, daemon: birth(process.pid) });
  append("launch-intent", { launchHash });
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp, { mode: 0o700 }); safeDirectory(tmp);
  const home = launch.binding.home;
  let taskEnv = {};
  if (launch.environment) {
    const bytes = safeFile(path.join(root, "task-env.json"), 256 * 1024);
    if (hash(bytes) !== launch.environment.sha256) fail("environment_hash_mismatch");
    let capsule;
    try { capsule = JSON.parse(bytes); } catch { fail("invalid_task_environment"); }
    taskEnv = codexControlledTaskChildEnvironment(capsule, { bindingHash, home }, process.env);
  }
  // Same GitLab HTTPS auth the non-controlled runner wrapper provides: the
  // private askpass reads the token from the child environment, never a file.
  let gitAuth = {};
  if (typeof taskEnv.GITLAB_TOKEN === "string" && taskEnv.GITLAB_TOKEN) {
    const askpass = path.join(tmp, "git-askpass.sh");
    fs.writeFileSync(askpass, '#!/bin/sh\ncase "$1" in *sername*) printf "%s" oauth2 ;; *) printf "%s" "$GITLAB_TOKEN" ;; esac\n', { mode: 0o700, flag: "wx" });
    gitAuth = { GIT_ASKPASS: askpass, GIT_TERMINAL_PROMPT: "0" };
  }
  // Task secrets come only from the fixed hash-bound private capsule. The
  // daemon's general environment and native argv remain unavailable to callers.
  const childEnv = Object.freeze({
    ...taskEnv, ...gitAuth,
    PATH: [...new Set([path.dirname(launch.executable), path.dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"])].join(":"),
    HOME: home, CODEX_HOME: path.join(home, ".codex"), XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"), XDG_DATA_HOME: path.join(home, ".local/share"),
    TMPDIR: tmp, SHELL: "/bin/sh", LANG: "C.UTF-8",
    // Image-level pnpm cache; a fixed path, never taken from task input.
    COREPACK_HOME: "/opt/ci-agent/corepack",
  });
  native = spawn(launch.executable, NATIVE_ARGS, { cwd: launch.binding.cwd, env: childEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const markUnknown = (code) => {
    if (!fault) { fault = code; append("runtime-unknown", { code }); }
    for (const operation of pending.values()) operation.state = "UNKNOWN";
    for (const { timer } of childReads.values()) clearTimeout(timer);
    childReads.clear();
    for (const child of children.values()) clearTimeout(child.retryRead);
  };
  native.on("error", () => markUnknown("native_process_error"));
  native.stdin.on("error", () => markUnknown("native_input_unknown"));
  // Stop accepting commands at exit, but acknowledge a clean stop only after
  // both pipes drain. A late notification may still reveal a writer.
  native.on("exit", (code, signal) => { nativeExit = { code, signal }; });
  native.on("close", (code, signal) => {
    nativeExit ??= { code, signal };
    const receipt=append("native-exit", {...nativeExit,pid:native.pid,birth:nativeBirth});
    if (pending.size || childReads.size || [...children.values()].some(child => child.retryRead)) markUnknown("native_exit_with_pending_operation");
    if(shutdownPending && shutdownPending.state==="DISPATCHING"){
      shutdownPending.state=code===0 && signal===null && !fault && !activeToolItems.size && !unknownNativeRequests && !busyChildren(terminalStop) ? "ACKNOWLEDGED":"UNKNOWN";
      if(shutdownPending.state==="UNKNOWN") shutdownPending.code="native_exit_unconfirmed";
      append("operation-receipt",{...shutdownPending,threadId,turnId:observedTurnId,nativeExitHash:hash(canonical(receipt)),toolsQuiescent:false});
    }
  });
  if (!native.pid) fail("native_spawn_unknown");
  nativeBirth = birth(native.pid);
  append("native-started", { pid: native.pid, birth: nativeBirth, argvHash: hash(canonical([launch.executable, ...NATIVE_ARGS])), environmentKeys: Object.keys(childEnv).sort() });
  let stderrBytes = 0; const stderrHash = crypto.createHash("sha256");
  native.stderr.on("data", (chunk) => { stderrBytes += chunk.length; stderrHash.update(chunk); });
  native.stderr.on("end", () => append("native-stderr-summary", { bytes: stderrBytes, sha256: stderrHash.digest("hex") }));
  const validThread = (thread) => object(thread) && typeof thread.id === "string" && thread.id.length > 0
    && thread.model === launch.binding.model && thread.modelProvider === launch.binding.modelProvider && thread.cwd === launch.binding.cwd
    && (!sessionId || thread.sessionId === sessionId)
    && (!threadId || thread.id === threadId) && (!notifiedThreadId || thread.id === notifiedThreadId);
  const publishNotification = (message) => {
    append("controlled-notification", { message });
    if (message.method === "turn/completed") {
      const receipt = append("turn-ended", { threadId, turnId: message.params.turn.id, status: message.params.turn.status,
        activeToolItems: [...activeToolItems.keys()].sort(), unknownNativeRequests, activeChildThreads: busyChildren(), toolsQuiescent: false });
      endedTurnReceiptHash = hash(canonical(receipt));
      endedTurnStatus=message.params.turn.status;
    }
  };
  const trackToolNotification = (message) => {
    const params = message.params;
    if (!object(params) || params.threadId !== threadId) return;
    if (message.method === "turn/started") {
      if (observedTurnId !== params.turn.id) {
        observedTurnId = params.turn.id; endedTurnReceiptHash = undefined; endedTurnStatus=undefined;
        if (activeToolItems.size) unknownNativeRequests++;
        activeToolItems.clear();
      }
    }
    if (!["item/started", "item/completed"].includes(message.method)) return;
    const item = params.item;
    if (params.turnId !== observedTurnId || !object(item) || typeof item.id !== "string" || item.id.length > 256 || typeof item.type !== "string") { unknownNativeRequests++; return; }
    // Message/analysis lifecycles cannot write the workspace. Every other item
    // is conservatively a tool writer until its matching completion is seen.
    if (NON_WRITING_ITEMS.includes(item.type)) return;
    if (message.method === "item/started") {
      if (activeToolItems.has(item.id) || activeToolItems.size >= 512) { unknownNativeRequests++; return; }
      activeToolItems.set(item.id, item.type);
    } else {
      if (activeToolItems.get(item.id) !== item.type) { unknownNativeRequests++; return; }
      activeToolItems.delete(item.id);
    }
  };
  const busyChildren = (terminal = false) => [...children.values()].filter(child => !child.verified || child.reading ||
    child.awaitingTurn || (!terminal && child.unconfirmedDelivery) || [...child.activities.values()].some(ended => !ended) || child.status === "active" || [...child.turns.values()].some(turn => !turn.ended) ||
    [...child.items.values()].some(item => !item.ended)).length;
  const rootTurn = () => notifiedTurnId ?? activeTurnId ?? observedTurnId;
  const childFor = (id) => {
    if (!threadId || !nativeId(sessionId) || !nativeId(id) || id === threadId || (!children.has(id) && children.size >= MAX_CHILDREN)) {
      fail("native_child_binding_mismatch");
    }
    if (!children.has(id)) children.set(id, { id, verified: false, awaitingTurn: true, evidence: [], turns: new Map(), items: new Map(), activities: new Map(), statusVersion: 0, readAttempts: 0 });
    return children.get(id);
  };
  const readChild = (child, refresh = false) => {
    if (fault || closing || nativeExit) return;
    if (child.reading || child.retryRead) { child.refresh ||= refresh; return; }
    if (child.verified && !refresh) return;
    if (++childReadCount > MAX_OPERATIONS) fail("native_child_read_limit");
    const id = ++nextId;
    const purpose = child.parent ? "refresh" : "ownership";
    const attempt = child.parent ? 1 : ++child.readAttempts;
    const timer = setTimeout(() => {
      append("native-child-read-diagnostic", { purpose, attempt, outcome: "timeout" });
      markUnknown("native_child_read_unconfirmed");
    }, 5000);
    timer.unref();
    child.reading = true;
    childReads.set(id, { child, timer, statusVersion: child.statusVersion, purpose, attempt });
    native.stdin.write(JSON.stringify({ id, method: "thread/read", params: { threadId: child.id, includeTurns: false } }) + "\n");
  };
  const childStatus = (status) => {
    if (!["idle", "active", "notLoaded"].includes(status?.type)) fail("native_child_status_unknown");
    return status.type;
  };
  const flushChildEvidence = (child) => {
    if (!child.verified) return;
    for (const event of child.evidence.splice(0)) append("native-child-evidence", { threadId: child.id, ...event });
  };
  const verifyChildChain = () => {
    for (const child of children.values()) {
      if (child.verified || !child.parent) continue;
      let entry = child;
      while (entry.parent !== threadId) {
        const parent = children.get(entry.parent);
        if (!parent?.parent) break;
        if (parent.depth !== entry.depth - 1) fail("native_child_binding_mismatch");
        entry = parent;
      }
      if (entry.parent !== threadId) continue;
      if (entry.depth !== 1) fail("native_child_binding_mismatch");
      child.verified = true;
      append("native-child-bound", { threadId: child.id, parentThreadId: child.parent, rootThreadId: threadId });
      flushChildEvidence(child);
    }
  };
  const receiveChildRead = (message, read) => {
    const { child, timer, statusVersion, purpose, attempt } = read;
    clearTimeout(timer);
    childReads.delete(message.id);
    child.reading = false;
    if (Object.hasOwn(message, "error")) {
      const code = message.error?.code;
      const notVisible = code === -32600 && message.error.message === `thread not loaded: ${child.id}`;
      const emptyHeader = code === -32603 && childRolloutHeaderPending(message.error.message, child.id);
      const delay = (emptyHeader ? CHILD_HEADER_RETRY_DELAYS_MS : CHILD_READ_RETRY_DELAYS_MS)[attempt - 1];
      const retry = (notVisible || emptyHeader) && purpose === "ownership" && Boolean(delay) && !nativeExit && !closing;
      append("native-child-read-diagnostic", { purpose, attempt, outcome: notVisible ? "not_visible" : "rpc_error",
        ...([-32600, -32601, -32602, -32603, -32001].includes(code) ? { rpcCode: code } : {}),
        ...(code === -32603 ? { readFailure: childReadInternalFailure(message.error.message) } : {}), retry });
      if (!retry) fail("native_child_read_unconfirmed");
      child.retryRead = setTimeout(() => {
        child.retryRead = undefined;
        try { readChild(child); } catch (error) {
          markUnknown(error?.code === "native_child_read_limit" ? error.code : "native_child_read_unconfirmed");
        }
      }, delay);
      child.retryRead.unref();
      return;
    }
    const thread = message.result?.thread;
    const spawn = thread?.source?.subAgent?.thread_spawn;
    if (thread?.id !== child.id || thread.sessionId !== sessionId || !nativeId(thread.parentThreadId) ||
      thread.parentThreadId === child.id || spawn?.parent_thread_id !== thread.parentThreadId ||
      !Number.isInteger(spawn?.depth) || spawn.depth < 1 || spawn.depth > MAX_CHILDREN ||
      (child.parent && child.parent !== thread.parentThreadId) || (child.expectedParent && child.expectedParent !== thread.parentThreadId) ||
      (child.depth && child.depth !== spawn.depth)) fail("native_child_binding_mismatch");
    child.parent = thread.parentThreadId;
    child.depth = spawn.depth;
    const confirmedStatus = childStatus(thread.status);
    if (child.statusVersion === statusVersion) child.status = confirmedStatus;
    if (child.parent !== threadId) {
      const parent = childFor(child.parent);
      if (!parent.parent) readChild(parent);
    }
    verifyChildChain();
    if (child.refresh) { child.refresh = false; readChild(child, true); }
  };
  const trackRelatedActivity = (parentId, params, method) => {
    const item = params.item;
    if (!nativeId(params.turnId) || !nativeId(item.id) || !["item/started", "item/completed"].includes(method)) fail("native_child_activity_invalid");
    const spawn = item.type === "subAgentActivity" ? item.kind === "started" : item.tool === "spawnAgent";
    const targets = item.type === "subAgentActivity" ? [item.agentThreadId] : item.receiverThreadIds;
    if (!Array.isArray(targets) || targets.length > MAX_CHILDREN ||
      (item.type === "collabAgentToolCall" && item.senderThreadId !== parentId)) fail("native_child_binding_mismatch");
    const knownTurn = parentId === threadId ? params.turnId === rootTurn() || completedTurns.has(params.turnId) :
      children.get(parentId)?.turns.has(params.turnId);
    if (!knownTurn) fail("native_child_turn_mismatch");
    for (const id of targets) {
      const child = childFor(id);
      // Codex 0.174 reports both queued mail and turn-triggering mail as
      // interacted. Neither an idle read nor an unrelated child turn proves
      // that this delivery can no longer create a writer.
      if (item.type === "subAgentActivity" && item.kind === "interacted") child.unconfirmedDelivery = true;
      if (spawn) {
        if ((child.expectedParent && child.expectedParent !== parentId) || (child.parent && child.parent !== parentId)) fail("native_child_binding_mismatch");
        child.expectedParent = parentId;
      }
      const key = JSON.stringify([parentId, params.turnId, item.id, item.kind ?? item.tool]);
      const ended = child.activities.get(key);
      if (ended === true) continue;
      if (ended === undefined && child.activities.size >= MAX_OPERATIONS) fail("native_child_activity_limit");
      child.activities.set(key, method === "item/completed");
      if (method === "item/completed") readChild(child, !spawn);
    }
    append("native-child-activity", { parentThreadId: parentId, turnId: params.turnId, targets, itemType: item.type, method });
  };
  const receiveChild = (message, id) => {
    const child = childFor(id);
    const params = message.params, method = message.method;
    if (!nativeId(method)) fail("native_child_event_invalid");
    const event = { method };
    const shutdownNotice = method === "thread/closed" || (method === "thread/status/changed" && ["idle", "notLoaded"].includes(params.status?.type)) ||
      (method === "turn/completed" && child.turns.get(params.turn?.id)?.ended);
    if (closing && (!child.verified || !shutdownNotice)) fail("native_child_after_quiet_fence");
    if (method === "thread/status/changed" || method === "thread/closed") {
      child.status = method === "thread/closed" ? "notLoaded" : childStatus(params.status);
      child.statusVersion++;
      event.status = child.status;
    } else if (method === "turn/started" || method === "turn/completed") {
      const turn = params.turn, ended = method === "turn/completed";
      if (!nativeId(turn?.id) || !nativeId(turn.rootTurnId)) fail("native_child_turn_mismatch");
      const previous = child.turns.get(turn.id);
      if (previous && (previous.root !== turn.rootTurnId || (previous.ended && ended && turn.status !== previous.status))) fail("native_child_turn_mismatch");
      if (!previous && (turn.rootTurnId !== rootTurn() || child.turns.size >= MAX_OPERATIONS ||
        [...child.turns.values()].some(value => !value.ended))) fail("native_child_turn_mismatch");
      if (ended ? !["completed", "interrupted", "failed"].includes(turn.status) : turn.status !== "inProgress") fail("native_child_turn_mismatch");
      if (!previous?.ended) child.turns.set(turn.id, { root: turn.rootTurnId, ended, status: turn.status });
      if (previous?.ended && ended) event.replay = true;
      child.awaitingTurn = false;
      event.turnId = turn.id; event.rootTurnId = turn.rootTurnId; event.status = turn.status;
    } else if (method === "item/started" || method === "item/completed") {
      const item = params.item, turn = child.turns.get(params.turnId);
      if (!turn || !nativeId(item?.id) || !nativeId(item.type)) fail("native_child_item_mismatch");
      if (["subAgentActivity", "collabAgentToolCall"].includes(item.type)) trackRelatedActivity(id, params, method);
      else if (!NON_WRITING_ITEMS.includes(item.type)) {
        const key = JSON.stringify([params.turnId, item.id]), prior = child.items.get(key);
        if ((prior && prior.type !== item.type) || (!prior && (method === "item/completed" || turn.ended || child.items.size >= MAX_OPERATIONS))) fail("native_child_item_mismatch");
        if (!prior?.ended) child.items.set(key, { type: item.type, ended: method === "item/completed" });
      }
      event.turnId = params.turnId; event.itemType = item.type;
    }
    if (child.evidence.length >= MAX_CHILD_RECORDS) fail("native_child_evidence_limit");
    child.evidence.push(event);
    flushChildEvidence(child);
    if (!child.parent) readChild(child);
  };
  const receive = (message) => {
    if (!object(message)) fail("native_protocol_error");
    if (typeof message.method === "string") {
      const { params, method } = message;
      const id = method === "thread/started" ? params?.thread?.id : params?.threadId;
      if (threadId && typeof id === "string" && id !== threadId) {
        if (Object.hasOwn(message, "id")) { markUnknown("unsupported_native_server_request"); return; }
        receiveChild(message, id);
        return;
      }
      if (params?.threadId === threadId && ["subAgentActivity", "collabAgentToolCall"].includes(params?.item?.type)
        && ["item/started", "item/completed"].includes(method) && !Object.hasOwn(message, "id")) {
        trackRelatedActivity(threadId, params, method);
        return;
      }
      const projectedMessage = journalMessage(message);
      append(Object.hasOwn(message, "id") ? "native-server-request" : "native-notification", { message: projectedMessage });
      // Approval requests need a future typed coordinator. Never approve them.
      if (Object.hasOwn(message, "id")) { unknownNativeRequests++; markUnknown("unsupported_native_server_request"); return; }
      if (message.method === "thread/started") {
        if (!threadIntent || !validThread(message.params?.thread)) { markUnknown("native_thread_binding_mismatch"); return; }
        notifiedThreadId = message.params.thread.id;
      }
      if (["turn/started", "turn/completed"].includes(message.method)) {
        const turn = message.params?.turn;
        if (message.params?.threadId !== threadId || !object(turn) || typeof turn.id !== "string") { markUnknown("native_turn_binding_mismatch"); return; }
        if (activeTurnId && activeTurnId !== turn.id) { markUnknown("native_turn_identity_mismatch"); return; }
        if (pendingTurn) {
          if (notifiedTurnId && notifiedTurnId !== turn.id) { markUnknown("native_turn_identity_mismatch"); return; }
          notifiedTurnId = turn.id;
        } else if (!activeTurnId && !completedTurns.has(turn.id)) { markUnknown("native_turn_not_requested"); return; }
        if (message.method === "turn/completed") {
          completedTurns.add(turn.id); activeTurnId = undefined;
        } else if (!completedTurns.has(turn.id)) activeTurnId = turn.id;
      }
      // A fast native turn may emit all its items and completion before the
      // turn/start response. Publish its coordinator projection only after
      // the durable start ACK, while retaining bounded input provenance.
      if (typeof threadId === "string" && message.params?.threadId === threadId) {
        trackToolNotification(message);
        if (pendingTurn) {
          deferredBytes += Buffer.byteLength(canonical(projectedMessage));
          if (deferredBytes > MAX_RECORD || deferredNotifications.length >= 100) { markUnknown("pending_turn_projection_limit"); return; }
          deferredNotifications.push(projectedMessage);
        } else publishNotification(projectedMessage);
      }
      return;
    }
    const childRead = childReads.get(message.id);
    if (childRead) { receiveChildRead(message, childRead); return; }
    const operation = pending.get(message.id);
    if (!operation || (!Object.hasOwn(message, "result") && !Object.hasOwn(message, "error"))) fail("native_protocol_error");
    append("native-response", { opId: operation.opId, message: journalMessage(message) });
    pending.delete(message.id);
    let code;
    if (Object.hasOwn(message, "error")) code = "native_rejected";
    else if (operation.kind === "thread-start") {
      const result = message.result;
      if (!validThread(result?.thread) || result.model !== launch.binding.model || result.modelProvider !== launch.binding.modelProvider || result.cwd !== launch.binding.cwd) code = "native_thread_binding_mismatch";
      else { threadId = result.thread.id; sessionId = result.thread.sessionId; }
    } else if (operation.kind === "thread-read" && !validThread(message.result?.thread)) code = "native_thread_binding_mismatch";
    else if (operation.kind === "turn-start") {
      const id = message.result?.turn?.id;
      if (typeof id !== "string" || !id.length || (activeTurnId && activeTurnId !== id) || (notifiedTurnId && notifiedTurnId !== id)) code = "native_turn_identity_mismatch";
      else if (!completedTurns.has(id)) activeTurnId = id;
      pendingTurn = false;
    }
    if (operation.kind === "initialize" && !code) {
      initialized = true;
      append("initialized-dispatch"); native.stdin.write('{"method":"initialized","params":{}}\n');
    }
    operation.state = code ? "REJECTED" : "ACKNOWLEDGED";
    operation.code = code;
    if (code === "native_rejected" && operation.kind === "turn-start") pendingTurn = false;
    append("operation-receipt", { opId: operation.opId, bodyHash: operation.bodyHash, state: operation.state, ...(code ? { code } : {}), threadId, activeTurnId,
      ...(operation.kind === "turn-start" && !code ? { turnId: message.result.turn.id } : {}), toolsQuiescent: false });
    if (code && code !== "native_rejected") markUnknown(code);
    if (operation.kind === "turn-start") {
      if (!code) for (const notification of deferredNotifications) publishNotification(notification);
      else if (deferredNotifications.length) markUnknown("rejected_turn_with_notifications");
      deferredNotifications = []; deferredBytes = 0;
    }
  };
  let tail = Buffer.alloc(0);
  native.stdout.on("data", (chunk) => {
    try {
      tail = Buffer.concat([tail, chunk]);
      let end;
      while ((end = tail.indexOf(10)) >= 0) {
        if (end > MAX_FRAME) fail("native_frame_limit");
        const line = tail.subarray(0, end); tail = tail.subarray(end + 1);
        if (!line.length) fail("native_protocol_error");
        receive(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)));
      }
      if (tail.length > MAX_FRAME) fail("native_frame_limit");
    } catch (error) { markUnknown(error?.code?.startsWith?.("native_child_") ? error.code : "native_protocol_or_frame_error"); native.stdout.pause(); }
  });
  native.stdout.on("end", () => { if (tail.length) markUnknown("native_partial_frame"); });
  const mayStopTerminal = () => busyChildren() > 0 && busyChildren(true) === 0;
  const status = () => ({ kind: "status", runtime: fault || nativeExit || closing ? "UNKNOWN" : "LIVE", ...(fault ? { code: fault } : closing?{code:"bridge_stopping"}:{}),
    native: { pid: native.pid, birth: nativeBirth, ...(nativeExit ? { exit: nativeExit } : {}) }, threadId, activeTurnId,
    initialized, journalOffset: String(offset), operations: [...operations.values()].map(({ opId, kind, bodyHash, state, code }) => ({ opId, kind, bodyHash, state, ...(code ? { code } : {}) })),
    ...(observedTurnId ? { turnObservation: { turnId: observedTurnId, activeToolItems: [...activeToolItems.keys()].sort(), unknownNativeRequests,
      unsupportedChildThreads: false, activeChildThreads: busyChildren(), turnEnded: !!endedTurnReceiptHash && !activeTurnId && !pendingTurn,
      ...(mayStopTerminal() ? { terminalStopReady: true } : {}),
      ...(endedTurnReceiptHash ? { turnEndReceiptHash: endedTurnReceiptHash } : {}) } } : {}),
    toolsQuiescent: false, capabilities: { watch: true, takeover: false } });
  const dispatch = (command) => {
    validateCommand(command, bindingHash);
    if (command.kind === "status") return status();
    if (command.kind === "observe") return observe(root, command, bindingHash);
    if(command.kind==="execution-exit") return executionExit(root,command);
    const bodyHash = hash(canonical(command));
    const previous = operations.get(command.opId);
    if (previous) {
      if (previous.bodyHash !== bodyHash) fail("op_id_body_mismatch");
      return { kind: "operation", operation: { ...previous }, toolsQuiescent: false };
    }
    if (fault || nativeExit || closing) fail("runtime_unknown");
    if (operations.size >= MAX_OPERATIONS) fail("operation_limit");
    const commandProvenance = command.kind === "turn-start"
      ? { version: command.version, bindingHash, kind: command.kind, opId: command.opId,
        inputSha256: hash(command.input), inputBytes: Buffer.byteLength(command.input),
        ...(command.quietFence ? { quietFence: command.quietFence } : {}) }
      : command;
    const rejectQuietSend = () => {
      const operation = { opId: command.opId, kind: command.kind, bodyHash, state: "UNKNOWN", code: "quiet_fence_changed" };
      operations.set(command.opId, operation);
      append("operation-intent", { ...operation, command: commandProvenance, method: command.kind==="shutdown"?"stdin/eof":"turn/start", nativeDispatch: "not-sent" });
      append("operation-receipt", { ...operation, threadId, nativeDispatch: "not-sent", toolsQuiescent: false });
      return { kind: "operation", operation: { ...operation }, toolsQuiescent: false };
    };
    const quietMatches=(fence, terminal = false)=>{
      let actualBirthHash;try{actualBirthHash=hash(canonical(birth(native.pid)));}catch{return false;}
      let matchingCursor = fence.journalCursor === String(offset);
      if (!matchingCursor && terminal) {
        // An ordered replay from the same journal may contain only terminal
        // child notices. Every other change invalidates the result seal.
        try {
          const suffix = observe(root, { afterOffset: fence.journalCursor, limit: 100 }, bindingHash);
          matchingCursor = !suffix.hasMore && suffix.records.every(passiveChildNotice);
        } catch { return false; }
      }
      return matchingCursor && fs.fstatSync(journal).size===offset && fence.turnId===observedTurnId
        && fence.turnEndReceiptHash===endedTurnReceiptHash && completedTurns.has(fence.turnId) && fence.threadId===threadId
        && fence.nativeBirthHash===hash(canonical(nativeBirth)) && actualBirthHash===fence.nativeBirthHash
        && !activeTurnId && !pendingTurn && !pending.size && !activeToolItems.size && !unknownNativeRequests && !busyChildren(terminal)
        && !deferredNotifications.length && !tail.length && !native.stdout.readableLength;
    };
    if(command.kind==="shutdown"){
      const originalStarts=[...operations.values()].filter(value=>value.kind==="turn-start");
      const originalOnly=originalStarts.length===1 && originalStarts[0].state==="ACKNOWLEDGED";
      // A completion stop also accepts a final turn that Codex failed itself
      // (e.g. a rejected credential); the server reports it as failed. After a
      // takeover and /return that turn is a later start, so require every start
      // acknowledged rather than a single one: no unknown or rejected start can
      // own the fenced turn, which quietMatches pins to the latest observed one.
      // The server only claims completion for its final AUTO turn. A fenced
      // handoff failure stays limited to the untouched original turn.
      const everyStartAcknowledged=originalStarts.length>0 && originalStarts.every(value=>value.state==="ACKNOWLEDGED");
      const ended=command.failure ? ["interrupted","failed"].includes(endedTurnStatus) && originalOnly : endedTurnStatus==="completed" || endedTurnStatus==="failed" && everyStartAcknowledged;
      const terminal = command.quietFence.terminalOnly === true;
      if(!initialized || !threadId || !ended || (terminal && !mayStopTerminal()) || !quietMatches(command.quietFence, terminal)) return rejectQuietSend();
      terminalStop = terminal;
      shutdownPending={opId:command.opId,kind:command.kind,bodyHash,state:"DISPATCHING"};operations.set(command.opId,shutdownPending);
      append("operation-intent",{...shutdownPending,command,method:"stdin/eof"});
      close(false);
      return {kind:"operation",operation:{...shutdownPending},toolsQuiescent:false};
    }
    let method, params;
    if (command.kind === "initialize") {
      if (initializeIntent) fail("initialize_already_attempted");
      initializeIntent = true; method = "initialize";
      params = { clientInfo: { name: "ci_agent_controlled_bridge", version: "1" }, capabilities: { experimentalApi: false, explicitGatewayOauth: true } };
    } else {
      if (!initialized) fail("initialize_required");
      if (command.kind === "thread-start") {
        if (threadIntent) fail("thread_start_already_attempted");
        threadIntent = true; method = "thread/start";
        params = { cwd: launch.binding.cwd, model: launch.binding.model, modelProvider: launch.binding.modelProvider, approvalPolicy: "never", sandbox: launch.sandbox, ephemeral: false };
        if (launch.reasoningEffort) params.config = { model_reasoning_effort: launch.reasoningEffort };
      } else {
        if (!threadId) fail("thread_required");
        // Pinned 0.160.0 rejects includeTurns:true with list_turns unsupported.
        // Turn receipts/notifications are observed from the durable journal.
        if (command.kind === "thread-read") { method = "thread/read"; params = { threadId, includeTurns: false }; }
        if (command.kind === "turn-start") {
          const fence = command.quietFence;
          // All checks and the eventual native write run synchronously in this
          // same event-loop callback. No native notification can be processed
          // between the full fsynced cursor check and RPC dispatch. An unknown
          // fence outcome is retained under its original body hash forever.
          if (fence) {
            if(!quietMatches(fence)) return rejectQuietSend();
          } else {
            if (activeTurnId || pendingTurn) fail("turn_not_finished");
            if (observedTurnId || [...operations.values()].some(value => value.kind === "turn-start") || pending.size
              || activeToolItems.size || unknownNativeRequests || busyChildren() || deferredNotifications.length || tail.length || native.stdout.readableLength
              || fs.fstatSync(journal).size !== offset) return rejectQuietSend();
          }
          pendingTurn = true; notifiedTurnId = undefined; method = "turn/start"; params = { threadId, input: [{ type: "text", text: command.input, text_elements: [] }] };
        }
        if (command.kind === "turn-interrupt") {
          // The target can finish between the coordinator's status read and
          // this command. Record an explicit no-dispatch receipt bound to its
          // already fsynced end; it is not a native interrupt acknowledgement.
          if (!activeTurnId && !pendingTurn && observedTurnId === command.turnId && completedTurns.has(command.turnId) && endedTurnReceiptHash) {
            const operation = { opId:command.opId,kind:command.kind,bodyHash,state:"ACKNOWLEDGED" };
            operations.set(command.opId,operation);
            append("operation-intent",{...operation,command,method:"turn/interrupt",nativeDispatch:"not-needed",turnEndReceiptHash:endedTurnReceiptHash});
            append("operation-receipt",{opId:command.opId,bodyHash,state:"ACKNOWLEDGED",threadId,turnId:command.turnId,
              nativeDispatch:"not-needed",turnEndReceiptHash:endedTurnReceiptHash,toolsQuiescent:false});
            return {kind:"operation",operation:{...operation},toolsQuiescent:false};
          }
          if (!activeTurnId || command.turnId !== activeTurnId || interruptIntents.has(activeTurnId)) fail("turn_interrupt_not_allowed");
          interruptIntents.add(activeTurnId); method = "turn/interrupt"; params = { threadId, turnId: activeTurnId };
        }
      }
    }
    const operation = { opId: command.opId, kind: command.kind, bodyHash, state: "DISPATCHING" };
    operations.set(command.opId, operation);
    const id = ++nextId;
    append("operation-intent", { ...operation, command: commandProvenance, nativeId: id, method, paramsHash: hash(canonical(params)) });
    pending.set(id, operation);
    append("operation-dispatch", { opId: command.opId, nativeId: id, bodyHash });
    // A write exception or absent response never takes this operation back to
    // undispatched. Its intent remains observable, and is never sent again.
    try { native.stdin.write(JSON.stringify({ id, method, params }) + "\n"); } catch { markUnknown("native_input_unknown"); }
    return { kind: "operation", operation: { ...operation }, toolsQuiescent: false };
  };
  const clients = new Set();
  const server = net.createServer((socket) => {
    clients.add(socket); let input = Buffer.alloc(0), consumed = false;
    const timer = setTimeout(() => socket.destroy(), 10_000); timer.unref();
    socket.on("error", () => {});
    socket.on("close", () => { clearTimeout(timer); clients.delete(socket); });
    socket.on("data", (chunk) => {
      if (consumed) { socket.destroy(); return; }
      input = Buffer.concat([input, chunk]);
      if (input.length > MAX_COMMAND) { socket.destroy(); return; }
      const end = input.indexOf(10); if (end < 0) return;
      consumed = true;
      let result;
      try {
        if (end !== input.length - 1) fail("one_command_only");
        result = dispatch(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.subarray(0, end))));
      } catch (error) { result = { kind: "error", code: typeof error.code === "string" ? error.code : "invalid_command" }; }
      socket.end(JSON.stringify(envelope(bindingHash, result)) + "\n");
    });
  });
  // A relative socket avoids macOS/Linux sun_path truncation for long repo paths.
  process.chdir(root);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen("control.sock", resolve); });
  fs.chmodSync(path.join(root, "control.sock"), 0o600); syncDirectory(root);
  append("bridge-ready", { daemon: birth(process.pid) });
  process.stdout.write(JSON.stringify(envelope(bindingHash, { kind: "ready", pid: process.pid, nativePid: native.pid })) + "\n");
  const close = (destroyClients=true) => {
    if (closing) return; closing = true;
    append("bridge-stopping", { toolsQuiescent: false });
    if(destroyClients) for (const socket of clients) socket.destroy(); server.close();
    // This is a daemon stop, not client detach. No child-process stop proof is
    // fabricated, and the persisted launch intent prohibits a replacement.
    native.stdin.end();
    setTimeout(() => {
      if(shutdownPending?.state==="DISPATCHING"){
        shutdownPending.state="UNKNOWN";shutdownPending.code="native_exit_unconfirmed";
        append("operation-receipt",{...shutdownPending,threadId,turnId:observedTurnId,toolsQuiescent:false});
      }
      process.exit(0);
    }, 2000).unref();
    native.once("close", () => { fs.closeSync(journal); process.exit(0); });
  };
  process.once("SIGTERM", close); process.once("SIGINT", close);
}

async function client(root, command) {
  const { bindingHash } = load(root); validateCommand(command, bindingHash);
  if(command.kind==="execution-exit") return envelope(bindingHash,executionExit(root,command));
  const socketPath = path.join(root, "control.sock");
  if (entryExists(socketPath)) {
    const info = fs.lstatSync(socketPath);
    if (!info.isSocket() || (info.mode & 0o777) !== 0o600 || info.uid !== process.getuid?.()) fail("unsafe_socket");
  }
  process.chdir(root);
  try {
    return await new Promise((resolve, reject) => {
      const socket = net.createConnection("control.sock"); let output = Buffer.alloc(0);
      socket.setTimeout(10_000, () => { socket.destroy(); reject(Object.assign(new Error("transport_unknown"), { code: "transport_unknown" })); });
      socket.once("error", reject);
      socket.once("connect", () => socket.write(JSON.stringify(command) + "\n"));
      socket.on("data", (chunk) => { output = Buffer.concat([output, chunk]); if (output.length > MAX_RESPONSE) socket.destroy(); });
      socket.once("end", () => {
        try {
          if (output.at(-1) !== 10) fail("transport_unknown");
          const result = JSON.parse(output.toString("utf8"));
          if (result.version !== VERSION || result.bindingHash !== bindingHash) fail("binding_mismatch");
          resolve(result);
        } catch (error) { reject(error); }
      });
    });
  } catch (error) {
    if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
    // Offline observation is useful after daemon death. It cannot reopen stdio
    // or dispatch any operation, including an apparently missing receipt.
    if (command.kind === "observe") return envelope(bindingHash, observe(root, command, bindingHash));
    if (command.kind === "status") {
      safeFile(path.join(root, "launch-intent.json"), MAX_LAUNCH);
      return envelope(bindingHash, { kind: "status", runtime: "UNKNOWN", code: "bridge_unavailable", toolsQuiescent: false, capabilities: { watch: true, takeover: false } });
    }
    fail("transport_unknown");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    if (process.argv.length !== 5 || process.argv[3] !== "--root" || !["daemon", "client"].includes(process.argv[2])) fail("invalid_arguments");
    const root = process.argv[4];
    if (process.argv[2] === "daemon") await daemon(root);
    else {
      let bytes = Buffer.alloc(0);
      for await (const chunk of process.stdin) { bytes = Buffer.concat([bytes, chunk]); if (bytes.length > MAX_COMMAND) fail("command_limit"); }
      let command;
      try { command = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { fail("invalid_command"); }
      process.stdout.write(JSON.stringify(await client(root, command)) + "\n");
    }
  } catch (error) {
    process.stderr.write(JSON.stringify({ version: VERSION, kind: "error", code: typeof error.code === "string" ? error.code : "bridge_unknown" }) + "\n");
    process.exitCode = 1;
  }
}
