import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The Manager image uses plain ESM.
import { deliverManagerResult } from "../docker/substrate-review/manager-result.mjs";

describe("signed Substrate Manager delivery", () => {
  const input = { runId: "pinned-run", actorUid: "pinned-actor" };
  const path = "https://review.example.test/internal/substrate/runs/pinned-run";
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const answer = { status: "planned", targetSha: "b".repeat(40), markdown: "Ready" };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["result", "git-candidate"])("replays only the same signed %s PUT when a Worker reclaims", async kind => {
    const result = kind === "result" ? answer : { status: kind, targetSha: answer.targetSha, bundle: "fixture" };
    const send = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await deliverManagerResult(path, privateKey, input, result, new AbortController().signal);
    expect(send).toHaveBeenCalledTimes(2);
    const body = JSON.stringify(kind === "result" ? answer : { targetSha: answer.targetSha, bundle: "fixture" });
    const context = Buffer.from(`ci-agent.substrate.review.${kind}.v1\n${input.runId}\n${input.actorUid}\n`);
    const signature = new Headers(send.mock.calls[0]![1]?.headers).get("x-dev-agent-manager-signature")!;
    expect(verify(null, Buffer.concat([context, createHash("sha256").update(body).digest()]),
      publicKey, Buffer.from(signature, "base64url"))).toBe(true);
    for (const [url, init] of send.mock.calls) {
      expect(url).toBe(`${path}/${kind}`);
      expect(init).toMatchObject({ method: "PUT", body, headers: { "x-dev-agent-manager-signature": signature } });
    }
  });

  it.each([400, 401, 403, 409, 500])("stops on HTTP %i", async status => {
    const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
    await expect(deliverManagerResult(path, privateKey, input, answer, new AbortController().signal))
      .rejects.toThrow(`HTTP ${status}`);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["cancel", "deadline"])("bounds permanent missing receipts by %s", async cause => {
    const cancellation = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
      ms === 120_000 ? deadline.signal : new AbortController().signal);
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      (cause === "cancel" ? cancellation : deadline).abort();
      return new Response(null, { status: 404 });
    });
    await expect(deliverManagerResult(path, privateKey, input, answer, cancellation.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(timeout).toHaveBeenCalledWith(120_000);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
