import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import { NativeTurnAttachments } from "../../apps/server/src/runtime/substrate/session-turn-attachment.ts";
import { ForegroundSessionTurns, TurnReadWindow } from "../../apps/server/src/runtime/substrate/session-turn-foreground.ts";
import type { SessionTurnApproval } from "../../apps/server/src/runtime/substrate/session-turn-selection.ts";

class Process extends EventEmitter {
  write() {}
  async terminate() { this.emit("close"); }
}

export async function foregroundFixture() {
  const store = new InMemoryStore();
  const project = { id: 42, pathWithNamespace: "sample/project" };
  const mergeRequest = { iid: 8, sourceBranch: "topic", targetBranch: "main" };
  const headSha = "a".repeat(40);
  const triggerActor = { gitlabUserId: 9, username: "sample", email: "sample@example.com" };
  const credentialId = "personal";
  const payload = { runnerSubstrateReview: true,
    providerResolved: { credentialId, actual: "custom", gateway: "codex-native-oauth" } };
  const source = await store.createTask({ project, mergeRequest, headSha, generation: 1, triggerActor, agent: "codex",
    trigger: "SLASH_REVIEW", payload });
  const task = await store.updateTask(source.id, { status: "COMPLETED", startedAt: new Date().toISOString(),
    reportStatus: "REPORTED", reportableGeneration: 1,
    reportableHeadSha: headSha });
  const expires = Date.now() + 60_000;
  const opening = await store.createSession(task.id, "codex", undefined, new Date(expires).toISOString(), {
    owner: { gitlabUserId: 9, gitlabUsername: "sample" }, substrateSource: { headSha, generation: 1 },
  });
  const owner = { taskId: task.id, sessionId: opening.id, gitlabUserId: 9, openedAt: opening.createdAt,
    actorUid: randomUUID(), runOwner: randomUUID() };
  const bootId = randomUUID();
  const live = { owner: true, claim: true, revision: 0 };
  let saved: SessionTurnApproval | undefined;
  const attachments = new NativeTurnAttachments({
    reserve: async pin => { saved = pin; return true; },
    bind: async (_, id) => saved && saved.approvalId === id ?
      { threadId: saved.threadId, turnId: saved.turnId, digest: saved.digest } : undefined,
    clear: async () => true, abandon: async () => true,
  });
  const foreground = new ForegroundSessionTurns({ attachments, current: async b => live.claim &&
    b.runOwner === owner.runOwner && b.bootId === bootId && b.inputRevision === live.revision &&
    b.actorUid === owner.actorUid && b.authorizedUntil === expires }, store, { inputRevision: async () => live.revision });
  const controller = new AbortController();
  const window = new TurnReadWindow();
  const input = { process: new Process(), task, opening, gitlabUserId: 9, lifetime: controller.signal,
    authorizeOwner: async () => live.owner ? expires : undefined, redact: (text: string) => text.replace("secret", "***") };
  return { live, store, owner, bootId, attachments, window, input, controller, foreground,
    register(channel: Parameters<typeof foreground.register>[1]["channel"]) {
      foreground.register(input.process, { owner, bootId, credentialId, tokenExpiresAt: expires, channel, window });
    },
    attach: () => foreground.attach(input),
    scope: (approvalId: string) => ({ taskId: task.id, sessionId: opening.id, gitlabUserId: 9, credentialId, projectId: 42,
      mergeRequestIid: 8, generation: 1, headSha, approvalId, noteId: 292, noteDigest: "a".repeat(64) }),
  };
}
