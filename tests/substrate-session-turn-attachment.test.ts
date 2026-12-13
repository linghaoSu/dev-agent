import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { NativeTurnAttachments, type NativeTurnScope } from "../apps/server/src/runtime/substrate/session-turn-attachment.ts";
import type { SessionTurnApproval } from "../apps/server/src/runtime/substrate/session-turn-selection.ts";

async function fixture() {
  const controller = new AbortController();
  const owner = {
    taskId: randomUUID(), sessionId: randomUUID(), gitlabUserId: 11, credentialId: "personal-oauth",
    projectId: 23, mergeRequestIid: 5, generation: 1, headSha: "b".repeat(40),
  };
  const binding: SessionTurnApproval["binding"] = {
    ...owner, actorUid: randomUUID(), bootId: randomUUID(), runOwner: randomUUID(), inputRevision: 2,
    openedAt: new Date().toISOString(), expiresAt: Date.now() + 120_000, authorizedUntil: Date.now() + 90_000,
  };
  const turn = { threadId: randomUUID(), turnId: randomUUID(), preview: { text: "synthetic secret", answer: "safe answer" } };
  let saved: SessionTurnApproval | undefined;
  let bound: { noteId: number; noteDigest: string } | undefined;
  const grants = {
    reserve: vi.fn(async (pin: SessionTurnApproval) => { saved = pin; return true; }),
    clear: vi.fn(async () => true), abandon: vi.fn(async () => true),
    bind: vi.fn(async (current: typeof binding, id: string, note: { noteId: number; noteDigest: string }) => {
      if (!saved || saved.approvalId !== id || saved.binding.actorUid !== current.actorUid) return;
      if (bound && (bound.noteId !== note.noteId || bound.noteDigest !== note.noteDigest)) return;
      bound = note;
      return { threadId: saved.threadId, turnId: saved.turnId, digest: saved.digest };
    }),
  };
  const service = new NativeTurnAttachments(grants);
  const read = vi.fn(async (_signal: AbortSignal, _expected?: string) => turn);
  const authorize = vi.fn(async (_signal: AbortSignal): Promise<typeof binding | undefined> => binding);
  const selection = service.attach({ lifetime: controller.signal, read, authorize, redact: text => text.replace("secret", "***") });
  const preview = await selection.select();
  expect(preview?.preview.text).toBe("synthetic ***");
  const approvalId = await selection.confirm(preview!.turnId);
  expect(approvalId).toBeTruthy();
  const scope: NativeTurnScope = { ...owner, approvalId: approvalId!, noteId: 44, noteDigest: "a".repeat(64) };
  read.mockClear();
  return { service, scope, grants, turn, read, authorize, controller, binding, selection };
}

const signal = new AbortController().signal;

describe("native owner v2 attachment and one approved public note", () => {
  it("locates only the confirming owner and opening without reading the turn", async () => {
    const { service, scope, read, grants, controller, authorize } = await fixture();
    const { approvalId, gitlabUserId, taskId, sessionId } = scope;
    authorize.mockClear();
    expect(service.source(approvalId, gitlabUserId + 1)).toBeUndefined();
    expect(service.source(randomUUID(), gitlabUserId)).toBeUndefined();
    expect(service.source(approvalId, gitlabUserId)).toEqual({ taskId, sessionId });
    expect(read).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(grants.bind).not.toHaveBeenCalled();
    controller.abort();
    expect(service.source(approvalId, gitlabUserId)).toBeUndefined();
  });

  it("requires explicit binding and reads the original redacted digest only once across competing workers", async () => {
    const { service, scope, read, turn, grants } = await fixture();
    expect(await service.verify(scope, signal)).toBe(false);
    expect(await service.read(scope, signal)).toBeUndefined();
    expect(grants.bind).not.toHaveBeenCalled();
    expect(await service.bind(scope, signal)).toBe(true);
    expect(await service.bind(scope, signal)).toBe(true);
    expect(await service.verify(scope, signal)).toBe(true);
    expect(read).not.toHaveBeenCalled();
    const values = await Promise.all([service.read(scope, signal), service.read(scope, signal)]);
    expect(values.filter(Boolean)).toEqual([{ text: "synthetic ***", answer: "safe answer" }]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][1]).toBe(turn.turnId);
    expect(await service.verify(scope, signal)).toBe(true);
    await service.finish({ ...scope, noteId: 45 });
    expect(grants.clear).not.toHaveBeenCalled();
    await service.finish(scope);
    expect(grants.clear).toHaveBeenCalledWith(scope.sessionId, scope.approvalId);
    expect(await service.bind(scope, signal)).toBe(false);
  });

  it("refuses a different replica, a guessed turn, a modified binding and an edited or competing note", async () => {
    const { service, scope, turn, grants, read } = await fixture();
    expect(await new NativeTurnAttachments(grants).bind(scope, signal)).toBe(false);
    for (const key of Object.keys(scope) as Array<keyof NativeTurnScope>) {
      if (key === "noteDigest" || key === "noteId") continue;
      const old = scope[key];
      expect(await service.bind({ ...scope, [key]: typeof old === "number" ? old + 1 : randomUUID() }, signal)).toBe(false);
    }
    expect(await service.bind({ ...scope, approvalId: turn.turnId }, signal)).toBe(false);
    const forged = { ...scope, body: "no", turnId: turn.turnId };
    expect(await service.bind(forged, signal)).toBe(false);
    expect(grants.bind).not.toHaveBeenCalled();
    expect(await service.bind(scope, signal)).toBe(true);
    for (const changed of [{ ...scope, noteId: 77 }, { ...scope, noteDigest: "e".repeat(64) }]) {
      expect(await service.bind(changed, signal)).toBe(false);
      expect(await service.read(changed, signal)).toBeUndefined();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["root", "turn", "answer", "input", "actor", "revision", "credential", "revoked", "abort", "disconnect"])(
    "drops an interrupted or changed %s projection without retry", async reason => {
      const { service, scope, read, turn, binding, controller, authorize } = await fixture();
      expect(await service.bind(scope, signal)).toBe(true);
      const operation = new AbortController();
      read.mockImplementationOnce(async () => {
        if (reason === "root") turn.threadId = randomUUID();
        if (reason === "turn") turn.turnId = randomUUID();
        if (reason === "answer") turn.preview.answer += "!";
        if (reason === "input") turn.preview.text += "!";
        if (reason === "actor") binding.actorUid = randomUUID();
        if (reason === "revision") binding.inputRevision++;
        if (reason === "credential") binding.credentialId = "rotated";
        if (reason === "revoked") authorize.mockResolvedValue(undefined);
        if (reason === "abort") operation.abort();
        if (reason === "disconnect") controller.abort();
        return turn;
      });
      expect(await service.read(scope, operation.signal)).toBeUndefined();
      expect(await service.read(scope, signal)).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(1);
      if (reason === "abort" || reason === "disconnect") expect(read.mock.calls[0][0].aborted).toBe(true);
    });

  it("withdraws the exact published grant when the owning connection closes", async () => {
    const { service, scope, controller, grants } = await fixture();
    expect(await service.bind(scope, signal)).toBe(true);
    controller.abort();
    expect(grants.clear).toHaveBeenCalledWith(scope.sessionId, scope.approvalId);
    expect(await service.verify(scope, signal)).toBe(false);
    expect(await service.read(scope, signal)).toBeUndefined();
  });
});
