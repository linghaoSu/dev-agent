import * as grpc from "@grpc/grpc-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  SubstrateControlClient,
  type SubstrateActor,
  type SubstrateTag,
  loadSubstrateControlServiceDefinition,
} from "../packages/runner/src/substrate/control.ts";

const ref = { atespace: "ci", name: "actor" };
const actorTemplate = { atespace: "ci", name: "template-v1" };
const metadata = {
  ...ref,
  uid: "4d70ab11-c54e-4f20-ac06-72ef4e7f9fb8",
  version: "9007199254740993",
};
const templateUid = "e60a4128-4144-4e1a-9b21-7f0da5443f93";
const tagRef = { atespace: "ci", name: "dependency-cache" };
const tagMetadata = { ...tagRef, uid: "4610b31a-c42b-4b26-8c68-5d5c5bbfbc24", version: "37" };
const tag: SubstrateTag = { metadata: tagMetadata, scope: 1, sourceActor: ref,
  status: { actorTemplateUid: templateUid, snapshot: { uuid: tagMetadata.uid, generation: 1, owner: 2, fidelity: 1,
    durableSnapshot: { state: 2 } } } };
const actor = { metadata, actorTemplate };
const pathPrefix = "/substrate.ateapi.v1.Control/";
const policyRef = { atespace: "ci", name: "default" };
const rules = [{ https: { hostnames: ["results.example.test"], ports: { numbers: [443] }, effects: {
  replaceHeaders: [{ header: "authorization", prefix: "Bearer ", actorJwt: { audiences: ["ci-results"], expirationSeconds: "300" } }],
} } }];
const policy = { metadata: { ...policyRef, uid: "c7a7d2ad-1a54-4316-915e-0fac4d0feaaf", version: "1" }, rules };

describe("Substrate v1.1.0 Control API over gRPC", () => {
  let server: grpc.Server;
  let client: SubstrateControlClient;
  let address: string;
  let suspendBudgetMs: number;
  let currentActor: (typeof actor & { status?: SubstrateActor["status"] }) | undefined;
  let currentPolicy: typeof policy | undefined;
  let currentTag: SubstrateTag | undefined;
  let policyBlocked: boolean;
  let unconfirmedPolicy: boolean;
  let reassignDuringRotation: boolean;
  const calls = vi.fn();
  const deleted = vi.fn();
  const service = loadSubstrateControlServiceDefinition();

  beforeEach(async () => {
    currentActor = undefined;
    currentPolicy = undefined;
    currentTag = undefined;
    policyBlocked = false;
    unconfirmedPolicy = false;
    reassignDuringRotation = false;
    calls.mockReset();
    deleted.mockReset();
    server = new grpc.Server();
    server.addService(service, {
      CreateActor: (call: grpc.ServerUnaryCall<{ actor: typeof actor }, typeof actor>, done: grpc.sendUnaryData<typeof actor>) => {
        calls("create", call.request);
        currentActor = actor;
        done(null, currentActor);
      },
      GetActor: (call: grpc.ServerUnaryCall<{ actor: typeof ref }, typeof actor>, done: grpc.sendUnaryData<typeof actor>) => {
        calls("get", call.request);
        if (!currentActor) return done({ code: grpc.status.NOT_FOUND });
        done(null, currentActor);
      },
      CreateActorEgressPolicy: (
        call: grpc.ServerUnaryCall<{ actor: typeof ref; egressPolicy: typeof policy }, typeof policy>,
        done: grpc.sendUnaryData<typeof policy>,
      ) => {
        calls("create-policy", call.request);
        if (policyBlocked) return done({ code: grpc.status.PERMISSION_DENIED });
        if (unconfirmedPolicy) return done(null, { metadata: { ...policyRef, uid: "", version: "0" }, rules });
        currentPolicy = policy;
        done(null, currentPolicy);
      },
      UpdateActorEgressPolicy: (
        call: grpc.ServerUnaryCall<{ actor: typeof ref; egressPolicy: typeof policy }, typeof policy>,
        done: grpc.sendUnaryData<typeof policy>,
      ) => {
        calls("replace-policy", call.request);
        const replacement = call.request.egressPolicy;
        if (replacement.metadata.uid !== currentPolicy?.metadata.uid ||
            replacement.metadata.version !== currentPolicy?.metadata.version) return done({ code: grpc.status.ABORTED });
        currentPolicy = { ...replacement, metadata: { ...replacement.metadata,
          version: String(BigInt(replacement.metadata.version) + 1n) } };
        if (reassignDuringRotation) currentActor = { ...actor,
          status: { state: 1, assignedNode: "node-reassignment" } };
        done(null, currentPolicy);
      },
      GetActorEgressPolicy: (call: grpc.ServerUnaryCall<unknown, typeof policy>, done: grpc.sendUnaryData<typeof policy>) => {
        calls("get-policy", call.request);
        if (!currentPolicy) return done({ code: grpc.status.NOT_FOUND });
        done(null, currentPolicy);
      },
      ResumeActor: (call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) => {
        calls("resume", call.request);
        if (!currentPolicy) return done({ code: grpc.status.FAILED_PRECONDITION });
        done(null, { actor: currentActor, resumed: true });
      },
      RevertActor: (call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) => {
        calls("revert", call.request);
        currentActor = { ...actor, metadata: { ...metadata, version: String(BigInt(metadata.version) + 1n) },
          status: { state: 4, assignedNode: reassignDuringRotation ? "stale" : "" } };
        done(null, { actor: currentActor });
      },
      SuspendActor: (call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) => {
        suspendBudgetMs = Number(call.getDeadline()) - Date.now();
        calls("suspend", call.request);
        currentActor = { ...actor, status: { state: 4, assignedNode: "", lastAssignedGeneration: 3, snapshots: [
          { uuid: "durable", generation: 3, owner: 1, fidelity: 1, durableSnapshot: { state: 2 } },
        ] } };
        done(null, { actor: currentActor });
      },
      CreateTag: (call: grpc.ServerUnaryCall<unknown, SubstrateTag>, done: grpc.sendUnaryData<SubstrateTag>) => {
        calls("create-tag", call.request);
        currentTag ??= tag;
        done(null, currentTag);
      },
      GetTag: (call: grpc.ServerUnaryCall<unknown, SubstrateTag>, done: grpc.sendUnaryData<SubstrateTag>) => {
        calls("get-tag", call.request);
        if (!currentTag) return done({ code: grpc.status.NOT_FOUND });
        done(null, currentTag);
      },
      DeleteTag: (call: grpc.ServerUnaryCall<{ options: { uid: string; version: string } }, SubstrateTag>, done: grpc.sendUnaryData<SubstrateTag>) => {
        calls("delete-tag", call.request);
        if (call.request.options.uid !== tagMetadata.uid || call.request.options.version !== tagMetadata.version) {
          return done({ code: grpc.status.ABORTED });
        }
        currentTag = undefined;
        done(null, tag);
      },
      DeleteActor: (
        call: grpc.ServerUnaryCall<{ actor: typeof ref; options: { uid?: string; version?: string } }, typeof actor>,
        done: grpc.sendUnaryData<typeof actor>,
      ) => {
        deleted(call.request);
        if (call.request.options?.uid !== metadata.uid || call.request.options?.version !== metadata.version) {
          return done({ code: grpc.status.ABORTED, details: "private upstream detail" });
        }
        currentActor = undefined;
        done(null, actor);
      },
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, port) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
    address = `127.0.0.1:${port}`;
    client = new SubstrateControlClient({ address, insecure: true, rpcTimeoutMs: 1_000 });
  });

  afterEach(() => {
    client?.close();
    server?.forceShutdown();
  });

  it("uses the released request paths and DeleteOptions wire fields", () => {
    // DeleteActorRequest: actor=1; options=2 with version=1 and uid=2.
    const methods = Object.values(service);
    for (const rpc of ["GetActor", "CreateActor", "CreateActorEgressPolicy", "GetActorEgressPolicy", "UpdateActorEgressPolicy", "ResumeActor", "SuspendActor", "DeleteActor", "CreateTag", "GetTag", "DeleteTag"]) {
      expect(methods.some(method => method.path === `${pathPrefix}${rpc}`)).toBe(true);
    }
    const method = methods.find(method => method.path === `${pathPrefix}DeleteActor`)!;
    const request = { actor: { atespace: "a", name: "b" }, options: { version: "1", uid: "u" } };
    expect(method.requestSerialize(request).toString("hex")).toBe("0a060a016112016212050801120175");
  });

  it("round-trips the actor and binds its singleton policy before resume", async () => {
    expect(await client.getActor(ref)).toBeUndefined();
    expect(await client.createActor({ metadata: ref, actorTemplate })).toMatchObject(actor);
    expect(await client.getActorEgressPolicy(ref)).toBeUndefined();
    expect(await client.startActor(metadata, rules)).toMatchObject({ actor, resumed: true });
    expect(await client.getActorEgressPolicy(ref)).toMatchObject({ metadata: policy.metadata });
    expect(await client.getActor(ref)).toMatchObject(actor);

    expect(calls.mock.calls[1]).toMatchObject(["create", { actor: { metadata: ref, actorTemplate } }]);
    expect(calls.mock.calls[4]).toMatchObject(["create-policy", {
      actor: ref,
      egressPolicy: { metadata: policyRef, rules },
    }]);
    expect(calls).toHaveBeenNthCalledWith(6, "resume", { actor: ref });
    expect(calls).toHaveBeenNthCalledWith(7, "get-policy", { actor: ref, name: "default" });
  });

  it("replaces the default policy using the wire UID/version on the same suspended Actor", async () => {
    currentActor = { ...actor, status: { state: 4, assignedNode: "" } };
    currentPolicy = policy;
    const rotated = [{ https: { ...rules[0]!.https, effects: { replaceHeaders: [{ header: "authorization",
      prefix: "Bearer ", actorJwt: { audiences: ["ci-results-next"], expirationSeconds: "300" } }] } } }];

    await expect(client.replaceSuspendedActorEgressPolicy(metadata, policy.metadata, rotated))
      .resolves.toMatchObject({ metadata: { ...policy.metadata, version: "2" }, rules: rotated });
    expect(calls.mock.calls.map(([operation]) => operation)).toEqual(["get", "replace-policy", "get"]);
    expect(calls.mock.calls[1]).toMatchObject(["replace-policy", {
      actor: ref, egressPolicy: { metadata: policy.metadata, rules: rotated },
    }]);
    await expect(client.replaceSuspendedActorEgressPolicy(metadata, policy.metadata, rotated))
      .rejects.toMatchObject({ code: grpc.status.ABORTED });
    expect(currentPolicy?.metadata.version).toBe("2");
  });

  it("denies a stale Actor revision or an assignment before and after rotation", async () => {
    currentActor = { ...actor, status: { state: 4, assignedNode: "" } };
    currentPolicy = policy;
    await expect(client.replaceSuspendedActorEgressPolicy({ ...metadata, version: "1" }, policy.metadata, []))
      .rejects.toThrow("same suspended Actor");
    currentActor = { ...actor, status: { state: 2, assignedNode: "node-live" } };
    await expect(client.replaceSuspendedActorEgressPolicy(metadata, policy.metadata, []))
      .rejects.toThrow("same suspended Actor");
    expect(calls.mock.calls.map(([operation]) => operation)).toEqual(["get", "get"]);

    currentActor = { ...actor, status: { state: 4, assignedNode: "" } };
    reassignDuringRotation = true;
    await expect(client.replaceSuspendedActorEgressPolicy(metadata, policy.metadata, []))
      .rejects.toThrow("same suspended Actor");
    expect(calls.mock.calls.map(([operation]) => operation)).toEqual(["get", "get", "get", "replace-policy", "get"]);
  });

  it("never resumes the actor when policy creation fails", async () => {
    await client.createActor({ metadata: ref, actorTemplate });
    policyBlocked = true;

    await expect(client.startActor(metadata, [])).rejects.toMatchObject({ code: grpc.status.PERMISSION_DENIED });
    expect(calls.mock.calls.map(([operation]) => operation)).toEqual(["create", "get", "create-policy"]);
  });

  it("never resumes the actor when policy creation lacks a persistent identity", async () => {
    await client.createActor({ metadata: ref, actorTemplate });
    unconfirmedPolicy = true;

    await expect(client.startActor(metadata, rules)).rejects.toThrow("egress policy creation was not confirmed");
    expect(calls.mock.calls.map(([operation]) => operation)).toEqual(["create", "get", "create-policy"]);
  });

  it("does not attach a policy or resume a different actor under the same name", async () => {
    await client.createActor({ metadata: ref, actorTemplate });

    await expect(client.startActor({ ...metadata, uid: "fa6ed313-f5df-443e-9ce1-31b20d408bb3" }, []))
      .rejects.toThrow("identity changed before start");
    expect(calls.mock.calls.map(([operation]) => operation)).toEqual(["create", "get"]);
  });

  it("returns a stateless review to birth once, without checkpointing old workspace data", async () => {
    currentActor = { ...actor, status: { state: 2, assignedNode: "node" } };
    await expect(client.revertStatelessReview(metadata, actorTemplate)).resolves.toMatchObject({
      metadata: { uid: metadata.uid }, status: { state: 4, assignedNode: "" },
    });
    expect(calls).toHaveBeenNthCalledWith(2, "revert", { actor: ref });
    await expect(client.revertStatelessReview(metadata, actorTemplate)).rejects.toThrow("original running Actor");
    currentActor = { ...actor, metadata: { ...metadata, version: "999" }, status: { state: 2, assignedNode: "node" } };
    await expect(client.revertStatelessReview(metadata, actorTemplate)).rejects.toThrow("original running Actor");
    currentActor = { ...actor, status: { state: 2, assignedNode: "node", lastAssignedGeneration: 1 } };
    await expect(client.revertStatelessReview(metadata, actorTemplate)).rejects.toThrow("original running Actor");
    expect(calls.mock.calls.filter(([operation]) => operation === "revert")).toHaveLength(1);
  });

  it("does not confirm an incomplete release", async () => {
    currentActor = { ...actor, status: { state: 2, assignedNode: "node" } };
    reassignDuringRotation = true;
    await expect(client.revertStatelessReview(metadata, actorTemplate)).rejects.toThrow("not confirmed");
  });

  it("requests synchronous suspension and requires a durable snapshot owned by the same Actor", async () => {
    currentActor = { ...actor, status: { state: 2, assignedNode: "worker" } };
    await expect(client.checkpointActor(metadata)).resolves.toMatchObject({ metadata, status: { state: 4 } });
    expect(calls).toHaveBeenNthCalledWith(2, "suspend", { actor: ref, options: { mode: 1 } });
    await expect(client.checkpointActor(metadata)).resolves.toMatchObject({ status: { lastAssignedGeneration: 3 } });
    expect(calls.mock.calls.filter(([operation]) => operation === "suspend")).toHaveLength(1);

    currentActor = { ...actor, status: { state: 4, assignedNode: "worker", lastAssignedGeneration: 4, snapshots: [
      { uuid: "pending", generation: 4, owner: 1, fidelity: 1, durableSnapshot: { state: 1 } },
    ] } };
    await expect(client.checkpointActor(metadata)).rejects.toThrow("durable checkpoint was not confirmed");
    await expect(client.checkpointActor({ ...metadata, uid: "fa6ed313-f5df-443e-9ce1-31b20d408bb3" }))
      .rejects.toThrow("identity changed before suspend");
    expect(calls.mock.calls.filter(([operation]) => operation === "suspend")).toHaveLength(1);
  });

  it("allows durable snapshot uploads five minutes by default and respects explicit RPC limits", async () => {
    client.close();
    client = new SubstrateControlClient({ address, insecure: true });
    currentActor = { ...actor, status: { state: 2, assignedNode: "worker" } };
    await client.checkpointActor(metadata);
    expect(suspendBudgetMs).toBeGreaterThan(240_000);
    expect(suspendBudgetMs).toBeLessThanOrEqual(300_000);
    client.close();
    client = new SubstrateControlClient({ address, insecure: true, rpcTimeoutMs: 1_000 });
    currentActor = { ...actor, status: { state: 2, assignedNode: "worker" } };
    await client.checkpointActor(metadata);
    expect(suspendBudgetMs).toBeGreaterThan(0);
    expect(suspendBudgetMs).toBeLessThanOrEqual(1_000);
  });

  it("creates an atespace-only Tag from the original committed volume checkpoint and deletes it by UID/version", async () => {
    const checkpoint = { uuid: "prepared", generation: 4, owner: 1, fidelity: 1, actorTemplateUid: templateUid,
      durableSnapshot: { state: 2 } };
    currentActor = { ...actor, status: { state: 4, assignedNode: "", lastAssignedGeneration: 4, snapshots: [checkpoint] } };
    await expect(client.getTag(tagRef)).resolves.toBeUndefined();
    await expect(client.createPrivateVolumeTag(tagRef, metadata, templateUid)).resolves.toMatchObject(tag);
    expect(calls).toHaveBeenCalledWith("create-tag", { tag: expect.objectContaining({
      metadata: expect.objectContaining(tagRef), sourceActor: ref, scope: 1,
    }) });
    await expect(client.getTag(tagRef)).resolves.toMatchObject(tag);
    await expect(client.deleteTag({ ...tagMetadata, version: "36" })).rejects.toMatchObject({ code: grpc.status.ABORTED });
    await expect(client.getTag(tagRef)).resolves.toMatchObject(tag);
    await expect(client.deleteTag(tagMetadata)).resolves.toMatchObject(tag);
    expect(calls).toHaveBeenCalledWith("delete-tag", { tag: tagRef, options: { uid: tagMetadata.uid, version: tagMetadata.version } });
    await expect(client.getTag(tagRef)).resolves.toBeUndefined();
  });

  it("checks the producer and the copied private Tag separately for ROOTFS fidelity", async () => {
    const checkpoint = { uuid: "seed", generation: 4, owner: 1, fidelity: 1, actorTemplateUid: templateUid,
      durableSnapshot: { state: 2 } };
    currentActor = { ...actor, status: { state: 4, assignedNode: "", lastAssignedGeneration: 4, snapshots: [checkpoint] } };
    await expect(client.createPrivateRootfsTag(tagRef, metadata, templateUid)).rejects.toThrow("durable ROOTFS checkpoint");
    expect(calls).not.toHaveBeenCalledWith("create-tag", expect.anything());
    checkpoint.fidelity = 2;
    await expect(client.createPrivateVolumeTag(tagRef, metadata, templateUid)).rejects.toThrow("durable volume checkpoint");
    await expect(client.createPrivateRootfsTag(tagRef, metadata, templateUid)).rejects.toThrow("copy was not confirmed");
    currentTag = { ...tag, status: { actorTemplateUid: templateUid, snapshot: { ...tag.status!.snapshot!, fidelity: 2 } } };
    await expect(client.createPrivateRootfsTag(tagRef, metadata, templateUid)).resolves.toMatchObject(currentTag);
  });

  it("refuses to publish snapshots containing memory or a replacement Actor", async () => {
    const checkpoint = { uuid: "mixed", generation: 4, owner: 1, fidelity: 3, actorTemplateUid: templateUid,
      durableSnapshot: { state: 2 } };
    currentActor = { ...actor, status: { state: 4, assignedNode: "", lastAssignedGeneration: 4, snapshots: [checkpoint] } };
    await expect(client.createPrivateVolumeTag(tagRef, metadata, templateUid)).rejects.toThrow("original durable volume checkpoint");
    currentActor = { ...currentActor, metadata: { ...metadata, uid: "fa6ed313-f5df-443e-9ce1-31b20d408bb3" },
      status: { ...currentActor.status!, snapshots: [{ ...checkpoint, fidelity: 1 }] } };
    await expect(client.createPrivateVolumeTag(tagRef, metadata, templateUid)).rejects.toThrow("original durable volume checkpoint");
    expect(calls.mock.calls.some(([method]) => method === "create-tag")).toBe(false);
  });

  it("keeps both delete guards and propagates rejected preconditions without retrying", async () => {
    await client.createActor({ metadata: ref, actorTemplate });
    const oldUid = "4985aa00-5352-42c4-9346-caa7dcb11930";
    let rejection: unknown;
    try {
      await client.deleteActor({ ...metadata, uid: oldUid });
    } catch (error) {
      rejection = error;
    }
    expect(rejection).toMatchObject({ code: grpc.status.ABORTED });
    expect(String(rejection)).not.toContain("private upstream detail");
    expect(deleted).toHaveBeenCalledTimes(1);
    expect(deleted).toHaveBeenCalledWith({ actor: ref, options: { uid: oldUid, version: metadata.version } });
    expect(await client.getActor(ref)).toMatchObject(actor);

    await client.deleteActor(metadata);
    expect(deleted).toHaveBeenNthCalledWith(2, { actor: ref, options: { uid: metadata.uid, version: metadata.version } });
    expect(await client.getActor(ref)).toBeUndefined();
  });
});

describe("Substrate cold ResumeActor", () => {
  function latch() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  let server: grpc.Server;
  let client: SubstrateControlClient;
  let address: string;
  let started: ReturnType<typeof latch>;
  let cancelled: ReturnType<typeof latch>;
  let finish: () => void;
  let budgets: number[];

  beforeEach(async () => {
    started = latch();
    cancelled = latch();
    budgets = [];
    server = new grpc.Server();
    server.addService(loadSubstrateControlServiceDefinition(), {
      GetActor(call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) {
        budgets.push(Number(call.getDeadline()) - Date.now());
        done(null, actor);
      },
      CreateActorEgressPolicy(call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) {
        budgets.push(Number(call.getDeadline()) - Date.now());
        done(null, policy);
      },
      ResumeActor(call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) {
        budgets.push(Number(call.getDeadline()) - Date.now());
        call.once("cancelled", () => cancelled.resolve());
        finish = () => done(null, { actor, resumed: true });
        started.resolve();
      },
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, port) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
    address = `127.0.0.1:${port}`;
    client = new SubstrateControlClient({ address, insecure: true });
  });

  afterEach(() => {
    client?.close();
    server?.forceShutdown();
  });

  it("gives only ResumeActor enough time for a cold image, with no duplicate RPC", async () => {
    await client.getActor(ref);
    const resumed = client.resumeActor(ref);
    await started.promise;
    // Check the actual gRPC wire deadline without delaying every CI run for minutes.
    expect(budgets[0]).toBeGreaterThan(0);
    expect(budgets[0]).toBeLessThanOrEqual(31_000);
    expect(budgets[1]).toBeGreaterThan(290_000);
    expect(budgets[1]).toBeLessThanOrEqual(301_000);
    finish();
    await expect(resumed).resolves.toMatchObject({ actor, resumed: true });
    expect(budgets).toHaveLength(2);
  });

  it("extends only the project tool ResumeActor RPC, keeping identity and policy calls short", async () => {
    const resumed = client.startActor(metadata, rules, undefined, "project-tool");
    await started.promise;
    expect(budgets).toHaveLength(3);
    expect(budgets[0]).toBeLessThanOrEqual(31_000);
    expect(budgets[1]).toBeLessThanOrEqual(31_000);
    expect(budgets[2]).toBeGreaterThan(590_000);
    expect(budgets[2]).toBeLessThanOrEqual(601_000);
    finish();
    await expect(resumed).resolves.toMatchObject({ actor, resumed: true });
  });

  it.each([undefined, "project-tool"] as const)("keeps a caller-supplied deadline during a cold restore (%s)", async purpose => {
    client.close();
    client = new SubstrateControlClient({ address, insecure: true, rpcTimeoutMs: 1000 });
    await expect(client.resumeActor(ref, undefined, purpose)).rejects.toMatchObject({ code: grpc.status.DEADLINE_EXCEEDED });
    await cancelled.promise;
    expect(budgets).toHaveLength(1);
  });

  it.each(["task", "shutdown", "project-tool"])("cancels an in-flight restore on %s without waiting for the RPC budget", async reason => {
    const stop = new AbortController();
    const resumed = client.resumeActor(ref, stop.signal, reason === "project-tool" ? reason : undefined);
    await started.promise;
    if (reason !== "shutdown") stop.abort();
    else client.close();
    await expect(resumed).rejects.toMatchObject({ name: "AbortError" });
    await cancelled.promise;
    expect(budgets).toHaveLength(1);
  });
});
