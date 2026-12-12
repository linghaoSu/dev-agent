import { type SubstrateControlClient, SubstrateControlError, type SubstrateTag } from "@ci-agent/runner/src/substrate/control.ts";
import type { ActorRun } from "./actor-run-store.ts";
import { hoverPreparedCacheKey, type HoverCacheScope, type SubstrateHoverPreparedCache } from "./hover-prepared-cache.ts";

type Control = Pick<SubstrateControlClient, "checkpointActor" | "createPrivateVolumeTag" | "getTag">;
type Cache = Pick<SubstrateHoverPreparedCache, "reserve" | "recordReadyForClaim" | "get">;
type Publication = {
  scope: HoverCacheScope;
  producer: ActorRun;
  templateUid: string;
  expiresAt: Date;
  runOwner: string;
  verifyPreparedClaim: () => Promise<boolean>;
};

export class SubstrateHoverCachePublisher {
  constructor(private readonly cache: Cache, private readonly control: Control) {}

  async publish(input: Publication, signal?: AbortSignal) {
    const { producer, scope, templateUid, expiresAt } = input;
    if (producer.progress.state !== "running" || !producer.progress.actorUid || producer.sourceCache
      || producer.targetSha !== scope.headSha) throw new Error("Cache producer does not match the prepared source");
    const key = hoverPreparedCacheKey(scope);
    const identity = { ...producer.actor, uid: producer.progress.actorUid };
    await this.assertClaim(input, signal);
    const intent = await this.cache.reserve({ key, sourceRunId: producer.runId, atespace: identity.atespace,
      sourceActorName: identity.name, sourceActorUid: identity.uid, templateUid, expiresAt });
    if (!intent || intent.state === "ready") return this.cache.get(key, templateUid);

    await this.assertClaim(input, signal);
    const stopped = await this.control.checkpointActor(identity, signal);
    const checkpoint = stopped.status.snapshots?.find(snapshot => snapshot.generation === stopped.status.lastAssignedGeneration);
    if (checkpoint?.fidelity !== 1 || checkpoint.actorTemplateUid !== templateUid) {
      throw new Error("Cache producer did not create the expected volume checkpoint");
    }

    const ref = { atespace: intent.atespace, name: intent.tagName };
    await this.assertClaim(input, signal);
    const existing = await this.control.getTag(ref, signal);
    const tag = existing ?? await this.createTag(ref, identity, input, signal);
    if (!tag) return undefined;
    const snapshot = tag.status?.snapshot;
    if (tag.metadata.atespace !== ref.atespace || tag.metadata.name !== ref.name || tag.metadata.deleteTime || tag.scope !== 1
      || tag.sourceActor.atespace !== identity.atespace || tag.sourceActor.name !== identity.name
      || tag.status?.actorTemplateUid !== templateUid || (tag.status.sourceActorUid && tag.status.sourceActorUid !== identity.uid)
      || snapshot?.owner !== 2 || snapshot.fidelity !== 1
      || (snapshot.actorTemplateUid && snapshot.actorTemplateUid !== templateUid)) {
      throw new Error("Private dependency cache Tag provenance changed");
    }
    if (snapshot.durableSnapshot?.state !== 2) return undefined;
    await this.assertClaim(input, signal);
    if (!await this.cache.recordReadyForClaim({
      scope, taskId: producer.taskId, runId: producer.runId, runOwner: input.runOwner,
    }, identity.uid, tag)) throw new Error("Private dependency cache publication changed");
    return this.cache.get(key, templateUid);
  }

  private async createTag(ref: { atespace: string; name: string }, identity: { atespace: string; name: string; uid: string },
    input: Publication, signal?: AbortSignal): Promise<SubstrateTag | undefined> {
    await this.assertClaim(input, signal);
    try {
      return await this.control.createPrivateVolumeTag(ref, identity, input.templateUid, signal);
    } catch (error) {
      // The request can reserve the immutable name even when its reply is lost.
      if (!(error instanceof SubstrateControlError) || ![4, 6, 14].includes(error.code)) throw error;
      return this.control.getTag(ref, signal);
    }
  }

  private async assertClaim(input: Publication, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!await input.verifyPreparedClaim()) throw new Error("Native dependency cache publication claim changed");
  }
}
