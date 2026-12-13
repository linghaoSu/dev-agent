import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { SessionActorChannel } from "../apps/server/src/runtime/substrate/session-actor-channel.ts";

const request = vi.hoisted(() => vi.fn());
vi.mock("node:https", async importOriginal => ({ ...await importOriginal<typeof import("node:https")>(), request }));

const identity = { actorUid: randomUUID(), sessionId: randomUUID(), generation: randomUUID() };
const receipt = { ...identity, chunks: [Buffer.from("next").toString("base64")], offset: 9, exited: false };

function fixture(...responses: (number | "reset" | "partial" | object)[]) {
  const reads: unknown[] = [];
  const controller = new AbortController();
  const headers: Record<string, string> = {};
  request.mockImplementation((_url, _options, respond) => {
    const event = new EventEmitter();
    return Object.assign(event, { end(body: string) {
      reads.push(JSON.parse(body));
      const value = responses.shift();
      if (value === "reset") return event.emit("error", { code: "ECONNRESET" });
      const reply = Object.assign(new EventEmitter(), { headers, statusCode: typeof value === "number" ? value : 200, destroy() {} });
      respond(reply);
      if (value === "partial") {
        reply.emit("data", Buffer.from("{"));
        reply.emit("aborted");
        return;
      }
      reply.emit("data", Buffer.from(JSON.stringify(value)));
      reply.emit("end");
    } });
  });
  const assertAccess = vi.fn(async () => {});
  const options = {
    endpoint: { origin: "https://router.example", tls: { ca: Buffer.alloc(0), cert: Buffer.alloc(0), key: Buffer.alloc(0) } },
    binding: { ...identity, atespace: "fixture", actorName: "subject", capability: "c".repeat(43) },
    assertAccess,
  };
  const channel = new SessionActorChannel(options);
  return { reads, headers, channel, options, assertAccess, controller, signal: controller.signal };
}

describe("Substrate terminal output", () => {
  it.each(["reset", "partial", 502, 503, 504] as const)("rechecks the opening and reads an interrupted page once after %s", async issue => {
    const { channel, reads, assertAccess, signal } = fixture(issue, receipt, { ...receipt, chunks: [] });
    const first = await channel.output(5, signal);
    const second = await channel.output(first.offset, signal);
    expect(Buffer.concat([...first.chunks, ...second.chunks]).toString()).toBe("next");
    expect(reads).toEqual([5, 5, 9].map(after => ({ ...identity, after })));
    expect(assertAccess).toHaveBeenCalledTimes(3);
  });

  it("limits interrupted reads and never replays input", async () => {
    const { channel, reads, signal } = fixture("reset", "reset", "reset");
    await expect(channel.output(5, signal)).rejects.toThrow();
    await expect(channel.input(6, Buffer.from("x"), signal)).rejects.toThrow();
    expect(reads).toHaveLength(3);
  });

  it("does not read again after ownership is lost", async () => {
    const { channel, reads, assertAccess, signal } = fixture("partial", receipt);
    assertAccess.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("closed"));
    await expect(channel.output(5, signal)).rejects.toThrow("closed");
    expect(reads).toHaveLength(1);
  });

  it.each([401, 403, 409, { ...receipt, offset: 5 }, { ...receipt, generation: randomUUID() },
    { ...receipt, actorUid: randomUUID() }, { ...receipt, sessionId: randomUUID() }])("rejects invalid responses without retry %#", async response => {
    const { channel, reads, signal } = fixture(response, receipt);
    await expect(channel.output(5, signal)).rejects.toThrow();
    expect(reads).toHaveLength(1);
  });

  it("rejects another generation even on the retry", async () => {
    const { channel, signal } = fixture("reset", { ...receipt, generation: randomUUID() });
    await expect(channel.output(5, signal)).rejects.toThrow();
  });
});

describe("opt-in Session turn reads", () => {
  const selected = { threadId: randomUUID(), turnId: randomUUID(), preview: { text: "input", answer: "output" } };
  const response = { ...identity, ...selected };

  const opening = { ...receipt, offset: 0, chunks: [] };
  const header = "x-ci-agent-session-turn";

  it("requires an explicit owner grant independent of ordinary terminal access", async () => {
    const { channel, options, headers, signal, reads, assertAccess } = fixture(opening, opening);
    headers[header] = "v1";
    await channel.output(0, signal);
    expect(channel.supportsTurns).toBe(false);
    expect(await channel.readLatestCompletedTurn(signal)).toBeUndefined();
    const denied = new SessionActorChannel({ ...options, authorizeTurn: async () => false });
    await denied.output(0, signal);
    expect(await denied.readLatestCompletedTurn(signal)).toBeUndefined();
    expect(assertAccess).toHaveBeenCalledTimes(2);
    expect(reads).toEqual([{ ...identity, after: 0 }, { ...identity, after: 0 }]);
  });

  it.each(["", "v2", "v1, v1"])("never upgrades an old opening after header %s", async value => {
    const { options, headers, signal, reads } = fixture(opening, opening);
    const channel = new SessionActorChannel({ ...options, authorizeTurn: async () => true });
    if (value) headers[header] = value;
    await channel.output(0, signal);
    headers[header] = "v1";
    await channel.output(0, signal);
    expect(await channel.readLatestCompletedTurn(signal)).toBeUndefined();
    expect(reads).toHaveLength(2);
  });

  it("does not acknowledge malformed output, different generations, exited or closed sessions", async () => {
    const { options, headers, signal } = fixture({ ...opening, offset: 42 }, { ...opening, generation: randomUUID() },
      { ...opening, exited: true }, opening);
    headers[header] = "v1";
    const channel = new SessionActorChannel({ ...options, authorizeTurn: async () => true });
    for (let i = 0; i < 2; i++) {
      await expect(channel.output(0, signal)).rejects.toThrow();
      expect(channel.supportsTurns).toBe(false);
    }
    await channel.output(0, signal);
    expect(channel.supportsTurns).toBe(false);
    channel.close();
    await channel.output(0, signal);
    expect(channel.supportsTurns).toBe(false);
  });

  async function authenticated(...values: Parameters<typeof fixture>) {
    const { options, headers, signal, reads, assertAccess } = fixture(opening, ...values);
    const authorizeTurn = vi.fn(async () => true);
    const channel = new SessionActorChannel({ ...options, authorizeTurn });
    headers[header] = "v1";
    expect(await channel.readLatestCompletedTurn(signal)).toBeUndefined();
    await channel.output(0, signal);
    expect(channel.supportsTurns).toBe(true);
    expect(reads.shift()).toEqual({ ...identity, after: 0 });
    assertAccess.mockClear();
    return { channel, signal, reads, authorizeTurn, assertAccess, options };
  }

  it("uses the existing authenticated route and reauthorizes both preview and confirmation", async () => {
    const { channel, signal, reads, assertAccess, authorizeTurn, options } = await authenticated(response, response);
    expect(await channel.readLatestCompletedTurn(signal)).toEqual(selected);
    expect(await channel.readLatestCompletedTurn(signal, selected.turnId)).toEqual(selected);
    expect(reads).toEqual([identity, { ...identity, expectedTurnId: selected.turnId }]);
    expect(assertAccess).toHaveBeenCalledTimes(4);
    expect(authorizeTurn).toHaveBeenCalledTimes(4);
    const [url, { agent, headers }] = request.mock.calls.at(-1)!;
    expect(url.href).toBe("https://router.example/ci-agent/session/turn");
    expect(headers["ate-target-actor"]).toBe("fixture/subject");
    expect(headers.Authorization).toBe("Bearer " + options.binding.capability);
    expect(agent.options).toMatchObject({ rejectUnauthorized: true, ...options.endpoint.tls });
  });

  it("never returns a late reply after the opening or owner authorization changes", async () => {
    const { channel, signal, reads, assertAccess, authorizeTurn } = await authenticated(response, response);
    authorizeTurn.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await channel.readLatestCompletedTurn(signal)).toBeUndefined();
    assertAccess.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("changed"));
    expect(await channel.readLatestCompletedTurn(signal)).toBeUndefined();
    expect(reads).toHaveLength(2);
  });

  it.each(["partial", "reset", 503, { ...response, actorUid: randomUUID() }, { ...response, sessionId: randomUUID() },
    { ...response, generation: randomUUID() }, { ...response, turnId: randomUUID() }, { ...response, history: [selected] },
    { ...response, preview: { ...selected.preview, answer: " " } },
    { ...response, preview: { ...selected.preview, tools: [] } },
    { ...response, preview: { ...selected.preview, text: "x".repeat(16_385) } },
  ] as const)("rejects unconfirmed or excessive replies without retries %#", async value => {
    const { channel, signal, reads } = await authenticated(value, response);
    expect(await channel.readLatestCompletedTurn(signal, selected.turnId)).toBeUndefined();
    expect(reads).toHaveLength(1);
  });
});
