import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as grpc from "@grpc/grpc-js";
import { describe, expect, it } from "vitest";
import { AxSubstrateReadClient, loadSubstrateReadServiceDefinition } from "../packages/runner/src/ax/substrate-read.ts";

describe("Substrate backend provenance transport", () => {
  it("reads immutable Actor, template and Worker identity with rotating private auth", async () => {
    const service = loadSubstrateReadServiceDefinition();
    expect(Object.keys(service).sort()).toEqual(["GetActor", "GetActorTemplate", "GetWorker"]);
    expect(service.GetActor!.path).toBe("/ateapi.Control/GetActor");
    expect(service.GetActorTemplate!.path).toBe("/ateapi.Control/GetActorTemplate");
    expect(service.GetWorker!.path).toBe("/ateapi.Control/GetWorker");
    const directory = await mkdtemp(path.join(os.tmpdir(), "controlled-substrate-read-"));
    const tokenFile = path.join(directory, "token");
    const auths: string[][] = [], requests: unknown[] = [];
    const server = new grpc.Server();
    server.addService(service, {
      GetActor(call: grpc.ServerUnaryCall<any, any>, callback: grpc.sendUnaryData<any>) {
        auths.push(call.metadata.get("authorization").map(String)); requests.push(call.request);
        callback(null, { metadata: { ...call.request.actor, uid: "11111111-1111-4111-8111-111111111111", version: "42" }, actorTemplate: { name: "dedicated-template", atespace: "test" },
          status: { state: 2, currentActorTemplateUid: "22222222-2222-4222-8222-222222222222",
            workerAssignment: { worker: { name: "worker-one" }, workerPodUid: "33333333-3333-4333-8333-333333333333" } } });
      },
      GetActorTemplate(call: grpc.ServerUnaryCall<any, any>, callback: grpc.sendUnaryData<any>) {
        auths.push(call.metadata.get("authorization").map(String)); requests.push(call.request);
        callback(null, { metadata: { ...call.request.actorTemplate, uid: "22222222-2222-4222-8222-222222222222", version: "7" },
          containers: [{ name: "guest", image: `registry.test/runner@sha256:${"a".repeat(64)}`, command: ["/usr/local/bin/ax-task-runner"], volumeMounts: [
            { name: "workspace", mountPath: "/workspace" },
            { name: "reference", mountPath: "/mnt/reference", readOnly: true },
          ] }],
          volumes: [{ name: "workspace", durableDir: {} }, { name: "reference", durableDir: {} },
            { name: "separate-image", image: {} }],
          workerSelector: { matchLabels: { "ate.dev/worker-opt-in": "strict-business-1" } },
          sandboxConfig: { sandboxClass: 1, configName: "gvisor-default" } });
      },
      GetWorker(call: grpc.ServerUnaryCall<any, any>, callback: grpc.sendUnaryData<any>) {
        auths.push(call.metadata.get("authorization").map(String)); requests.push(call.request);
        callback(null, { metadata: { name: call.request.worker.name, uid: "44444444-4444-4444-8444-444444444444", version: "3" },
          workerPodUid: "33333333-3333-4333-8333-333333333333" });
      },
    });
    const port = await new Promise<number>((resolve, reject) => server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, port) => error ? reject(error) : resolve(port)));
    const client = new AxSubstrateReadClient({ address: `127.0.0.1:${port}`, insecure: true, tokenFile });
    try {
      await writeFile(tokenFile, "synthetic-first", { mode: 0o600 });
      const actor = await client.getActor({ name: "task-one", atespace: "test" });
      await writeFile(tokenFile, "synthetic-second", { mode: 0o600 });
      const template = await client.getActorTemplate(actor!.actorTemplate);
      await writeFile(tokenFile, "synthetic-third", { mode: 0o600 });
      const worker = await client.getWorker(actor!.status.workerAssignment!.worker.name);
      expect(actor?.metadata).toMatchObject({ uid: "11111111-1111-4111-8111-111111111111", version: "42" });
      expect(actor?.status).toMatchObject({ state: 2, currentActorTemplateUid: template!.metadata.uid,
        workerAssignment: { workerPodUid: worker!.workerPodUid } });
      expect(worker?.metadata.uid).toBe("44444444-4444-4444-8444-444444444444");
      expect(template?.containers[0]?.volumeMounts).toEqual([
        { name: "workspace", mountPath: "/workspace", readOnly: false },
        { name: "reference", mountPath: "/mnt/reference", readOnly: true },
      ]);
      expect(template?.volumes).toMatchObject([
        { name: "workspace", durableDir: {}, image: null },
        { name: "reference", durableDir: {}, image: null },
        { name: "separate-image", durableDir: null, image: {} },
      ]);
      expect(template?.sandboxConfig).toEqual({ sandboxClass: 1, configName: "gvisor-default" });
      expect(template?.workerSelector).toEqual({ matchLabels: { "ate.dev/worker-opt-in": "strict-business-1" } });
      expect(requests).toEqual([{ actor: { atespace: "test", name: "task-one" } }, { actorTemplate: { atespace: "test", name: "dedicated-template" } },
        { worker: { atespace: "", name: "worker-one" } }]);
      expect(auths).toEqual([["Bearer synthetic-first"], ["Bearer synthetic-second"], ["Bearer synthetic-third"]]);
      await expect(client.getWorker("../worker")).rejects.toThrow("Invalid Substrate Worker name");
    } finally { client.close(); server.forceShutdown(); await rm(directory, { recursive: true, force: true }); }
  });

  it("distinguishes absent resources from observation failure without returning the control plane error", async () => {
    const service = loadSubstrateReadServiceDefinition(), server = new grpc.Server();
    server.addService(service, {
      GetActor(_call: grpc.ServerUnaryCall<any, any>, callback: grpc.sendUnaryData<any>) { callback({ code: grpc.status.NOT_FOUND, message: "absent" }); },
      GetActorTemplate(_call: grpc.ServerUnaryCall<any, any>, callback: grpc.sendUnaryData<any>) { callback({ code: grpc.status.PERMISSION_DENIED, message: "synthetic-private-server-env-must-not-escape" }); },
    });
    const port = await new Promise<number>((resolve, reject) => server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, port) => error ? reject(error) : resolve(port)));
    const client = new AxSubstrateReadClient({ address: `127.0.0.1:${port}`, insecure: true });
    try {
      expect(await client.getActor({ name: "task", atespace: "test" })).toBeUndefined();
      await expect(client.getActorTemplate({ name: "template", atespace: "test" })).rejects.toThrow(/^Substrate provenance read failed$/);
    } finally { client.close(); server.forceShutdown(); }
  });
});
