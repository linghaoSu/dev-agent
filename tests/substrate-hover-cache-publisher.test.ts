import { describe, expect, it, vi } from "vitest";
import { SubstrateControlError } from "../packages/runner/src/substrate/control.ts";
import type { ActorRun } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateHoverCachePublisher } from "../apps/server/src/runtime/substrate/hover-cache-publisher.ts";

const identity = { atespace: "sample", name: "prewarm", uid: "11111111-1111-1111-1111-111111111111" };
const templateUid = "22222222-2222-2222-2222-222222222222";
const tagUid = "33333333-3333-3333-3333-333333333333";
const ref = { atespace: "sample", name: "private-tag" };
const scope = {
  projectId: 1, projectPath: "sample/project", baseSha: "a".repeat(40), startSha: "b".repeat(40), headSha: "c".repeat(40),
  dependencyDigest: "d".repeat(64), imageDigest: "e".repeat(64), preparerDigest: "f".repeat(64),
  networkDigest: "0".repeat(64), language: "go" as const,
};
const producer: ActorRun = {
  runId: "run", taskId: "task", actor: identity, actorTemplate: { atespace: identity.atespace, name: "template" },
  planHash: "test", targetSha: scope.headSha, templateVersion: "v1", revision: 3, progress: { state: "running", actorUid: identity.uid },
};

function fixture() {
  const expiresAt = new Date("2050-01-01T00:00:00Z");
  const snapshot = { uuid: "snapshot", generation: 1, owner: 1, fidelity: 1, actorTemplateUid: templateUid,
    durableSnapshot: { state: 2 } };
  const tag = { metadata: { ...ref, uid: tagUid, version: "1" }, sourceActor: identity, scope: 1,
    status: { actorTemplateUid: templateUid, sourceActorUid: identity.uid, snapshot: { ...snapshot, actorTemplateUid: "", owner: 2 } } };
  const source = { ...ref, uid: tagUid, cacheKey: "key" };
  const cache = {
    reserve: vi.fn().mockResolvedValue({ atespace: ref.atespace, tagName: ref.name, state: "preparing" }),
    recordReadyForClaim: vi.fn().mockResolvedValue(true),
    get: vi.fn().mockResolvedValue(source),
  };
  const control = {
    checkpointActor: vi.fn().mockResolvedValue({ status: { snapshots: [snapshot], lastAssignedGeneration: 1 } }),
    getTag: vi.fn().mockResolvedValue(undefined),
    createPrivateVolumeTag: vi.fn().mockResolvedValue(tag),
  };
  const input = { scope, producer, templateUid, expiresAt, runOwner: "worker", verifyPreparedClaim: vi.fn().mockResolvedValue(true) };
  return { cache, control, input, tag, source, publisher: new SubstrateHoverCachePublisher(cache, control) };
}

describe("private dependency cache publication", () => {
  it("recovers a durable private Tag after the original CreateTag reply is lost", async () => {
    const { cache, control, input, tag, source, publisher } = fixture();
    control.createPrivateVolumeTag.mockRejectedValue(new SubstrateControlError("CreateTag", 14));
    control.getTag.mockResolvedValueOnce(undefined).mockResolvedValueOnce(tag);
    await expect(publisher.publish(input)).resolves.toEqual(source);
    expect(control.checkpointActor).toHaveBeenCalledWith(identity, undefined);
    expect(control.createPrivateVolumeTag).toHaveBeenCalledWith(ref, identity, templateUid, undefined);
    expect(cache.recordReadyForClaim).toHaveBeenCalledWith({ scope, taskId: producer.taskId, runId: producer.runId, runOwner: "worker" }, identity.uid, tag);
  });

  it("waits for the durable copy and rejects a replaced producer UID", async () => {
    const { cache, control, input, tag, publisher } = fixture();
    control.getTag.mockResolvedValueOnce({ ...tag, status: { ...tag.status,
      snapshot: { ...tag.status.snapshot, durableSnapshot: { state: 1 } } } });
    control.getTag.mockResolvedValueOnce({ ...tag, status: { ...tag.status, sourceActorUid: tagUid } });
    await expect(publisher.publish(input)).resolves.toBeUndefined();
    await expect(publisher.publish(input)).rejects.toThrow("Tag provenance changed");
    expect(control.createPrivateVolumeTag).not.toHaveBeenCalled();
    expect(cache.recordReadyForClaim).not.toHaveBeenCalled();
  });

  it("rejects publication if the persisted claim moves after the Tag RPC", async () => {
    const { cache, input, publisher } = fixture();
    cache.recordReadyForClaim.mockResolvedValue(false);
    await expect(publisher.publish(input)).rejects.toThrow("publication changed");
    expect(cache.get).not.toHaveBeenCalled();
  });
});
