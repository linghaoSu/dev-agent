import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import Fastify from "fastify";
import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { registerAxWorkerPoolRoutes } from "../apps/server/src/http/ax-worker-pools.ts";
import { taskControlHash } from "../apps/server/src/task-control.ts";
import { getKubernetesWorkerPool } from "../apps/server/src/runtime/ax/kubernetes-worker-pools.ts";
import { readAxWorkerPoolSnapshot } from "../apps/server/src/runtime/ax/worker-pool-snapshot.ts";
import { findAxWorkerTaskLinks } from "../apps/server/src/runtime/ax/worker-pool-task-links.ts";
import { SubstrateWorkerPoolReader, type WorkerActorAssignment } from "../packages/runner/src/ax/substrate-worker-pools.ts";

const uid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;

describe("AX WorkerPool snapshots", () => {
  it("reads every page and uses persisted assignment time within the configured namespace, pool, and tenant", async () => {
    const server = new grpc.Server();
    const definition = loadSync(fileURLToPath(new URL("../packages/runner/src/ax/substrate-worker-pools.proto", import.meta.url)))
      ["ateapi.Control"] as grpc.ServiceDefinition;
    const worker = (name: string, id: number, state: number, namespace = "ops") => ({ metadata: { name, uid: uid(id) },
      workerNamespace: namespace, workerPool: "reference", workerPodUid: uid(id + 10), status: { state } });
    const own = { actor: { atespace: "dev-agent", name: "synthetic" }, actorUid: uid(31),
      metadata: { createTime: { seconds: 1770000000, nanos: 123000000 } } };
    const other = { actor: { atespace: "another-tenant", name: "private" }, actorUid: uid(32) };
    const readWorkers: string[] = [];
    const readAssignments: string[] = [];
    server.addService(definition, {
      ListWorkers(call: grpc.ServerUnaryCall<{ pageToken?: string }, unknown>, done: grpc.sendUnaryData<unknown>) {
        const page = call.request.pageToken ?? "";
        readWorkers.push(page);
        done(null, page ? { workers: [worker("draining", 4, 2), worker("available", 6, 1)] } : {
          workers: [worker("busy", 2, 1), worker("foreign", 3, 1, "outside")], nextPageToken: "next-workers",
        });
      },
      ListWorkerActorAssignments(call: grpc.ServerUnaryCall<{ worker: { name: string }; pageToken?: string }, unknown>, done: grpc.sendUnaryData<unknown>) {
        const { worker, pageToken } = call.request;
        readAssignments.push(`${worker.name}/${pageToken ?? ""}`);
        done(null, worker.name !== "busy" ? {} : pageToken ? { actorAssignments: [other] } : {
          actorAssignments: [own], nextPageToken: "next-assignments",
        });
      },
    });
    const port = await new Promise<number>((resolve, reject) => server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(),
      (error, value) => error ? reject(error) : resolve(value)));
    const substrate = new SubstrateWorkerPoolReader(`127.0.0.1:${port}`, grpc.credentials.createInsecure(), () => new grpc.Metadata());
    const readResource = vi.fn(async () => ({ metadata: { namespace: "ops", name: "reference", uid: uid(1) },
      spec: { replicas: 4 }, status: { readyReplicas: 3 } }));
    const findTasks = vi.fn(async (_assignments: WorkerActorAssignment[], _signal: AbortSignal) =>
      new Map([[uid(31), { id: "task-1", projectId: 42, mergeRequestIid: 8 }]]));
    try {
      const result = await readAxWorkerPoolSnapshot({ pools: [{ namespace: "ops", name: "reference" }], atespace: "dev-agent", substrate,
        getPool: (ref, signal) => getKubernetesWorkerPool(readResource, ref, signal), findTasks });
      expect(readWorkers).toEqual(["", "next-workers"]);
      expect(readAssignments.sort()).toEqual(["available/", "busy/", "busy/next-assignments", "draining/"]);
      expect(readResource).toHaveBeenCalledWith("/apis/ate.dev/v1alpha1/namespaces/ops/workerpools/reference", expect.any(AbortSignal));
      expect(findTasks.mock.calls[0]?.[0]).toEqual([expect.objectContaining({ actorUid: uid(31) })]);
      expect(result.pools[0]).toMatchObject({ desiredReplicas: 4, registeredWorkers: 3, readyReplicas: 3, schedulableWorkers: 2, freeWorkers: 1, occupiedWorkers: 1,
        workers: [
          { name: "busy", assignmentCount: 2, available: false, assignments: [{ actorId: uid(31),
            createdAt: new Date(1770000000123).toISOString(), task: { id: "task-1", projectId: 42, mergeRequestIid: 8 } }] },
          { name: "draining", state: "draining", ready: false, available: false }, { name: "available", available: true },
        ], capabilities: { scale: false, stop: false },
      });
      expect(JSON.stringify(result)).not.toContain(uid(32));
    } finally {
      substrate.close();
      server.forceShutdown();
    }
  });

  it("links an exact visible pinned Actor and suppresses ambiguous, private, inaccessible and changed Actors", async () => {
    const row = (projectId: number) => {
      const id = `task-${projectId}`;
      const sandboxName = `ci-agent-${createHash("sha256").update(id).digest("hex").slice(0, 40)}`;
      return { id, projectId, mergeRequestIid: 8, privateReviewQuestion: projectId === 2, sandboxName, sandboxAtespace: "dev-agent",
        payload: { runnerSandbox: { version: 1, backend: "ax", name: sandboxName, atespace: "dev-agent", image: "fixture",
          pinnedTemplate: { name: "fixture", uid: uid(10) }, pinnedActorUid: uid(projectId) } } };
    };
    const rows = [row(1), row(2), row(3), row(4), row(5)];
    const queryRaw = vi.fn(async () => [...rows, row(5)]);
    const matches = await findAxWorkerTaskLinks({
      db: { $queryRaw: queryRaw as unknown as PrismaClient["$queryRaw"] }, client: { getTask: async () => undefined },
      assignments: rows.map(({ projectId, sandboxName }) => ({ actorUid: uid(projectId === 4 ? 40 : projectId),
        actor: { atespace: "dev-agent", name: sandboxName } })),
      canReadProject: async projectId => projectId !== 3, signal: new AbortController().signal,
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect([...matches]).toEqual([[uid(1), { id: "task-1", projectId: 1, mergeRequestIid: 8 }], [uid(3), "hidden"]]);
  });

  it("links a controlled-only receipt, rejects contradictory saved routes, and keeps identical names in different Atespaces separate", async () => {
    const hash = "a".repeat(64);
    const projectId = 42;
    const id = "fixture-controlled";
    const name = `ci-agent-${createHash("sha256").update(id).digest("hex").slice(0, 40)}`;
    const atespace = "dev-agent";
    const ref = { name, atespace };
    const manifest = { version: 1, backend: "ax", platform: "linux", arch: "amd64",
      executables: { codex: { path: "/pnpm/global/5/vendor/x86_64-unknown-linux-musl/codex/codex", sha256: hash },
        node: { path: "/usr/local/bin/node", sha256: hash }, guest: { path: "/usr/local/bin/ax-task-runner", sha256: hash } },
      helpers: { bridgeModuleHash: hash, censusModuleHash: hash, environmentModuleHash: hash, executeModuleHash: hash } };
    const common = { version: 1, taskId: id, ref, image: `synthetic@sha256:${hash}`,
      anchorCommand: ["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"], creationNonce: uid(19) };
    const body = { creation: { actorUid: uid(20) }, manifest, manifestHash: hash };
    const controlled = { ...common, backend: "ax", kind: "dedicated-task-guest", state: "ready", receipt: { ...body, hash: taskControlHash({ ...common, ...body }) } };
    const record = { id, projectId, mergeRequestIid: 9, privateReviewQuestion: false, sandboxName: name, sandboxAtespace: atespace };
    const onlyControlled = { ...record, payload: { runnerControlledBackend: controlled } };
    const conflict = { ...record, payload: { runnerControlledBackend: controlled,
      runnerSandbox: { version: 1, backend: "ax", name, atespace: "other-tenant", image: common.image } } };
    const queryRaw = vi.fn().mockResolvedValueOnce([onlyControlled, { ...record, sandboxAtespace: "other-tenant", payload: {} }])
      .mockResolvedValueOnce([conflict]);
    const read = () => findAxWorkerTaskLinks({ db: { $queryRaw: queryRaw as unknown as PrismaClient["$queryRaw"] },
      client: { getTask: async () => undefined }, assignments: [{ actor: ref, actorUid: uid(20) }],
      canReadProject: async () => true, signal: new AbortController().signal });
    expect([...(await read())]).toEqual([[uid(20), { id, projectId, mergeRequestIid: 9 }]]);
    expect((await read()).size).toBe(0);
  });

  it.each([[undefined, null], [{ selector: "ate.dev/worker-pool=another" }, null], [{ selector: "ate.dev/worker-pool=reference" }, 0]])(
    "interprets omitted Kubernetes readiness according to the controller's status %j", async (status, readyReplicas) => {
    const read = async () => ({ metadata: { namespace: "ops", name: "reference", uid: uid(1) }, spec: { replicas: 0 }, status });
    expect(await getKubernetesWorkerPool(read, { namespace: "ops", name: "reference" }, new AbortController().signal))
      .toMatchObject({ desiredReplicas: 0, readyReplicas });
  });

  it("returns 403 before trying to read and 503 for an unavailable operator source", async () => {
    const app = Fastify();
    registerAxWorkerPoolRoutes(app, { isSystemManager: request => request.headers["x-fixture"] === "manager", hasProjectAccess: async () => false });
    try {
      expect((await app.inject("/api/system/ax/worker-pools")).statusCode).toBe(403);
      const response = await app.inject({ url: "/api/system/ax/worker-pools", headers: { "x-fixture": "manager" } });
      expect(response.statusCode).toBe(503);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toMatchObject({ code: "AX_WORKER_POOLS_UNAVAILABLE" });
    } finally {
      await app.close();
    }
  });
});
