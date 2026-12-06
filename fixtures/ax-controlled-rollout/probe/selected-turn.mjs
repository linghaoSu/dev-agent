import assert from "node:assert/strict";
import { createInterface } from "node:readline";

const earlier = "FIXTURE_PRIVATE_BEFORE";
const approved = "FIXTURE_APPROVED_TURN";
const later = "FIXTURE_PRIVATE_AFTER";
const followup = "FIXTURE_PUBLIC_FOLLOWUP";
const continued = "FIXTURE_PARENT_STILL_WRITABLE";
const reply = "SYNTHETIC_CONTROLLED_RESULT";

export async function probeSelectedTurn(child, params) {
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const frames = lines[Symbol.asyncIterator]();
  let nextId = 0;
  function send(method, params, id) {
    child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  }
  async function receive() {
    const { done, value } = await frames.next();
    assert(!done, "Native app-server ended before the expected frame");
    return JSON.parse(value);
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

  try {
    await request("initialize", { clientInfo: { name: "fixture", version: "1" },
      capabilities: { experimentalApi: false, explicitGatewayOauth: true } });
    send("initialized", {});
    const { thread: parent } = await request("thread/start", params);
    await turn(parent.id, earlier);
    const approvedId = await turn(parent.id, approved);
    await turn(parent.id, later);

    const { thread } = await request("thread/read", { threadId: parent.id, includeTurns: true });
    assert.equal(thread.id, parent.id);
    const selected = thread.turns.find(item => item.id === approvedId);
    assert.equal(selected?.status, "completed");
    const requestItems = selected.items.filter(item => item.type === "userMessage");
    const answerItems = selected.items.filter(item => item.type === "agentMessage");
    assert.equal(requestItems.length, 1);
    const text = requestItems[0].content.filter(part => part.type === "text").map(part => part.text).join("\n");
    const answer = answerItems.at(-1)?.text;
    assert(text === approved && answer === reply, "The selected turn did not contain the expected text and answer");

    const { thread: isolated } = await request("thread/start", { ...params, ephemeral: true });
    assert.notEqual(isolated.id, parent.id);
    await turn(isolated.id, JSON.stringify({ question: followup, approvedTurn: { text, answer } }));
    await turn(parent.id, continued);
  } finally {
    lines.close();
  }
}
