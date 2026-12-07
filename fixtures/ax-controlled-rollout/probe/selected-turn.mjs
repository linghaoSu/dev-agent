import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";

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

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function startTerminal(options, params, observer) {
  const { binary, socketPath, home } = options;
  const args = [binary, "--remote", `unix://${socketPath}`, "--no-alt-screen", "--cd", params.cwd,
    "-m", params.model, "--sandbox", "read-only", "--ask-for-approval", "never",
    "-c", "check_for_update_on_startup=false", earlier];
  const terminal = spawn("script", ["-qefc", `stty cols 100 rows 30; exec ${args.map(shellQuote).join(" ")}`, "/dev/null"], {
    cwd: params.cwd, env: { HOME: home, CODEX_HOME: `${home}/.codex`, PATH: "/usr/local/bin:/usr/bin:/bin", TERM: "xterm-256color" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = once(terminal, "close");
  closed.catch(() => {});
  terminal.stdin.on("error", () => {});
  let output = "";
  let parentId;
  terminal.stdout.setEncoding("utf8");
  terminal.stdout.on("data", chunk => { output = (output + chunk).slice(-2048); });

  async function waitFor(label, read) {
    const deadline = performance.now() + 16_000;
    while (performance.now() < deadline) {
      if (terminal.exitCode !== null || terminal.signalCode !== null) {
        const error = stripVTControlCharacters(output).split(/\r?\n/).find(line => /^error[: ]/i.test(line));
        throw new Error(`Native terminal exited before ${label} (status ${terminal.exitCode ?? terminal.signalCode})${error ? `: ${error.slice(0, 200)}` : ""}`);
      }
      const value = await read();
      if (value) return value;
      await sleep(150);
    }
    const screen = stripVTControlCharacters(output).replace(/\s+/g, " ").trim().slice(-600);
    throw new Error(`Native terminal did not reach ${label} (thread visible: ${Boolean(parentId)}; synthetic screen: ${screen})`);
  }

  async function waitForTurn(text) {
    return waitFor(text, async () => {
      if (!parentId) {
        // The fixture's private app-server has exactly one loaded thread before follow-up starts.
        const { data } = await observer.request("thread/loaded/list", { limit: 2 });
        assert(data.length <= 1, "The native terminal created more than one loaded thread");
        [parentId] = data;
        if (!parentId) return undefined;
      }
      const { data } = await observer.request("thread/turns/list", { threadId: parentId, limit: 4, itemsView: "full" });
      const turn = data.find(item => item.status === "completed" && item.items.some(entry =>
        entry.type === "userMessage" && entry.content.some(part => part.type === "text" && part.text === text)));
      return turn?.items.some(entry => entry.type === "agentMessage" && entry.text === reply) ? turn : undefined;
    });
  }

  return {
    waitForTurn,
    get parentId() { return parentId; },
    async turn(text) {
      terminal.stdin.write(`\x1b[200~${text}\x1b[201~`);
      await waitFor(`composition of ${text}`, () => stripVTControlCharacters(output).includes(text));
      terminal.stdin.write("\r");
      return waitForTurn(text);
    },
    async close() {
      terminal.kill("SIGTERM");
      await closed;
    },
  };
}

export async function probeSelectedTurn(url, params, terminalOptions) {
  const interactive = await client(url);
  let followUp;
  let terminal;
  try {
    await interactive.initialize("fixture-terminal");
    let parentId, approvedId;
    if (terminalOptions) {
      terminal = startTerminal(terminalOptions, params, interactive);
      await terminal.waitForTurn(earlier);
      ({ parentId } = terminal);
      approvedId = (await terminal.turn(approved)).id;
      await terminal.turn(later);
    } else {
      const { thread } = await interactive.request("thread/start", params);
      parentId = thread.id;
      await interactive.turn(parentId, earlier);
      approvedId = await interactive.turn(parentId, approved);
      await interactive.turn(parentId, later);
    }

    followUp = await client(url);
    await followUp.initialize("fixture-follow-up");
    const { data } = await followUp.request("thread/turns/list", { threadId: parentId, limit: 4, itemsView: "full" });
    const selected = data.find(item => item.id === approvedId);
    assert.equal(selected?.status, "completed");
    const requestItems = selected.items.filter(item => item.type === "userMessage");
    const answerItems = selected.items.filter(item => item.type === "agentMessage");
    assert.equal(requestItems.length, 1);
    const text = requestItems[0].content.filter(part => part.type === "text").map(part => part.text).join("\n");
    const answer = answerItems.at(-1)?.text;
    assert(text === approved && answer === reply, "The selected turn did not contain the expected text and answer");

    const { thread: isolated } = await followUp.request("thread/start", { ...params, ephemeral: true });
    assert.notEqual(isolated.id, parentId);
    await followUp.turn(isolated.id, JSON.stringify({ question: followup, approvedTurn: { text, answer } }));
    if (terminal) await terminal.turn(continued);
    else await interactive.turn(parentId, continued);
  } finally {
    followUp?.close();
    interactive.close();
    await terminal?.close();
  }
}
