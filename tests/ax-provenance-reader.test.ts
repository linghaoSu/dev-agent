import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import * as grpc from "@grpc/grpc-js";
import { expect, it } from "vitest";
import { AxSubstrateReadClient, loadSubstrateReadServiceDefinition } from "../packages/runner/src/ax/substrate-read.ts";

const { createProvenanceHandlers } = createRequire(import.meta.url)("../scripts/ax-provenance-reader.cjs") as {
  createProvenanceHandlers(input: {
    grpc: typeof grpc;
    expectedAtespace: string;
    authorized(metadata: grpc.Metadata): boolean;
    upstreamAuthorization(): grpc.Metadata;
    upstream: grpc.Client;
  }): grpc.UntypedServiceImplementation;
};

const listen = (server: grpc.Server) => new Promise<string>((resolve, reject) => {
  server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(),
    (error, port) => error ? reject(error) : resolve(`127.0.0.1:${port}`));
});

it("only projects the Worker currently assigned to the original scoped Task Actor", async () => {
  const service = loadSubstrateReadServiceDefinition();
  const upstreamServer = new grpc.Server(), readerServer = new grpc.Server();
  const actor = { atespace: "synthetic", name: `ci-agent-${"a".repeat(40)}` };
  const actorUid = "11111111-1111-4111-8111-111111111111", actorTemplateUid = "22222222-2222-4222-8222-222222222222";
  const workerUid = "33333333-3333-4333-8333-333333333333", workerPodUid = "44444444-4444-4444-8444-444444444444";
  const nextPodUid = "55555555-5555-4555-8555-555555555555";
  const worker = "assigned-worker", proof = { actor, actorUid, actorTemplateUid, workerPodUid };
  const methods: string[] = [];
  let movesAfterWorkerRead = false;
  let currentPodUid = workerPodUid;
  upstreamServer.addService(service, {
    GetActor(_call: grpc.ServerUnaryCall<unknown, unknown>, callback: grpc.sendUnaryData<unknown>) {
      methods.push("Actor");
      callback(null, { metadata: { ...actor, uid: actorUid }, status: { state: 2, currentActorTemplateUid: actorTemplateUid,
        workerAssignment: { worker: { name: worker }, workerPodUid: currentPodUid } } });
    },
    GetActorTemplate(call: grpc.ServerUnaryCall<{ actorTemplate: { atespace: string; name: string } }, unknown>, callback: grpc.sendUnaryData<unknown>) {
      methods.push("Template");
      callback(null, { metadata: { ...call.request.actorTemplate, uid: actorTemplateUid } });
    },
    GetWorker(_call: grpc.ServerUnaryCall<unknown, unknown>, callback: grpc.sendUnaryData<unknown>) {
      methods.push("Worker");
      callback(null, { metadata: { name: worker, uid: workerUid, version: "123" }, workerPodUid });
      if (movesAfterWorkerRead) currentPodUid = nextPodUid;
    },
  });
  const Upstream = grpc.makeGenericClientConstructor(service, "Substrate");
  const upstream = new Upstream(await listen(upstreamServer), grpc.credentials.createInsecure());
  const tokenDirectory = await mkdtemp(path.join(tmpdir(), "ax-provenance-reader-"));
  const tokenFile = path.join(tokenDirectory, "reader-token");
  readerServer.addService(service, createProvenanceHandlers({ grpc, expectedAtespace: actor.atespace, upstream,
    authorized: metadata => metadata.get("authorization")[0] === "Bearer synthetic-owner",
    upstreamAuthorization: () => new grpc.Metadata(),
  }));
  const client = new AxSubstrateReadClient({ address: await listen(readerServer), insecure: true, tokenFile });
  try {
    await writeFile(tokenFile, "synthetic-other");
    await expect(client.getWorkerForActor(worker, proof)).rejects.toThrow("Substrate provenance read failed");
    expect(methods).toEqual([]);
    await writeFile(tokenFile, "synthetic-owner");
    await expect(client.getWorker(worker)).rejects.toThrow("Substrate provenance read failed");
    await expect(client.getWorkerForActor(worker, { ...proof, actor: { ...actor, atespace: "other-space" } }))
      .rejects.toThrow("Substrate provenance read failed");
    expect(methods).toEqual([]);
    await expect(client.getWorkerForActor(worker, { ...proof, actorUid: nextPodUid })).rejects.toThrow("Substrate provenance read failed");
    expect(methods.splice(0)).toEqual(["Actor"]);
    await expect(client.getWorkerForActor("arbitrary-worker", proof)).rejects.toThrow("Substrate provenance read failed");
    expect(methods.splice(0)).toEqual(["Actor"]);

    await expect(client.getWorkerForActor(worker, proof)).resolves.toEqual({
      metadata: { atespace: "", name: worker, uid: workerUid, version: "0" }, workerPodUid,
    });
    expect(methods.splice(0)).toEqual(["Actor", "Worker", "Actor"]);
    movesAfterWorkerRead = true;
    await expect(client.getWorkerForActor(worker, proof)).rejects.toThrow("Substrate provenance read failed");
    expect(methods.splice(0)).toEqual(["Actor", "Worker", "Actor"]);
    await expect(client.getActor(actor)).resolves.toMatchObject({ metadata: { uid: actorUid } });
    await expect(client.getActorTemplate({ atespace: actor.atespace, name: "dedicated-template" }))
      .resolves.toMatchObject({ metadata: { uid: actorTemplateUid } });
  } finally {
    client.close();
    upstream.close();
    upstreamServer.forceShutdown();
    readerServer.forceShutdown();
    await rm(tokenDirectory, { recursive: true, force: true });
  }
});
