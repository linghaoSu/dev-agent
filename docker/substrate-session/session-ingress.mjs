import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const counter = value => Number.isSafeInteger(value) && value >= 0;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const turnPath = "/ci-agent/session/turn";
const allowed = new Set(["actorUid", "sessionId", "generation", "expectedTurnId"]);
const dimension = (value, limit) => Number.isSafeInteger(value) && value >= 2 && value <= limit;

async function json(request) {
  if (request.headers["content-type"] !== "application/json") throw new Error("Invalid Session request");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 96 * 1024) throw new Error("Invalid Session request size");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Never enable a file-based opening, or a peer with only the legacy bootstrap.
export function turnSelectionEnabled(bootstrapOrigin, binding) {
  return !!bootstrapOrigin && binding.origin === bootstrapOrigin && binding.turnSelectionVersion === 1;
}

async function readTurn(input, response, pty, currentRoot) {
  const root = currentRoot();
  const expected = input.expectedTurnId;
  if (!root || response.destroyed || Object.keys(input).some(key => !allowed.has(key)) ||
      (expected !== undefined && (typeof expected !== "string" || !uuid.test(expected)))) return;
  const disconnected = new AbortController();
  const abort = () => disconnected.abort();
  response.once("close", abort);
  try {
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(3500)]);
    const value = await pty.readLatestCompletedTurn(signal, expected);
    if (!value || signal.aborted || response.destroyed || value.threadId !== root || currentRoot() !== root ||
        (expected !== undefined && value.turnId !== expected)) return;
    // The peer already restricts text sizes and fields. Never forward diagnostics.
    return { threadId: root, turnId: value.turnId, preview: { text: value.preview.text, answer: value.preview.answer } };
  } finally {
    response.off("close", abort);
  }
}

export function createSessionServer({ actorUid, sessionId, generation, capability, pty, selection, currentRoot }) {
  const expected = Buffer.from(`Bearer ${capability}`);
  const identity = { actorUid, sessionId, generation };
  return createServer({ headersTimeout: 3000, requestTimeout: 4000 }, async (request, response) => {
    const received = Buffer.from(request.headers.authorization ?? "");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      response.writeHead(401).end();
      return;
    }
    const turn = selection && request.url === turnPath;
    if (request.method !== "POST" || (!turn && !/^\/ci-agent\/session\/(output|input|activity|resize|stop)$/.test(request.url))) {
      response.writeHead(404).end();
      return;
    }
    try {
      const input = await json(request);
      if (input.actorUid !== actorUid || input.sessionId !== sessionId || input.generation !== generation) {
        response.writeHead(409).end();
        return;
      }
      let result;
      switch (request.url) {
        case turnPath:
          response.setHeader("cache-control", "no-store");
          result = await readTurn(input, response, pty, currentRoot);
          break;
        case "/ci-agent/session/output":
          if (counter(input.after)) result = pty.output(input.after);
          break;
        case "/ci-agent/session/input":
          if (counter(input.inputRevision) && typeof input.data === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(input.data)
              && Buffer.from(input.data, "base64").length <= 64 * 1024) result = await pty.input(input.inputRevision, input.data);
          break;
        case "/ci-agent/session/activity": result = await pty.activity(); break;
        case "/ci-agent/session/resize":
          if (dimension(input.cols, 500) && dimension(input.rows, 400)) result = await pty.resize(input.cols, input.rows);
          break;
        case "/ci-agent/session/stop": result = await pty.stop(); break;
      }
      if (!result) { response.writeHead(400).end(); return; }
      if (selection && request.url === "/ci-agent/session/output") response.setHeader("x-ci-agent-session-turn", "v1");
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...identity, ...result }));
    } catch { response.writeHead(409).end(); }
  });
}
