import assert from "node:assert/strict";
import { on, once } from "node:events";

const earlier = "FIXTURE_PRIVATE_BEFORE";
const approved = "FIXTURE_APPROVED_TURN";
const later = "FIXTURE_PRIVATE_AFTER";
const followup = "FIXTURE_PUBLIC_FOLLOWUP";
const continued = "FIXTURE_PARENT_STILL_WRITABLE";
const reply = "SYNTHETIC_CONTROLLED_RESULT";

async function client(url) {
  const socket = new WebSocket(url);
  const signal = AbortSignal.timeout(60_000);
  const messages = on(socket, "message", { signal, close: ["close", "error"] });
  try {
    await Promise.race([
      once(socket, "open", { signal }),
      once(socket, "error", { signal }).then(() => { throw new Error("Could not open the native app-server socket"); }),
    ]);
  } catch (error) {
    await messages.return();
    socket.close();
    throw error;
  }
  let nextId = 0;
  function send(method, params, id) {
    socket.send(JSON.stringify({ method, params, id }));
  }
  async function receive() {
    const { done, value } = await messages.next();
    assert(!done, "Native app-server ended before the expected frame");
    return JSON.parse(value[0].data);
  }
  async function request(method, params) {
    const id = ++nextId;
    send(method, params, id);
    for (;;) {
      const frame = await receive();
      if (frame.id !== id) continue;
      assert(!frame.error && frame.result, `${method} failed (code ${frame.error?.code})`);
      return frame.result;
    }
  }
  async function turn(threadId, text) {
    const id = ++nextId;
    send("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] }, id);
    let started;
    let completed;
    while (!started || !completed) {
      const frame = await receive();
      if (frame.id === id) {
        assert(!frame.error && frame.result?.turn?.id, `turn/start failed (code ${frame.error?.code})`);
        started = frame.result.turn.id;
      }
      if (frame.method === "turn/completed" && frame.params?.threadId === threadId) completed = frame.params.turn;
    }
    assert.equal(completed.id, started);
    assert.equal(completed.status, "completed");
    return started;
  }

  async function initialize(name) {
    await request("initialize", { clientInfo: { name, version: "1" },
      capabilities: { experimentalApi: false, explicitGatewayOauth: true } });
    send("initialized", {});
  }

  return { initialize, request, turn, close: () => socket.close() };
}

export async function probeSelectedTurn(url, params) {
  const interactive = await client(url);
  let followUp;
  try {
    await interactive.initialize("fixture-terminal");
    const { thread: parent } = await interactive.request("thread/start", params);
    await interactive.turn(parent.id, earlier);
    const approvedId = await interactive.turn(parent.id, approved);
    await interactive.turn(parent.id, later);

    followUp = await client(url);
    await followUp.initialize("fixture-follow-up");
    const { thread } = await followUp.request("thread/read", { threadId: parent.id, includeTurns: true });
    assert.equal(thread.id, parent.id);
    const selected = thread.turns.find(item => item.id === approvedId);
    assert.equal(selected?.status, "completed");
    const requestItems = selected.items.filter(item => item.type === "userMessage");
    const answerItems = selected.items.filter(item => item.type === "agentMessage");
    assert.equal(requestItems.length, 1);
    const text = requestItems[0].content.filter(part => part.type === "text").map(part => part.text).join("\n");
    const answer = answerItems.at(-1)?.text;
    assert(text === approved && answer === reply, "The selected turn did not contain the expected text and answer");

    const { thread: isolated } = await followUp.request("thread/start", { ...params, ephemeral: true });
    assert.notEqual(isolated.id, parent.id);
    await followUp.turn(isolated.id, JSON.stringify({ question: followup, approvedTurn: { text, answer } }));
    await interactive.turn(parent.id, continued);
  } finally {
    followUp?.close();
    interactive.close();
  }
}
