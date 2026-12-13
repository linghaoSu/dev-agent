import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionTurnSelection, sessionTurnDigest, type SessionTurnApproval } from "../apps/server/src/runtime/substrate/session-turn-selection.ts";

function fixture() {
  const controller = new AbortController();
  const binding = {
    taskId: randomUUID(), sessionId: randomUUID(), openedAt: new Date().toISOString(), gitlabUserId: 9,
    actorUid: randomUUID(), bootId: randomUUID(), runOwner: randomUUID(), credentialId: "credential",
    projectId: 7, mergeRequestIid: 2, generation: 4, headSha: "a".repeat(40), inputRevision: 19,
    expiresAt: Date.now() + 300_000, authorizedUntil: Date.now() + 90_000,
  };
  const turn = { threadId: randomUUID(), turnId: randomUUID(), preview: { text: "my secret", answer: "synthetic answer" } };
  const authorize = vi.fn(async (_signal: AbortSignal): Promise<typeof binding | undefined> => binding);
  const read = vi.fn(async (_signal: AbortSignal, _expected?: string) => turn);
  const reserve = vi.fn(async (_pin: SessionTurnApproval, _signal: AbortSignal) => true);
  const create = () => createSessionTurnSelection({
    lifetime: controller.signal, authorize, read, reserve, redact: value => value.replace("secret", "***"),
  });
  return { controller, binding, turn, authorize, read, reserve, create, ...create() };
}

describe("v2 native Session explicit preview and confirmation", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("requires a fresh preview on this attachment and reserves only a redacted digest exactly once", async () => {
    const f = fixture();
    const { turnId } = f.turn;
    expect(await f.confirm(turnId)).toBeUndefined();
    expect(f.read).not.toHaveBeenCalled();
    const preview = { text: "my ***", answer: "synthetic answer" };
    const { turnId: nonce, preview: shown } = (await f.select())!;
    expect(shown).toEqual(preview);
    expect(nonce).not.toBe(turnId);
    expect(f.reserve).not.toHaveBeenCalled();
    expect(await f.create().confirm(nonce)).toBeUndefined();
    const approved = await f.confirm(nonce);
    expect(approved).not.toBe(nonce);
    expect(approved).toBeTruthy();
    expect(f.reserve.mock.calls[0][0]).toEqual({
      approvalId: approved, binding: f.binding, threadId: f.turn.threadId, turnId,
      digest: sessionTurnDigest({ ...f.turn, preview }), confirmBefore: expect.any(Number),
    });
    expect(await f.confirm(nonce)).toBeUndefined();
    expect(f.read.mock.calls.map(args => args[1])).toEqual([undefined, turnId]);
    expect(f.reserve).toHaveBeenCalledTimes(1);
  });

  it.each(["unchanged", "credential", "content"])("rejects late confirmation after reselecting the same turn (%s)", async change => {
    const f = fixture();
    const first = (await f.select())!;
    if (change === "credential") f.binding.credentialId = randomUUID();
    if (change === "content") f.turn.preview.answer += "!";
    const second = (await f.select())!;
    expect(first.turnId).not.toBe(second.turnId);
    expect(await f.confirm(first.turnId)).toBeUndefined();
    expect(await f.confirm(f.turn.turnId)).toBeUndefined();
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.reserve).not.toHaveBeenCalled();
    expect(await f.confirm(second.turnId)).toBeTruthy();
    expect(f.reserve).toHaveBeenCalledTimes(1);
  });

  it.each(["taskId", "sessionId", "openedAt", "gitlabUserId", "actorUid", "bootId", "runOwner", "credentialId",
    "projectId", "mergeRequestIid", "generation", "headSha", "inputRevision", "expiresAt", "authorizedUntil"] as const)(
    "refuses changed %s before another read", async key => {
      const f = fixture();
      const { turnId: nonce } = (await f.select())!;
      const value = f.binding[key];
      Object.assign(f.binding, { [key]: typeof value === "number" ? value + 1 : key === "openedAt"
        ? new Date(Date.now() - 9000).toISOString() : key === "headSha" ? "b".repeat(40) : randomUUID() });
      expect(await f.confirm(nonce)).toBeUndefined();
      expect(f.read).toHaveBeenCalledTimes(1);
      expect(f.reserve).not.toHaveBeenCalled();
    });

  it.each(["thread", "turn", "text", "answer", "revoke", "cancel", "expired"])("discards a read after %s", async reason => {
    vi.useFakeTimers();
    const f = fixture();
    const { turnId: nonce } = (await f.select())!;
    f.read.mockImplementationOnce(async () => {
      if (reason === "thread") f.turn.threadId = randomUUID();
      if (reason === "turn") f.turn.turnId = randomUUID();
      if (reason === "text" || reason === "answer") f.turn.preview[reason] += "!";
      if (reason === "revoke") f.authorize.mockResolvedValue(undefined);
      if (reason === "cancel") f.controller.abort();
      if (reason === "expired") vi.advanceTimersByTime(60_001);
      return f.turn;
    });
    expect(await f.confirm(nonce)).toBeUndefined();
    if (reason === "cancel") expect(f.read.mock.calls[1][0].aborted).toBe(true);
    expect(f.reserve).not.toHaveBeenCalled();
  });

  it.each(["session", "owner", "minute"])("bounds confirmation by %s expiry", async kind => {
    vi.useFakeTimers();
    const f = fixture();
    if (kind === "session") f.binding.expiresAt = Date.now() + 500;
    if (kind === "owner") f.binding.authorizedUntil = Date.now() + 500;
    const { turnId: nonce } = (await f.select())!;
    vi.advanceTimersByTime(kind === "minute" ? 60_000 : 500);
    expect(await f.confirm(nonce)).toBeUndefined();
    expect(f.read).toHaveBeenCalledTimes(1);
  });

  it("does not return an identifier after authorization was revoked during the atomic reservation", async () => {
    const f = fixture();
    const { turnId: nonce } = (await f.select())!;
    f.reserve.mockImplementationOnce(async () => {
      f.authorize.mockResolvedValue(undefined);
      return true;
    });
    expect(await f.confirm(nonce)).toBeUndefined();
    expect(f.reserve).toHaveBeenCalledTimes(1);
  });
});
