import { turnClient } from "./turn-channel.mjs";
import { spawn } from "node:child_process";
import { chmodSync, chownSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createInterface } from "node:readline";

const limit = 1024 * 1024;
const replyPrefix = "ci-agent-owned-codex ";
const unknown = { main: "unknown", descendants: "unknown" };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isActivity = status => ["active", "idle", "unknown"].includes(status);

export function openPty({ home, resume, agyModel, modelEnv, startingRevision, persistRootThread, selection = false }) {
  if (agyModel && (resume || selection)) throw new Error("Wrong terminal role");
  const terminalUid = agyModel ? 1000 : 0;
  if (agyModel) {
    // Some private Actor overlays start with / at 0700. Let the AGY group
    // traverse only the container root to reach Python and its libraries.
    const { uid, gid, mode } = statSync("/");
    if (uid === 0 && gid === 0 && (mode & 0o7777) === 0o700) {
      chownSync("/", 0, terminalUid);
      chmodSync("/", 0o710);
    }
  }
  const temporary = agyModel && mkdtempSync("/tmp/dev-agent-agy-session-");
  if (temporary) chownSync(temporary, terminalUid, terminalUid);
  const launchArgs = agyModel ? ["--substrate-agy", "/usr/local/bin/dev-agent-addon", "session", "--model", agyModel] : [
    selection ? "--substrate-codex-peer-fd3" : "--substrate-codex-peer",
    process.execPath, "/opt/ci-agent/session/codex-native-peer.mjs", ...(selection ? ["--selection-fd3"] : []), ...(resume ? [resume] : []),
  ];
  const program = spawn("/usr/bin/python3", ["/opt/ci-agent/session/docker-session-pty.py", ...launchArgs], {
    cwd: "/workspace", uid: terminalUid, gid: terminalUid,
    stdio: selection ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: temporary || home, TERM: "xterm-256color", ...modelEnv },
  });
  const readTurn = selection ? turnClient(program.stdio[3]) : undefined;
  let tail = Buffer.alloc(0);
  let start = 0, sequence = 0, inputRevision = startingRevision;
  let stopped = false, inputQueued = false, inputUnknown = false;
  const waiters = new Map();
  const control = createInterface({ input: program.stderr });
  const ready = Promise.withResolvers();
  const startup = setTimeout(() => ready.reject(new Error("Session PTY initialization timed out")), 20_000);
  let finish;
  const exited = new Promise(resolve => { finish = resolve; });

  function ended(code, signal) {
    stopped = true;
    if (temporary) {
      try { rmSync(temporary, { recursive: true, force: true }); }
      catch { code = 1; }
    }
    ready.reject(new Error("Session PTY exited before initialization"));
    for (const wait of waiters.values()) wait.reject(new Error("Session PTY exited"));
    control.close();
    finish(Number.isInteger(code) && code === 0 && !signal);
  }
  program.once("error", error => {
    const code = ["EACCES", "ENOENT", "EAGAIN", "EPERM"].includes(error.code) ? error.code : "unknown";
    console.error("Substrate Session PTY allocation failed", code);
    ended();
  });
  program.once("exit", (code, signal) => {
    if (code !== 0 && !signal) console.error("Substrate Session PTY exited", code);
    ended(code, signal);
  });
  program.stdin.on("error", () => { inputUnknown = true; });
  program.stdout.on("data", chunk => {
    const next = Buffer.concat([tail, chunk]);
    const discarded = Math.max(0, next.length - limit);
    start += discarded;
    tail = next.subarray(discarded);
  });
  control.on("line", line => {
    if (line.length > 4096) return;
    try {
      const peer = line.startsWith(replyPrefix);
      const receipt = JSON.parse(peer ? line.slice(replyPrefix.length) : line);
      if (!peer && receipt.type === "pty-ready") {
        ready.resolve();
        return;
      }
      const waiter = waiters.get(receipt.id);
      if (!waiter) return;
      if (waiter.type === "read-activity" && peer && isActivity(receipt.main) && isActivity(receipt.descendants)) {
        const { main, descendants, rootThreadId } = receipt;
        waiter.resolve({ activity: { main, descendants },
          rootThreadId: typeof rootThreadId === "string" && uuid.test(rootThreadId) ? rootThreadId : undefined });
      } else if (waiter.type === "input" && !peer && receipt.type === "input-confirmed") {
        waiter.resolve(undefined);
      } else if (waiter.type === "resize" && !peer && receipt.type === "resized") {
        waiter.resolve({ cols: receipt.cols, rows: receipt.rows });
      }
    } catch { /* The PTY may report sanitized startup messages on stderr. */ }
  });

  async function command(type, payload) {
    if (stopped || !program.stdin.writable || waiters.size >= 4) throw new Error("Session PTY is unavailable");
    const id = ++sequence;
    const deferred = Promise.withResolvers();
    const timer = setTimeout(() => deferred.reject(new Error("Session PTY receipt was not confirmed")), 3500);
    waiters.set(id, { type, ...deferred });
    program.stdin.write(JSON.stringify({ type, id, ...payload }) + "\n", error => {
      if (error) deferred.reject(error);
    });
    try { return await deferred.promise; }
    finally { clearTimeout(timer); waiters.delete(id); }
  }

  return {
    ready: ready.promise.finally(() => clearTimeout(startup)),
    ...(readTurn ? {
      async readLatestCompletedTurn(signal, expectedTurnId) {
        if (stopped || inputQueued || inputUnknown || signal.aborted) return;
        const revision = inputRevision;
        const value = await readTurn(signal, expectedTurnId);
        if (!stopped && !inputQueued && !inputUnknown && !signal.aborted && inputRevision === revision) return value;
      },
    } : {}),
    output(after) {
      if (after < start || after > start + tail.length) throw new Error("Session PTY output is no longer retained");
      const bytes = tail.subarray(after - start, after - start + 32 * 1024);
      return { offset: after + bytes.length, chunks: bytes.length ? [bytes.toString("base64")] : [], exited: stopped && after + bytes.length === start + tail.length };
    },
    async input(revision, data) {
      if (inputQueued || inputUnknown || revision <= inputRevision) throw new Error("Session PTY input is unconfirmed");
      inputQueued = true;
      try {
        await command("input", { data });
        inputRevision = revision;
        return { inputRevision };
      } catch (error) {
        inputUnknown = true;
        throw error;
      } finally { inputQueued = false; }
    },
    async resize(cols, rows) {
      const dimensions = await command("resize", { cols, rows });
      if (dimensions.cols !== cols || dimensions.rows !== rows) throw new Error("Session PTY resize was not confirmed");
      return dimensions;
    },
    async activity() {
      const observedInput = inputRevision;
      // AGY has no trusted turn observer. Never suspend or export a turn on
      // the strength of terminal text or a quiet PTY.
      if (agyModel) return { ...unknown, sequence, inputRevision, pendingInput: inputQueued || inputUnknown };
      const snapshot = await command("read-activity", {}).catch(() => undefined);
      if (snapshot?.rootThreadId) await persistRootThread(snapshot.rootThreadId);
      return { ...(snapshot?.activity ?? unknown), sequence, inputRevision: observedInput,
        pendingInput: inputQueued || inputUnknown || observedInput !== inputRevision };
    },
    async stop() {
      program.stdin.end();
      const force = setTimeout(() => { program.kill("SIGKILL"); }, 5000);
      try {
        if (!await exited) throw new Error("Session PTY teardown was not confirmed");
        return { stopped: true };
      } finally { clearTimeout(force); }
    },
  };
}
