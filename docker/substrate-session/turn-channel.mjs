import { Socket } from "node:net";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const valid = value => typeof value === "string" && uuid.test(value);
const size = 124 * 1024;
function projection(value) {
  const { threadId, turnId, preview } = value ?? {};
  const { text, answer } = preview ?? {};
  if (valid(threadId) && valid(turnId) && [text, answer].every(part =>
    typeof part === "string" && part.trim() && part.length <= 16_384)) return { threadId, turnId, preview: { text, answer } };
}

// Dedicated anonymous duplex socket. No terminal/control stream or path.
// A malformed or oversized frame disables only selection for this opening.
function receive(pipe, limit, dispatch, end) {
  let buffer = Buffer.alloc(0);
  pipe.on("error", () => pipe.destroy()).once("close", () => {
    buffer = Buffer.alloc(0);
    end();
  });
  pipe.on("data", chunk => {
    try {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const newline = buffer.indexOf(10);
        if (newline > limit || (newline === -1 && buffer.length > limit)) return pipe.destroy();
        if (newline === -1) return;
        const message = JSON.parse(buffer.toString("utf8", 0, newline));
        buffer = Buffer.from(buffer.subarray(newline + 1));
        if (!Number.isSafeInteger(message?.id) || message.id < 1) return pipe.destroy();
        dispatch(message);
      }
    } catch { pipe.destroy(); }
  });
}

export function turnClient(pipe) {
  let pending, sequence = 0;
  receive(pipe, size, ({ id, value }) => {
    if (id === pending?.id) pending.finish(projection(value));
  }, () => pending?.finish());
  return async (signal, expectedTurnId) => {
    if (pending || !pipe.writable || signal.aborted || (expectedTurnId !== undefined && !valid(expectedTurnId))) return;
    const id = ++sequence;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(3400)]);
    return new Promise(resolve => {
      function abort() {
        if (pipe.writable) pipe.write(JSON.stringify({ id, cancel: true }) + "\n");
        finish();
      }
      function finish(value) {
        deadline.removeEventListener("abort", abort);
        pending = undefined;
        resolve(!deadline.aborted && (!expectedTurnId || value?.turnId === expectedTurnId) ? value : undefined);
      }
      pending = { id, finish };
      deadline.addEventListener("abort", abort, { once: true });
      pipe.write(JSON.stringify({ id, expectedTurnId }) + "\n");
    });
  };
}

// Explicitly reserve fd 3 for /dev/null in both native children. It must
// never be inherited by app-server, the TUI, or a command from either one.
export function peerChildStdio(stdio, enabled) {
  return enabled ? [stdio, stdio, stdio, "ignore"] : stdio;
}

export function serveTurns(observer) {
  const pipe = new Socket({ fd: 3, readable: true, writable: true });
  let pending, last = 0;
  function abort() {
    pending?.controller.abort();
    pending = undefined;
  }
  receive(pipe, 256, message => {
    const { id, cancel, expectedTurnId } = message;
    if (cancel === true) {
      if (pending?.id === id) abort();
      return;
    }
    if (typeof observer.readLatestCompletedTurn !== "function" || pending || id <= last || (expectedTurnId !== undefined && !valid(expectedTurnId)) ||
        Object.keys(message).some(key => key !== "id" && key !== "expectedTurnId")) return pipe.destroy();
    last = id;
    const controller = new AbortController();
    pending = { id, controller };
    void observer.readLatestCompletedTurn(controller.signal, expectedTurnId).then(value => {
      if (controller.signal.aborted || !pipe.writable) return;
      const frame = JSON.stringify({ id, value: projection(value) });
      pipe.write((Buffer.byteLength(frame) <= size ? frame : JSON.stringify({ id })) + "\n");
    }).catch(() => pipe.destroy()).finally(() => {
      if (pending?.id === id) pending = undefined;
    });
  }, abort);
  return () => { abort(); pipe.destroy(); };
}
