import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import WebSocket from "ws";
import { projectCodexCompletedTurn } from "../../packages/runner/src/agents/codex-completed-turn.ts";

type NativeFrame = { id?: number; method?: string; result?: unknown; error?: { code?: number }; params?: {
  threadId?: string; thread?: { id: string; cwd: string }; turnId?: string; turn?: { id: string; status: string };
  item?: { id: string; type: string };
} };

/** Connect only to the fixture-owned app-server in the exact signed-in Docker container. */
export async function openSelectedCodexItems(containerId: string, root: string, workspace: string) {
  assert.match(containerId, /^[a-f0-9]{64}$/);
  const relay = spawn("docker", ["exec", "-i", containerId, "/usr/local/bin/node", "-e", [
    "const socket = require('node:net').connect('/tmp/ci-agent-selected-item-native/native.sock');",
    "socket.on('error', () => { process.exitCode = 1; process.stdin.destroy(); });",
    "process.stdin.pipe(socket).pipe(process.stdout);",
  ].join(" ")], { stdio: ["pipe", "pipe", "ignore"] });
  const endpoint = join(root, "observer.sock");
  const listener = createServer(peer => {
    listener.close();
    peer.on("error", () => peer.destroy());
    relay.stdin.on("error", () => peer.destroy());
    relay.once("exit", () => peer.destroy());
    peer.pipe(relay.stdin);
    relay.stdout.pipe(peer);
  });
  let socket: WebSocket | undefined;
  const close = () => {
    socket?.terminate();
    relay.kill();
    listener.close();
  };
  relay.on("error", close);
  try {
    await once(listener.listen(endpoint), "listening", { signal: AbortSignal.timeout(5_000) });
    socket = new WebSocket(`ws+unix://${endpoint}:/`, { maxPayload: 2 * 1024 * 1024, handshakeTimeout: 5_000 });
    socket.on("error", close);
    await once(socket, "open", { signal: AbortSignal.timeout(5_000) });
    let threadId: string | undefined;
    let nextRequest = 0;
    const pending = new Map<number, (message: NativeFrame) => void>();
    const observed = new Map<string, Map<string, string>>();
    const started = new Set<string>();
    const completed: string[] = [];
    let subscribed = false;
    socket.on("message", data => {
      const frame = JSON.parse(data.toString()) as NativeFrame;
      if (frame.id !== undefined) pending.get(frame.id)?.(frame);
      const event = frame.params;
      if (frame.method === "thread/started" && event?.thread?.cwd === workspace) threadId ??= event.thread.id;
      if (!subscribed || !threadId || event?.threadId !== threadId) return;
      if (frame.method === "turn/started" && event.turn?.id) started.add(event.turn.id);
      if (frame.method === "item/completed" && event.turnId && started.has(event.turnId) && event.item &&
          (event.item.type === "userMessage" || event.item.type === "agentMessage")) {
        const items = observed.get(event.turnId) ?? new Map<string, string>();
        items.set(event.item.id, event.item.type);
        observed.set(event.turnId, items);
      }
      if (frame.method === "turn/completed" && event.turn && started.delete(event.turn.id) && event.turn.status === "completed") {
        completed.push(event.turn.id);
      }
    });
    const request = <T>(method: string, params: object): Promise<T> => {
      const id = ++nextRequest;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out at ${method}`)); }, 10_000);
        pending.set(id, frame => {
          pending.delete(id);
          clearTimeout(timer);
          if (frame.error) reject(new Error(`Stock Codex rejected ${method} (${frame.error.code ?? "unknown"})`));
          else resolve(frame.result as T);
        });
        socket!.send(JSON.stringify({ id, method, params }));
      });
    };
    await request("initialize", { clientInfo: { name: "dev-agent-docker-selected-items-fixture", version: "1" },
      capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: "initialized", params: {} }));
    return {
      close,
      threadId: () => threadId,
      completedTurn: (index: number) => completed[index],
      async subscribe(id: string) {
        assert.equal(id, threadId);
        const resumed = await request<{ thread: { id: string; turns: unknown[] } }>("thread/resume", { threadId: id, excludeTurns: true });
        assert.equal(resumed.thread.id, id);
        assert.deepEqual(resumed.thread.turns, []);
        subscribed = true;
      },
      async readSelected(turnId: string) {
        assert(threadId && completed.includes(turnId));
        const items = observed.get(turnId);
        assert(items && [...items.values()].includes("userMessage") && [...items.values()].includes("agentMessage"),
          "The trusted peer did not observe both selected text item IDs");
        assert(items.size <= 32);
        const itemIds = [...items.keys()];
        const { data } = await request<{ data: Array<{ turnId: string; item: { id: string; type: string } }> }>(
          "thread/items/read", { threadId, turnId, itemIds });
        assert.equal(data.length, itemIds.length);
        assert(data.every(row => row.turnId === turnId && items.get(row.item.id) === row.item.type));
        return projectCodexCompletedTurn([{ id: turnId, status: "completed", items: data.map(row => row.item) }], turnId);
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
