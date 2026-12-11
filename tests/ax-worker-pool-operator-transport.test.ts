import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import * as grpc from "@grpc/grpc-js";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { registerAxWorkerPoolRoutes, type AxWorkerPoolOperator } from "../apps/server/src/http/ax-worker-pools.ts";
import { registerControlledWorkerStopRoutes } from "../apps/server/src/http/ax-worker-controlled-stop.ts";
import { setOauthUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { createRouteAccess, DEVELOPER_ACCESS } from "../apps/server/src/http/route-access.ts";
import { createAxWorkerPoolOperator, loadAxWorkerPoolOperator } from "../apps/server/src/runtime/ax/worker-pool-operator.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { DockerAgentRunner } from "../packages/runner/src/docker-runner.ts";
import { loadSubstrateWorkerPoolService } from "../packages/runner/src/ax/substrate-worker-pools.ts";
import { createAxMtlsFixture } from "./helpers/ax-mtls-fixture.ts";
import { createEnforceServerAppWithoutCredentials } from "./helpers/enforce-app.ts";

type QueryRaw = Parameters<typeof createAxWorkerPoolOperator>[1]["db"]["$queryRaw"];
const scope = { db: { $queryRaw: (async () => []) as unknown as QueryRaw }, client: { getTask: async () => undefined }, atespace: "ours" };

it("reads a manager snapshot over separately authenticated TLS connections", async () => {
  const identity = createAxMtlsFixture("localhost");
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
  const service = loadSubstrateWorkerPoolService();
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
    const relayPort = await new Promise<number>((resolve, reject) => relay.bindAsync("localhost:0",
      grpc.ServerCredentials.createSsl(null, [{ private_key: key, cert_chain: cert }], false), (error, value) => error ? reject(error) : resolve(value)));
    const file = identity.file("operator.json");
    writeFileSync(file, JSON.stringify({ pools: [{ namespace: "scoped", name: "pool" }],
      kubernetes: { origin: `https://localhost:${(kube.address() as AddressInfo).port}`, caFile: ca, tokenFile: kubeToken },
      substrate: { address: `localhost:${relayPort}`, caFile: ca, tokenFile: relayToken } }));
    expect(() => createAxWorkerPoolOperator(file, scope, relayToken)).toThrow("credentials must be separate");
    assembled = createAxWorkerPoolOperator(file, scope);
    registerAxWorkerPoolRoutes(app, { isSystemManager: () => true, hasProjectAccess: async () => false }, assembled.operator);
    const response = await app.inject("/api/system/ax/worker-pools");
    if (response.statusCode !== 200) {
      const signal = AbortSignal.timeout(5_000);
      const connections = await Promise.allSettled([
        assembled.operator.getPool({ namespace: "scoped", name: "pool" }, signal), assembled.operator.substrate.listWorkers(signal),
      ]);
      const summaries = connections.map(result => result.status === "fulfilled" ? "ok" : String(result.reason));
      throw new Error(`WorkerPool route ${response.statusCode}, Kubernetes: ${summaries[0]}, relay: ${summaries[1]}, received: ${observed.join(", ")}`);
    }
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

it("keeps the task API and health probe available when operator configuration cannot be loaded", async () => {
  const configFile = "relative-path-is-not-operator-config";
  const config = loadConfig({ AX_WORKER_OPERATOR_CONFIG_FILE: configFile });
  const warn = vi.fn();
  const operator = loadAxWorkerPoolOperator(config.axWorkerOperatorConfigFile!, scope, undefined, warn);
  expect(operator).toBeUndefined();
  expect(warn.mock.calls).toEqual([["AX WorkerPool operator configuration could not be loaded"]]);
  const store = new InMemoryStore();
  const task = await store.createTask({ project: { id: 41, pathWithNamespace: "synthetic/project" },
    agent: "codex", trigger: "SLASH_REVIEW", payload: {} });
  const app = await createEnforceServerAppWithoutCredentials({ config, store, runner: new DockerAgentRunner(), axWorkerPoolOperator: operator?.operator,
    queue: { enqueue: async () => {}, enqueueReportRetry: async () => {}, start: () => {}, close: async () => {} } });
  try {
    expect((await app.inject("/healthz")).json()).toEqual({ ok: true });
    const response = await app.inject(`/api/tasks/${task.id}`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ task: { id: task.id } });
  } finally {
    await app.close();
  }
});


it("checks operator and project Developer authorization before reading an assignment or stop receipt", async () => {
  const app = Fastify();
  const config = loadConfig({ AGENT_AUTH_MANAGER_USERS: "alice" });
  const store = new InMemoryStore();
  const audit = vi.spyOn(store, "createAuditEvent");
  const task = await store.createTask({ project: { id: 41, pathWithNamespace: "synthetic/project" },
    agent: "codex", trigger: "SLASH_REVIEW", payload: {} });
  const substrate = { listWorkers: vi.fn(async () => []), listAssignments: vi.fn(async () => []) };
  const adapter = { inspect: vi.fn(), terminate: vi.fn(), readReceipt: vi.fn() };
  const query = vi.fn(async () => []);
  const operator: AxWorkerPoolOperator = { ...scope, pools: [], substrate, getPool: vi.fn(),
    controlledStop: { db: { $queryRaw: query } as unknown as NonNullable<AxWorkerPoolOperator["controlledStop"]>["db"], adapter },
    controlledStopPools: new Set(["scoped/pool"]) };
  const hasProjectAccess = vi.fn(async (_user: unknown, _projectId: number | string, _minimum: number) => false);
  app.addHook("onRequest", async (request) => {
    setOauthUser(request, { id: 7, username: "alice", scopes: request.headers["x-fixture-write"] ? ["api"] : ["read_api"],
      accessToken: "synthetic", accessTokenExpiresAt: "2099-01-01T00:00:00Z" });
  });
  registerControlledWorkerStopRoutes(app, createRouteAccess({ userAuth: { enabled: true, hasProjectAccess }, store, config }), store, config, operator);
  try {
    const pool = "/api/system/ax/worker-pools/scoped/pool/controlled-stop";
    const payload = { taskId: task.id, workerId: randomUUID(), workerPodUid: randomUUID(), actorId: randomUUID(), operationId: randomUUID(), executionId: "original" };
    const headers = { "x-fixture-write": "1" };
    expect((await app.inject({ method: "POST", url: pool, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: pool.replace("/pool/", "/other/"), headers, payload })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: pool, headers, payload })).statusCode).toBe(404);
    expect((await app.inject({ url: `${pool}/${randomUUID()}?taskId=${task.id}`, headers })).statusCode).toBe(404);
    expect(hasProjectAccess.mock.calls.map(call => call.slice(1))).toEqual([[41, DEVELOPER_ACCESS], [41, DEVELOPER_ACCESS]]);
    expect(query).not.toHaveBeenCalled();
    expect(substrate.listWorkers).not.toHaveBeenCalled();
    expect(adapter.terminate).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  } finally { await app.close(); }
});
