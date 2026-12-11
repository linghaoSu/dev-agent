import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { PrismaClient } from "@prisma/client";
import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { registerAxWorkerPoolRoutes } from "../apps/server/src/http/ax-worker-pools.ts";
import { createAxWorkerPoolOperator } from "../apps/server/src/runtime/ax/worker-pool-operator.ts";
import { createAxMtlsFixture } from "./helpers/ax-mtls-fixture.ts";

it("reads a manager snapshot over separately authenticated TLS connections", async () => {
  const identity = createAxMtlsFixture("127.0.0.1");
  const ca = identity.file("ca.crt");
  const key = readFileSync(identity.file("server.key"));
  const cert = readFileSync(identity.file("server.crt"));
  const relayToken = identity.file("relay.token"), kubeToken = identity.file("kube.token");
  writeFileSync(relayToken, "fixture-relay-access");
  writeFileSync(kubeToken, "fixture-kubernetes-access");
  const observed: string[] = [];
  const kube = createServer({ key, cert }, (request, response) => {
    const target = "/apis/ate.dev/v1alpha1/namespaces/scoped/workerpools/pool";
    if (request.method !== "GET" || request.url !== target || request.headers.authorization !== "Bearer fixture-kubernetes-access") {
      response.writeHead(403).end();
      return;
    }
    observed.push("pool");
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ metadata: {
      name: "pool", namespace: "scoped", uid: "40000000-0000-4000-8000-000000000001",
    }, spec: { replicas: 1 }, status: { selector: "ate.dev/worker-pool=pool" } }));
  });
  const relay = new grpc.Server();
  const service = loadSync(fileURLToPath(new URL("../packages/runner/src/ax/substrate-worker-pools.proto", import.meta.url)))
    ["ateapi.Control"] as grpc.ServiceDefinition;
  relay.addService({ ListWorkers: service.ListWorkers! }, {
    ListWorkers(call: grpc.ServerUnaryCall<unknown, unknown>, done: grpc.sendUnaryData<unknown>) {
      if (call.metadata.get("authorization")[0] !== "Bearer fixture-relay-access") {
        done({ code: grpc.status.UNAUTHENTICATED });
        return;
      }
      observed.push("workers");
      done(null, { workers: [] });
    },
  });
  const app = Fastify();
  let assembled: ReturnType<typeof createAxWorkerPoolOperator> | undefined;
  try {
    const kubeListening = once(kube, "listening");
    kube.listen(0, "127.0.0.1");
    await kubeListening;
    const relayPort = await new Promise<number>((resolve, reject) => relay.bindAsync("127.0.0.1:0",
      grpc.ServerCredentials.createSsl(null, [{ private_key: key, cert_chain: cert }], false), (error, value) => error ? reject(error) : resolve(value)));
    const file = identity.file("operator.json");
    writeFileSync(file, JSON.stringify({ pools: [{ namespace: "scoped", name: "pool" }],
      kubernetes: { origin: `https://127.0.0.1:${(kube.address() as AddressInfo).port}`, caFile: ca, tokenFile: kubeToken },
      substrate: { address: `127.0.0.1:${relayPort}`, caFile: ca, tokenFile: relayToken } }));
    const scope = { db: { $queryRaw: (async () => []) as unknown as PrismaClient["$queryRaw"] },
      client: { getTask: async () => undefined }, atespace: "ours" };
    expect(() => createAxWorkerPoolOperator(file, scope, relayToken)).toThrow("credentials must be separate");
    assembled = createAxWorkerPoolOperator(file, scope);
    registerAxWorkerPoolRoutes(app, { isSystemManager: () => true, hasProjectAccess: async () => false }, assembled.operator);
    const response = await app.inject("/api/system/ax/worker-pools");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ pools: [{ name: "pool", desiredReplicas: 1, readyReplicas: 0, registeredWorkers: 0 }] });
    expect(observed.sort()).toEqual(["pool", "workers"]);
  } finally {
    await app.close();
    assembled?.close();
    relay.forceShutdown();
    kube.close();
    identity.close();
  }
});
