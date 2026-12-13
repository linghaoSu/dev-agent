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
  request.mockImplementation((_url, _options, respond) => {
    const event = new EventEmitter();
    return Object.assign(event, { end(body: string) {
      reads.push(JSON.parse(body));
      const value = responses.shift();
      if (value === "reset") return event.emit("error", { code: "ECONNRESET" });
      const reply = Object.assign(new EventEmitter(), { statusCode: typeof value === "number" ? value : 200, destroy() {} });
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
  return { reads, channel, options, assertAccess, controller, signal: controller.signal };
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

  it("requires an explicit owner grant independent of ordinary terminal access", async () => {
    const { channel, options, signal, reads, assertAccess } = fixture(response);
    expect(await channel.readLatestCompletedTurn(signal)).toBeUndefined();
    const denied = new SessionActorChannel({ ...options, authorizeTurn: async () => false });
    expect(await denied.readLatestCompletedTurn(signal)).toBeUndefined();
    expect(assertAccess).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
  });

  it("uses the existing authenticated route and reauthorizes both preview and confirmation", async () => {
    const { options, signal, reads, assertAccess } = fixture(response, response);
    const authorizeTurn = vi.fn(async () => true);
    const channel = new SessionActorChannel({ ...options, authorizeTurn });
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
    const { options, signal, reads, assertAccess } = fixture(response, response);
    const authorizeTurn = vi.fn(async () => true);
    const channel = new SessionActorChannel({ ...options, authorizeTurn });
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
    const { options, signal, reads } = fixture(value, response);
    const channel = new SessionActorChannel({ ...options, authorizeTurn: async () => true });
    expect(await channel.readLatestCompletedTurn(signal, selected.turnId)).toBeUndefined();
    expect(reads).toHaveLength(1);
  });
});
