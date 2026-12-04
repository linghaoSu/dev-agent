import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AxSubstrateCacheClient, CachePublicationNotSentError, loadSubstrateCacheServiceDefinition } from "../packages/runner/src/ax/substrate-cache.ts";

import { createAxMtlsFixture } from "./helpers/ax-mtls-fixture.ts";

const atespace = "ci-agent-1001-cache";
const template = { atespace, name: `tool-cache-v1-${"a".repeat(40)}`, uid: "template-uid" };
const source = { atespace, name: "generation-1", uid: "tag-uid" };
const actorRef = { atespace, name: "cache-actor" };
const actorIdentity = { ...actorRef, uid: "actor-uid" };
const snapshotPrefix = "s3://example/snapshots/ci-agent-1001-tool-cache/";
const snapshot = { snapshotUri: `${snapshotPrefix}tag-uid/checkpoint`, contentScope: 2 };
const suspended = { metadata: actorIdentity, actorTemplate: template, sourceTag: source,
  status: { state: 4, currentActorTemplateUid: template.uid, externalSnapshot: snapshot } };
const running = { ...suspended, status: { ...suspended.status, state: 2, workerAssignment: { workerPodUid: "worker-pod-uid" } } };
const privateData = { metadata: source, scope: 1, status: { snapshot, actorTemplateUid: template.uid } };

const generation = { atespace, name: "generation-2", uid: "new-tag-uid" };
const producer = { ...suspended, status: { ...suspended.status, externalSnapshot: {
  contentScope: 2, snapshotUri: `${snapshotPrefix}atespaces/${atespace}/actors/${actorIdentity.uid}/snapshots/snapshot-1`,
} } };
const cacheTemplate = {
  metadata: template,
  containers: [{ name: "guest", volumeMounts: [{ name: "cache", mountPath: "/workspace/cache" }] }],
  volumes: [{ name: "cache", durableDir: {} }],
  snapshotsConfig: { onPause: 2, onCommit: 2, onResume: { fromData: 1 }, storageLocation: snapshotPrefix },
};
const published = { metadata: generation, scope: 1, sourceActor: actorRef, status: {
  sourceActorUid: actorIdentity.uid, actorTemplateUid: template.uid, storageLocation: snapshotPrefix, snapshot: {
    contentScope: 2, snapshotUri: `${snapshotPrefix}atespaces/${atespace}/tags/${generation.uid}`,
  },
} };

describe("1001 Substrate cache clone wire contract", () => {
  let server: grpc.Server;
  let client: AxSubstrateCacheClient;
  const getTag = vi.fn();
  const createActor = vi.fn();
  const getActor = vi.fn();
  const resumeActor = vi.fn();
  const getActorTemplate = vi.fn();
  const createTag = vi.fn();

  beforeEach(async () => {
    vi.resetAllMocks();
    getTag.mockReturnValue(privateData);
    createActor.mockReturnValue(suspended);
    getActor.mockReturnValue(suspended);
    resumeActor.mockReturnValue({ actor: running });
    getActorTemplate.mockReturnValue(cacheTemplate);
    createTag.mockReturnValue(published);
    server = new grpc.Server();
    server.addService(loadSubstrateCacheServiceDefinition(), {
      GetActorTemplate: (call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) => done(null, getActorTemplate(call.request)),
      CreateTag: async (call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) => {
        const result: unknown = await createTag(call.request, call);
        if (result instanceof Error) done({ code: grpc.status.UNAVAILABLE, details: result.message });
        else done(null, result);
      },
      GetTag: (call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) => {
        const result: unknown = getTag(call.request, call);
        if (result instanceof Error) {
          const code = "code" in result && typeof result.code === "number" ? result.code : grpc.status.UNAVAILABLE;
          done({ code, details: result.message });
        } else done(null, result);
      },
      CreateActor: (call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) => {
        const result: unknown = createActor(call.request);
        if (result instanceof Error) {
          done({ code: grpc.status.UNAVAILABLE, details: result.message });
          return;
        }
        done(null, result);
      },
      GetActor: (call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) => {
        const result: unknown = getActor(call.request);
        if (result instanceof Error) {
          const code = "code" in result && typeof result.code === "number" ? result.code : grpc.status.UNAVAILABLE;
          done({ code, details: result.message });
        } else done(null, result);
      },
      ResumeActor: (call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) => {
        const result: unknown = resumeActor(call.request);
        if (result instanceof Error) done({ code: grpc.status.UNAVAILABLE, details: result.message });
        else done(null, result);
      },
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, assigned) => {
        if (error) reject(error);
        else resolve(assigned);
      });
    });
    client = new AxSubstrateCacheClient({ address: `127.0.0.1:${port}`, insecure: true, template, snapshotPrefix });
  });

  afterEach(() => {
    client?.close();
    server?.forceShutdown();
  });

  it("creates explicit source_tag, restores the same UID and returns worker identity", async () => {
    const receipt = await client.createClone(actorRef.name, source);
    expect(createActor).toHaveBeenCalledWith(expect.objectContaining({ actor: expect.objectContaining({
      metadata: { ...actorRef, uid: "" }, actorTemplate: { atespace, name: template.name }, sourceTag: { atespace, name: source.name },
    }) }));
    expect(receipt).toEqual({ actor: actorIdentity, source, snapshotDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(receipt)).not.toContain(snapshot.snapshotUri);
    await expect(client.restoreClone(receipt)).resolves.toEqual({ actor: actorIdentity, workerPodUid: "worker-pod-uid" });
    expect(resumeActor).toHaveBeenCalledWith({ actor: actorRef });
    await expect(client.inspectRestoredClone(receipt)).resolves.toEqual({ phase: "suspended" });
    getActor.mockReturnValue(running);
    await expect(client.inspectRestoredClone(receipt)).resolves.toEqual({ phase: "running", actor: actorIdentity, workerPodUid: "worker-pod-uid" });
    expect(resumeActor).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ...privateData, scope: 2 },
    { ...privateData, metadata: { ...source, uid: "recreated-tag" } },
    { ...privateData, status: { ...privateData.status, actorTemplateUid: "other-template" } },
    { ...privateData, status: { ...privateData.status, snapshot: { ...snapshot, contentScope: 1 } } },
    { ...privateData, status: { ...privateData.status, snapshot: { ...snapshot, snapshotUri: "s3://other/snapshot" } } },
  ])("rejects a mismatched generation before creating a clone (%#)", async (tag) => {
    getTag.mockReturnValue(tag);
    await expect(client.createClone(actorRef.name, source)).rejects.toThrow("private DATA generation");
    expect(createActor).not.toHaveBeenCalled();
  });

  it("rejects a foreign Atespace and refuses to resume an actor recreated at the same name", async () => {
    await expect(client.createClone(actorRef.name, { ...source, atespace: "other" })).rejects.toThrow("source identity");
    expect(getTag).not.toHaveBeenCalled();
    const receipt = await client.createClone(actorRef.name, source);
    getActor.mockReturnValue({ ...suspended, metadata: { ...actorIdentity, uid: "recreated-actor" } });
    await expect(client.restoreClone(receipt)).rejects.toThrow("clone provenance mismatch");
    expect(resumeActor).not.toHaveBeenCalled();
  });

  it("rejects a same-name template replacement before creating, reconciling or restoring a clone", async () => {
    const receipt = await client.createClone(actorRef.name, source);
    expect(getActorTemplate).toHaveBeenCalledWith({ actorTemplate: { atespace, name: template.name } });
    getActorTemplate.mockReturnValue({ metadata: { ...template, uid: "recreated-template" } });

    await expect(client.createClone(actorRef.name, source)).rejects.toThrow("template identity changed");
    await expect(client.inspectCreatedClone(actorRef.name, source)).rejects.toThrow("template identity changed");
    await expect(client.inspectRestoredClone(receipt)).rejects.toThrow("template identity changed");
    await expect(client.restoreClone(receipt)).rejects.toThrow("template identity changed");
    await expect(client.continueRestoreClone(receipt, "worker-pod-uid")).rejects.toThrow("template identity changed");
    expect(createActor).toHaveBeenCalledTimes(1);
    expect(resumeActor).not.toHaveBeenCalled();
  });

  it("recovers a receipt for a persisted clone after losing the create reply without replaying it", async () => {
    let persistedActor: typeof suspended | undefined;
    getActor.mockImplementation(() => persistedActor);
    createActor.mockImplementation(() => {
      persistedActor = suspended;
      return new Error(snapshot.snapshotUri);
    });
    await expect(client.createClone(actorRef.name, source)).rejects.toThrow(/^Substrate cache CreateActor unconfirmed$/);
    expect(getActor).not.toHaveBeenCalled();
    const state = await client.inspectCreatedClone(actorRef.name, source);
    expect(state).toEqual({ status: "created", receipt: {
      actor: actorIdentity, source, snapshotDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    } });
    expect(JSON.stringify(state)).not.toContain(snapshot.snapshotUri);
    expect(getActor).toHaveBeenCalledWith({ actor: actorRef });
    expect(createActor).toHaveBeenCalledTimes(1);
    expect(resumeActor).not.toHaveBeenCalled();
    if (state.status !== "created") throw new Error("Expected a recovered create receipt");
    await expect(client.restoreClone(state.receipt)).resolves.toEqual({ actor: actorIdentity, workerPodUid: "worker-pod-uid" });
  });

  it("distinguishes absence from read failure and can observe a late create at the reserved name", async () => {
    createActor.mockReturnValueOnce(new Error("create reply unconfirmed"));
    await expect(client.createClone(actorRef.name, source)).rejects.toThrow(/^Substrate cache CreateActor unconfirmed$/);
    getActor.mockReturnValueOnce(new Error("synthetic sensitive read failure"));
    await expect(client.inspectCreatedClone(actorRef.name, source)).rejects.toThrow(/^Substrate cache GetActor unconfirmed$/);
    getActor.mockReturnValueOnce(Object.assign(new Error("synthetic absent Actor"), { code: grpc.status.NOT_FOUND }));
    await expect(client.inspectCreatedClone(actorRef.name, source)).resolves.toEqual({ status: "absent" });

    await expect(client.inspectCreatedClone(actorRef.name, source)).resolves.toMatchObject({
      status: "created", receipt: { actor: actorIdentity, source },
    });
    expect(createActor).toHaveBeenCalledTimes(1);
    expect(resumeActor).not.toHaveBeenCalled();
  });

  it("only recovers the original private DATA generation and its suspended clone", async () => {
    getTag.mockReturnValueOnce({ ...privateData, metadata: { ...source, uid: "recreated-tag" } });
    await expect(client.inspectCreatedClone(actorRef.name, source)).rejects.toThrow("private DATA generation");
    expect(getActor).not.toHaveBeenCalled();

    getActor.mockReturnValueOnce({ ...suspended, status: {
      ...suspended.status, externalSnapshot: { ...snapshot, snapshotUri: snapshot.snapshotUri + "-different" },
    } });
    await expect(client.inspectCreatedClone(actorRef.name, source)).rejects.toThrow("clone provenance mismatch");

    getActor.mockReturnValueOnce(running);
    await expect(client.inspectCreatedClone(actorRef.name, source)).rejects.toThrow("clone is not suspended");
    expect(createActor).not.toHaveBeenCalled();
    expect(resumeActor).not.toHaveBeenCalled();
  });

  it("reports the persisted restore and only continues the same Worker after explicit reconciliation", async () => {
    const receipt = await client.createClone(actorRef.name, source);
    resumeActor.mockReturnValueOnce(new Error("synthetic sensitive upstream details"));
    await expect(client.restoreClone(receipt)).rejects.toThrow(/^Substrate cache ResumeActor unconfirmed$/);
    getActor.mockReturnValue({ ...running, status: { ...running.status, state: 1 } });
    await expect(client.inspectRestoredClone(receipt)).resolves.toEqual({ phase: "resuming", workerPodUid: "worker-pod-uid" });
    await expect(client.restoreClone(receipt)).rejects.toThrow("readiness unconfirmed");
    await expect(client.continueRestoreClone(receipt, "replaced-worker")).rejects.toThrow("assignment changed");
    expect(resumeActor).toHaveBeenCalledTimes(1);
    await expect(client.continueRestoreClone(receipt, "worker-pod-uid")).resolves.toEqual({ actor: actorIdentity, workerPodUid: "worker-pod-uid" });
    expect(resumeActor).toHaveBeenCalledTimes(2);
    expect(resumeActor).toHaveBeenLastCalledWith({ actor: actorRef });
  });

  it("redacts a non-ASCII token file before sending an RPC", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ax-cache-credential-"));
    const tokenFile = join(directory, "token");
    const secured = new AxSubstrateCacheClient({ address: "127.0.0.1:1", template, snapshotPrefix, tokenFile });
    try {
      await writeFile(tokenFile, "synthetic-only\u200bexample\n");
      await expect(secured.createClone(actorRef.name, source)).rejects.toThrow(/^Invalid Substrate cache credential$/);
      expect(getTag).not.toHaveBeenCalled();
    } finally {
      secured.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("redacts cancellation reasons supplied by a caller", async () => {
    const signal = AbortSignal.abort(new Error("synthetic sensitive abort reason"));
    await expect(client.createClone(actorRef.name, source, signal)).rejects.toMatchObject({
      name: "AbortError", message: "Substrate cache request aborted",
    });
    expect(getTag).not.toHaveBeenCalled();
  });

  it("publishes only a private tag with materialized independent DATA and readback", async () => {
    getActor.mockReturnValue(producer);
    getTag.mockReturnValue(published);
    const snapshotDigest = await client.inspectPublishableSnapshot(actorIdentity);
    const request = { actor: actorIdentity, tagName: generation.name, snapshotDigest };
    await expect(client.publishGeneration(request)).resolves.toEqual(generation);
    expect(createTag).toHaveBeenCalledTimes(1);
    expect(createTag.mock.calls[0]?.[0]).toEqual({ tag: expect.objectContaining({
      metadata: { atespace, name: generation.name, uid: "" }, scope: 1, sourceActor: actorRef,
    }) });
    expect(getTag.mock.calls[0]?.[0]).toEqual({ tag: { atespace, name: generation.name } });
  });

  it("reports a credential change after preflight as a CreateTag that was not sent", async () => {
    const certificates = createAxMtlsFixture();
    let secured: AxSubstrateCacheClient | undefined;
    try {
      const tokenFile = certificates.file("cache-token");
      const credentials = grpc.ServerCredentials.createSsl(readFileSync(certificates.file("ca.crt")), [{
        cert_chain: readFileSync(certificates.file("server.crt")),
        private_key: readFileSync(certificates.file("server.key")),
      }], false);
      const port = await new Promise<number>((resolve, reject) => {
        server.bindAsync("127.0.0.1:0", credentials, (error, assigned) => error ? reject(error) : resolve(assigned));
      });
      secured = new AxSubstrateCacheClient({
        address: `127.0.0.1:${port}`, authority: "ax-router.test", caFile: certificates.file("ca.crt"),
        template, snapshotPrefix, tokenFile,
      });
      getActor.mockReturnValue(producer);
      getTag.mockReturnValue(published);
      const snapshotDigest = await client.inspectPublishableSnapshot(actorIdentity);
      const request = { actor: actorIdentity, tagName: generation.name, snapshotDigest };
      await writeFile(tokenFile, "synthetic-test-token");
      getActor.mockImplementationOnce(() => {
        writeFileSync(tokenFile, "invalid token");
        return producer;
      });

      await expect(secured.publishGeneration(request)).rejects.toThrow(CachePublicationNotSentError);
      expect(createTag).not.toHaveBeenCalled();
      await writeFile(tokenFile, "synthetic-test-token");
      await expect(secured.publishGeneration(request)).resolves.toEqual(generation);
      expect(createTag).toHaveBeenCalledTimes(1);
    } finally {
      secured?.close();
      certificates.close();
    }
  });

  it("gives CreateTag a copy budget and reports the owned pending tag after the copy is cancelled", async () => {
    getActor.mockReturnValue(producer);
    const snapshotDigest = await client.inspectPublishableSnapshot(actorIdentity);
    const request = { actor: actorIdentity, tagName: generation.name, snapshotDigest };
    let copyDeadline = 0, observationDeadline = 0;
    let notifyReserved!: () => void;
    let notifyCancelled!: () => void;
    const reserved = new Promise<void>(resolve => { notifyReserved = resolve; });
    const cancelled = new Promise<void>(resolve => { notifyCancelled = resolve; });
    const pending = { ...published, status: { ...published.status, snapshot: undefined } };
    createTag.mockImplementation(async (_input, call: grpc.ServerUnaryCall<unknown, unknown>) => {
      copyDeadline = Number(call.getDeadline()) - Date.now();
      getTag.mockImplementation((_query, read: grpc.ServerUnaryCall<unknown, unknown>) => {
        observationDeadline = Number(read.getDeadline()) - Date.now();
        return pending;
      });
      await new Promise<void>(resolve => {
        call.once("cancelled", () => { notifyCancelled(); resolve(); });
        notifyReserved();
      });
      return new Error("synthetic copy cancelled after reservation");
    });
    const stop = new AbortController();
    const attempt = client.publishGeneration(request, stop.signal);
    const aborted = expect(attempt).rejects.toMatchObject({ name: "AbortError" });
    await reserved;
    stop.abort();
    await aborted;
    await cancelled;
    await expect(client.inspectPublication(request)).resolves.toEqual({ status: "pending", tag: generation });
    expect(copyDeadline).toBeGreaterThan(4 * 60_000);
    expect(observationDeadline).toBeGreaterThan(0);
    expect(observationDeadline).toBeLessThan(copyDeadline);
    expect(createTag).toHaveBeenCalledTimes(1);
  });

  it("refuses a borrowed snapshot and a template with extra durable state", async () => {
    await expect(client.inspectPublishableSnapshot(actorIdentity)).rejects.toThrow("owned DATA snapshot");
    getActor.mockReturnValue(producer);
    getActorTemplate.mockReturnValue({ ...cacheTemplate, volumes: [...cacheTemplate.volumes, { name: "checkout", durableDir: {} }] });
    await expect(client.inspectPublishableSnapshot(actorIdentity)).rejects.toThrow("producer template mismatch");
    expect(createTag).not.toHaveBeenCalled();
  });

  it("fails closed on unpublished objects and reconciles a lost reply without replay", async () => {
    getActor.mockReturnValue(producer);
    const snapshotDigest = await client.inspectPublishableSnapshot(actorIdentity);
    const request = { actor: actorIdentity, tagName: generation.name, snapshotDigest };
    createTag.mockReturnValue(new Error(snapshot.snapshotUri));
    await expect(client.publishGeneration(request)).rejects.toThrow(/^Substrate cache CreateTag unconfirmed$/);
    getTag.mockReturnValue(new Error("synthetic sensitive read failure"));
    await expect(client.inspectPublication(request)).rejects.toThrow(/^Substrate cache GetTag unconfirmed$/);
    getTag.mockReturnValue(Object.assign(new Error("synthetic absent Tag"), { code: grpc.status.NOT_FOUND }));
    await expect(client.inspectPublication(request)).resolves.toEqual({ status: "absent" });
    getTag.mockReturnValue({ ...published, status: { ...published.status, snapshot: undefined } });
    await expect(client.inspectPublishedGeneration(request)).rejects.toThrow("confirmed private DATA Tag");
    getTag.mockReturnValue(published);
    await expect(client.inspectPublication(request)).resolves.toEqual({ status: "published", tag: generation });
    await expect(client.inspectPublishedGeneration(request)).resolves.toEqual(generation);
    expect(createTag).toHaveBeenCalledTimes(1);
  });

  it("refuses a changed source snapshot and a tag readback with a different source UID", async () => {
    getActor.mockReturnValue(producer);
    const snapshotDigest = await client.inspectPublishableSnapshot(actorIdentity);
    const request = { actor: actorIdentity, tagName: generation.name, snapshotDigest };
    getActor.mockReturnValue({ ...producer, status: { ...producer.status, externalSnapshot: {
      ...producer.status.externalSnapshot, snapshotUri: producer.status.externalSnapshot.snapshotUri.replace("snapshot-1", "snapshot-2"),
    } } });
    await expect(client.publishGeneration(request)).rejects.toThrow(CachePublicationNotSentError);
    expect(createTag).not.toHaveBeenCalled();
    getActor.mockReturnValue(producer);
    getTag.mockReturnValue({ ...published, status: { ...published.status, sourceActorUid: "foreign-uid" } });
    await expect(client.publishGeneration(request)).rejects.toThrow("confirmed private DATA Tag");
  });
});
