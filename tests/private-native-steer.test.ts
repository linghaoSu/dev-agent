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
      approvalPolicy: "never", sandbox: "danger-full-access", ephemeral: true });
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

// @ts-expect-error The Actor image runs plain ESM.
import { runControlledTurn } from "../docker/substrate-private-question/controlled-turn.mjs";

it.skipIf(!executable).each(["guided", "empty"] as const)(
  "pinned Codex private Actor accepts only the new answer when the direction response is %s", async mode => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "controlled-private-"));
    const model = "gpt-6.2-sol";
    const binding = { ...scope, model, prompt: "initial question", method: "oauth", control: "steer-v1" };
    let release!: (response: Response) => void;
    const first = new Promise<Response>(resolve => { release = resolve; });
    const ticket = "f24b98d4-878f-4b94-9052-645893f47066";
    const stream = (text: string, id: string) => new Response(responseStream(text, model, id),
      { headers: { "content-type": "text/event-stream" } });
    const seen: Array<[string, Record<string, unknown>]> = [];
    const send = async (kind: string, payload: Record<string, unknown>) => {
      seen.push([kind, payload]);
      if (kind === "responses") return first;
      if (kind !== "direction") throw new Error("unexpected request");
      if (payload.op === "poll") return payload.sequence === 1 ? Response.json({ ticket }) : new Response(null, { status: 204 });
      if (payload.op === "take") return Response.json(command);
      if (payload.op === "confirm") {
        release(stream("initial answer", "initial"));
        return new Response(null, { status: 204 });
      }
      if (payload.op === "model") return stream(mode === "guided" ? "guided answer" : "", "guided");
      throw new Error("unexpected action");
    };
    try {
      const answer = runControlledTurn(binding, send, AbortSignal.timeout(18000), executable, root);
      if (mode === "guided") await expect(answer).resolves.toEqual({ applied: 1, answer: "guided answer" });
      else await expect(answer).rejects.toThrow("private_turn_unavailable");
      const poll = { sequence: 1, inputSha256: scope.inputSha256 };
      expect(seen.filter(([, payload]) => payload.sequence !== 2)).toEqual([
        ["responses", { model, input: binding.prompt, store: false }],
        ["direction", { op: "poll", ...poll }],
        ...["take", "confirm", "model"].map(op => ["direction", { op, ticket, ...poll }]),
      ]);
    } catch (error) {
      throw new Error("Controlled private Actor failed after: " + seen.map(([k, x]) => x.op ?? k).join(", "), { cause: error });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 25000);

it.skipIf(!executable).each(["normal", "unconfirmed"] as const)(
  "pinned Codex private Actor handles %s without a second grant", async mode => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "controlled-private-"));
    const model = "gpt-6.2-sol";
    const binding = { ...scope, model, prompt: "initial question", method: "oauth", control: "steer-v1" };
    const seen: string[] = [];
    const send = async (kind: string, payload: { op?: string }, signal: AbortSignal) => {
      seen.push(payload.op ?? kind);
      if (kind === "responses") {
        if (mode === "unconfirmed") await once(signal, "abort");
        return new Response(responseStream("original answer", model), { headers: { "content-type": "text/event-stream" } });
      }
      if (payload.op === "poll") return mode === "normal"
        ? new Response(null, { status: 204 }) : Response.json({ ticket: "one-ticket" });
      if (payload.op === "take") return Response.json(command);
      return new Response(null, { status: 409 });
    };
    try {
      const result = runControlledTurn(binding, send, AbortSignal.timeout(15000), executable, root);
      if (mode === "normal") {
        await expect(result).resolves.toEqual({ answer: "original answer" });
        expect(seen.filter(item => item !== "poll")).toEqual(["responses"]);
      } else {
        await expect(result).rejects.toThrow("private_turn_unavailable");
        expect(seen).toEqual(["responses", "poll", "take", "confirm"]);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
