import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { createSessionServer, turnSelectionEnabled } from "../docker/substrate-session/session-ingress.mjs";
import { turnClient } from "../docker/substrate-session/turn-channel.mjs";

const identity = { sessionId: randomUUID(), actorUid: randomUUID(), generation: randomUUID() };
const capability = randomUUID();
const root = "88888888-2222-3333-4444-555555555555";
const turnId = "01234567-89ab-cdef-9087-654321abcdef";
const origin = "https://session.example";
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

async function listen(readLatestCompletedTurn: ReturnType<typeof turnClient>, currentRoot: () => string | undefined, enabled = true) {
  const selection = turnSelectionEnabled(origin, { origin, ...(enabled ? { turnSelectionVersion: 1 } : {}) });
  const server = createSessionServer({
    ...identity, capability, selection, currentRoot,
    pty: { readLatestCompletedTurn, activity: async () => ({ main: "idle" }), output: after => ({ offset: after, chunks: [] }) },
  });
  cleanup.push(() => { server.close(); server.closeAllConnections(); });
  await once(server.listen(0, "127.0.0.1"), "listening");
  return (args: Record<string, unknown> = {}, path = "turn", signal?: AbortSignal, secret: string = capability) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/ci-agent/session/${path}`, {
      method: "POST", signal, headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
      body: JSON.stringify({ ...identity, ...args }),
    });
}

it("keeps file-based, legacy and malformed boot replies closed without changing output or activity", async () => {
  expect(turnSelectionEnabled(undefined, { origin, turnSelectionVersion: 1 })).toBe(false);
  expect(turnSelectionEnabled(origin, { origin: "https://different.example", turnSelectionVersion: 1 })).toBe(false);
  for (const turnSelectionVersion of [undefined, "1", true, 2]) {
    expect(turnSelectionEnabled(origin, { origin, turnSelectionVersion })).toBe(false);
  }
  const reader = vi.fn(async () => undefined);
  const post = await listen(reader, () => root, false);
  expect((await post()).status).toBe(404);
  expect(await (await post({}, "activity")).json()).toEqual({ ...identity, main: "idle" });
  expect(await (await post({ after: 7 }, "output")).json()).toEqual({ ...identity, offset: 7, chunks: [] });
  expect(reader).not.toHaveBeenCalled();
});

it.each([false, true])("limits boot capability acknowledgement to authenticated output (selection=%s)", async enabled => {
  const post = await listen(vi.fn(async () => undefined), () => root, enabled);
  const header = "x-ci-agent-session-turn";
  const output = await post({ after: 0 }, "output");
  expect(output.status).toBe(200);
  expect(output.headers.get(header)).toBe(enabled ? "v1" : null);
  expect((await post({}, "activity")).headers.has(header)).toBe(false);
  expect((await post({ after: -1 }, "output")).headers.has(header)).toBe(false);
  expect((await post({ after: 0 }, "output", undefined, "other")).headers.has(header)).toBe(false);
  expect((await post({ after: 0, generation: randomUUID() }, "output")).headers.has(header)).toBe(false);
});

it("rejects a missing or rotated root, changed opening or attempt to target arbitrary history", async () => {
  let owned: string | undefined;
  const reader = vi.fn(async () => {
    owned = randomUUID();
    return { threadId: root, turnId, preview: { text: "synthetic", answer: "fixture" } };
  });
  const post = await listen(reader, () => owned);
  expect((await post()).status).toBe(400);
  owned = root;
  expect((await post({}, "turn", undefined, "other")).status).toBe(401);
  for (const key of Object.keys(identity)) expect((await post({ [key]: randomUUID() })).status).toBe(409);
  for (const args of [{ threadId: root }, { after: 1 }, { turnId }, { expectedTurnId: "invalid" }]) {
    expect((await post(args)).status).toBe(400);
  }
  expect((await post({}, "turn?thread=1")).status).toBe(404);
  expect(reader).not.toHaveBeenCalled();
  const changed = await post();
  expect(changed.status).toBe(400);
  expect(await changed.text()).toBe("");
  expect(reader).toHaveBeenCalledTimes(1);
});

it.skipIf(process.platform !== "linux")("cancels a disconnected ingress read through the real PTY relay, without a retry or stdout leak", async () => {
  const program = spawn("python3", ["docker/docker-session-pty.py", "--substrate-codex-peer-fd3",
    process.execPath, "tests/helpers/turn-channel-peer.mjs"], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
  const exited = once(program, "close");
  const deadline = AbortSignal.timeout(12_000);
  let stdout = "", stderr = "";
  program.stdout!.on("data", chunk => { stdout += chunk; });
  program.stderr!.on("data", chunk => { stderr += chunk; });
  const wait = async (marker: string) => {
    while (!stdout.includes(marker)) {
      if (program.exitCode !== null) throw new Error("Peer exited");
      await once(program.stdout!, "data", { signal: deadline });
    }
  };
  try {
    const post = await listen(turnClient(program.stdio[3] as Duplex), () => root);
    await wait("READY");
    const first = await post();
    expect(first.headers.get("cache-control")).toBe("no-store");
    const projection = { ...identity, threadId: root, turnId, preview: { text: "synthetic-private-input", answer: "synthetic-private-answer" } };
    expect(await first.json()).toEqual(projection);
    const controller = new AbortController();
    const pending = post({ expectedTurnId: turnId }, "turn", controller.signal);
    await wait("PENDING");
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await wait("CANCELLED");
    expect(await (await post({ expectedTurnId: turnId })).json()).toEqual(projection);
    program.stdin!.write(JSON.stringify({ type: "input", id: 1, data: Buffer.from("quit\n").toString("base64") }) + "\n");
    expect((await exited)[0]).toBe(0);
    expect(stdout.includes("READS=3")).toBe(true);
    expect(/synthetic-private|private-diagnostic|tool-output/.test(stderr + stdout)).toBe(false);
  } finally {
    program.stdin!.end();
    if (program.exitCode === null) program.kill();
  }
}, 15_000);
