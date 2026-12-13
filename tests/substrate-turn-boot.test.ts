import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { sessionActorTemplate } from "../apps/server/src/runtime/substrate/session-template.ts";
import { supportsTurnBoot } from "../apps/server/src/runtime/substrate/session-turn-boot.ts";
import type { ActorRun } from "../apps/server/src/runtime/substrate/actor-run-store.ts";

function fixture() {
  const plan = { atespace: "trial", sessionOrigin: "https://sessions.example", workerSelector: { sandbox: "gvisor" },
    resources: { cpuMillicores: 1000, memoryBytes: 1024 ** 3 },
    images: { session: "registry/session@sha256:" + "a".repeat(64), checkout: "registry/checkout@sha256:" + "b".repeat(64) } };
  const { template, version } = sessionActorTemplate(plan);
  const boot = { actorUid: randomUUID(), sessionId: randomUUID(), bootId: randomUUID(), headSha: "1".repeat(40),
    gitlabUserId: 7, taskId: randomUUID() };
  const run: ActorRun = { runId: boot.sessionId, sessionId: boot.sessionId, taskId: boot.taskId, targetSha: boot.headSha,
    actorTemplate: template.metadata, actor: { atespace: "trial", name: "session" }, templateVersion: version, revision: 1,
    planHash: "hash", progress: { actorUid: boot.actorUid, state: "starting" } };
  const actor = { metadata: { ...run.actor, uid: boot.actorUid, version: "1" }, actorTemplate: { ...template.metadata },
    status: { state: 1, assignedNode: "node" } };
  const current = { ...template, metadata: { ...template.metadata, uid: randomUUID(), version: "2" } };
  const control = { getActor: vi.fn(async () => actor), getActorTemplate: vi.fn(async () => current) };
  const check = (signal = new AbortController().signal) => supportsTurnBoot(control, plan, run, boot, signal);
  return { control, actor, current, plan, run, check };
}

it("checks the original Session image, template and Actor UID without replacing a template", async () => {
  const { check, actor, current, plan } = fixture();
  expect(await check()).toBe(true);
  const uid = actor.metadata.uid;
  actor.metadata.uid = randomUUID();
  expect(await check()).toBe(false);
  actor.metadata.uid = uid;
  current.containers[0]!.image = plan.images.checkout;
  expect(await check()).toBe(false);
});

it("does not enable an older or unavailable opening on rotation or authority loss", async () => {
  const { run, plan, check, control } = fixture();
  const image = plan.images.session;
  plan.images.session = "registry/session@sha256:" + "f".repeat(64);
  expect(await check()).toBe(false);
  plan.images.session = image;
  expect(await check(AbortSignal.abort())).toBe(false);
  expect(control.getActor).not.toHaveBeenCalled();
  control.getActorTemplate.mockRejectedValueOnce(new Error("offline"));
  expect(await check()).toBe(false);
  run.progress.state = "released";
  expect(await check()).toBe(false);
  expect(control.getActor).toHaveBeenCalledTimes(1);
});
