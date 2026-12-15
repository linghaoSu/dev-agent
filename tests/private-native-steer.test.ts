import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { codexControlledNativeCommand, CONTROLLED_SINGLE_THREAD_BRIDGE_HASH } from "../packages/runner/src/codex-controlled-bridge.ts";
// @ts-expect-error The Actor image runs plain ESM.
import { privateTurnControl } from "../docker/substrate-private-question/active-turn.mjs";
import { responseStream } from "./helpers/codex-responses-fixture.mjs";

const scope = { runId: "run", actorUid: "actor", inputSha256: "a".repeat(64) };
const command = { ...scope, sequence: 1, kind: "steer", text: "guided-followup" };
const native = { ...scope, threadId: "thread", turnId: "turn" };

it("fences stale, wrong-actor, concurrent, unconfirmed and closed private commands", async () => {
  const calls: string[] = [];
  const control = privateTurnControl(native, async (method: string) => {
    calls.push(method);
    return { result: { turnId: "wrong" } };
  }, new AbortController().signal);
  for (const override of [{ actorUid: "another" }, { runId: "another" }, { inputSha256: "b".repeat(64) },
    { sequence: 2 }, { kind: "turn/start" }, { text: "" }]) {
    await expect(control.apply({ ...command, ...override })).rejects.toThrow();
  }
  const failed = control.apply(command);
  await Promise.all([
    expect(control.apply({ ...command, sequence: 2 })).rejects.toThrow("inactive_private_turn"),
    expect(failed).rejects.toThrow("private_direction_unconfirmed"),
  ]);
  await expect(control.apply({ ...command, sequence: 2 })).rejects.toThrow("inactive_private_turn");
  expect(calls).toEqual(["turn/steer"]);
});

const executable = process.env.CODEX_CONTROLLED_BRIDGE_TEST_EXECUTABLE;
it.skipIf(!executable)("pinned Codex steers the same running private turn and interrupts only its successor", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "private-steer-"));
  const home = path.join(root, ".codex");
  fs.mkdirSync(home, { mode: 0o700 });
  const model = "private-no-model";
  const requests: string[] = [];
  const held: http.ServerResponse[] = [];
  const upstream = http.createServer(async (req, res) => {
    if (req.url !== "/v1/responses") return res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    if (requests.length === 1 || body.includes("hold-second-turn")) held.push(res);
    else res.writeHead(200, { "content-type": "text/event-stream" }).end(responseStream("guided-answer", model, "guided"));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("loopback port unavailable");
  fs.writeFileSync(path.join(home, "config.toml"), [
    'model_provider = "private_no_model"', 'check_for_update_on_startup = false',
    '[model_providers.private_no_model]', 'name = "Local model fixture"',
    'base_url = "http://127.0.0.1:' + address.port + '/v1"', 'wire_api = "responses"', 'requires_openai_auth = false',
  ].join("\n"));
  const [, ...args] = codexControlledNativeCommand(executable!, CONTROLLED_SINGLE_THREAD_BRIDGE_HASH);
  const child = spawn(executable!, args, { cwd: root, env: { HOME: root, CODEX_HOME: home, PATH: process.env.PATH } });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  type Response = { id?: number; method?: string; result?: { thread?: { id: string }; turn?: { id: string }; turnId?: string };
    params?: { turn?: { id: string; status: string } }; error?: { code: number } };
  const frames: Response[] = [];
  lines.on("line", line => frames.push(JSON.parse(line)));
  let serial = 0;
  const rpc = async (method: string, params: object) => {
    const id = ++serial;
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    await expect.poll(() => frames.some(frame => frame.id === id), { timeout: 8000 }).toBe(true);
    return frames.find(frame => frame.id === id)!;
  };
  const input = (text: string) => [{ type: "text", text, text_elements: [] }];
  const status = (id: string) => frames.find(f => f.method === "turn/completed" && f.params?.turn?.id === id)?.params?.turn?.status;
  try {
    expect((await rpc("initialize", { clientInfo: { name: "private_test", version: "1" } })).error).toBeUndefined();
    child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
    const thread = await rpc("thread/start", { cwd: root, model, modelProvider: "private_no_model",
      approvalPolicy: "never", sandbox: "read-only", ephemeral: true });
    const threadId = thread.result?.thread?.id;
    expect(threadId).toBeTruthy();
    const first = (await rpc("turn/start", { threadId, input: input("initial-question") })).result!.turn!.id;
    await expect.poll(() => held.length, { timeout: 8000 }).toBe(1);
    const signal = new AbortController().signal;
    const active = privateTurnControl({ ...scope, threadId, turnId: first }, rpc, signal);
    await active.apply(command);
    await expect(active.apply(command)).rejects.toThrow("inactive_private_turn");
    held[0].writeHead(200, { "content-type": "text/event-stream" }).end(responseStream("initial-answer", model, "first"));
    await expect.poll(() => status(first), { timeout: 8000 }).toBe("completed");
    active.close();
    expect(requests[1]).toContain("guided-followup");
    expect(frames.filter(f => f.method === "turn/started")).toHaveLength(1);
    const second = (await rpc("turn/start", { threadId, input: input("hold-second-turn") })).result!.turn!.id;
    await expect.poll(() => held.length, { timeout: 8000 }).toBe(2);
    expect((await rpc("turn/steer", { threadId, expectedTurnId: first, input: input("stale") })).error).toBeDefined();
    const successor = privateTurnControl({ ...scope, runId: "next", threadId, turnId: second }, rpc, signal);
    await successor.apply({ ...scope, runId: "next", sequence: 1, kind: "interrupt" });
    await expect.poll(() => status(second), { timeout: 8000 }).toBe("interrupted");
  } finally {
    lines.close();
    child.kill("SIGKILL");
    upstream.close();
    upstream.closeAllConnections();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 45000);
