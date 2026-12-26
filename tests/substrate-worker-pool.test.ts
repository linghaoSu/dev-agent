import Fastify from "fastify";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { describe, expect, it, vi } from "vitest";
import { registerSubstrateWorkers } from "../apps/server/src/http/substrate-workers.ts";
import { REPORTER_ACCESS } from "../apps/server/src/http/route-access.ts";
import { workerPoolReader, workerPoolView, type NativeWorkers } from "../apps/server/src/runtime/substrate/worker-pool.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { createAxMtlsFixture } from "./helpers/ax-mtls-fixture.ts";

function fixture() {
  const atespace = "test";
  const pool = { name: "one", namespace: "infra", uid: crypto.randomUUID(), desiredReplicas: 1, readyReplicas: 1 };
  const worker = { name: "worker", uid: crypto.randomUUID(), podUid: crypto.randomUUID(), node: "node", state: "WORKER_STATE_ACTIVE",
    capacity: { cpuMillicores: 7500, memoryBytes: 10000, actors: 100 },
    allocated: { cpuMillicores: 3000, memoryBytes: 4000, actors: 2 },
    reserved: { cpuMillicores: 1610, memoryBytes: 1000, actors: 0 } };
  const snapshot = { atespace, pool, observedAt: new Date().toISOString(), workers: [worker] };
  const read = vi.fn(async () => snapshot);
  const runs = vi.fn(async () => ["aa", "bb"].map(id => ({ state: "running", runId: id, actorName: id, actorUid: id,
    taskId: id, sessionId: null, templateName: "standard", templateSpace: atespace, revision: 2, createdAt: new Date() })));
  const binding = { pod: worker.podUid, generation: 0, activation: "", claim: "hidden-claim" };
  const source = { read, runs, atespace, control: {
    getActor: async ({ name }: { name: string }) => ({ metadata: { uid: name, atespace, name },
      actorTemplate: { name: "standard", atespace }, status: { state: 2, lastAssignedGeneration: binding.generation,
        workerAssignment: { worker: { name: worker.name }, workerPodUid: binding.pod, workerPool: pool.name,
          workerNamespace: pool.namespace, actorActivationUid: binding.activation } } }),
    getActorTemplate: async () => ({ resources: { limits: { cpuMillicores: "1500", memoryBytes: "2000" } } }),
  }, store: { getTask: async (id: string) => ({ id, project: { id: id === "aa" ? 5 : 6 }, status: "RUNNING", runOwner: binding.claim }) },
  } as unknown as NativeWorkers;
  return { source, snapshot, binding, runs, read };
}

function pairedPools() {
  const { source, snapshot, binding, runs } = fixture();
  const first = { name: snapshot.pool.name, uid: snapshot.pool.uid, desired: 1, ready: 1 };
  const second = { ...first, name: "two", uid: crypto.randomUUID() };
  const a = { ...snapshot.workers[0]!, pool: first.name };
  const b = { ...a, pool: second.name, uid: crypto.randomUUID(), name: "second-worker", podUid: crypto.randomUUID() };
  const pool = { ...snapshot.pool, name: "one + two", uid: crypto.randomUUID(), desiredReplicas: 2, readyReplicas: 2 };
  const wire = { ...snapshot, pool, pools: [first, second], workers: [a, b] };
  source.read = async () => wire;
  const original = source.control.getActor;
  source.control.getActor = async (ref, signal) => {
    const actor = await original(ref, signal);
    if (ref.name === "bb" && actor) {
      actor.status.workerAssignment = {
        worker: { name: b.name, atespace: source.atespace }, workerPod: "second", workerPodUid: b.podUid,
        workerNamespace: snapshot.pool.namespace, workerPool: second.name,
      };
    }
    return actor;
  };
  return { source, wire, first, second, a, b, binding, runs };
}

describe("native WorkerPool", () => {
  it("requires each Worker to belong to exactly one observed pool in the shared namespace", async () => {
    const { source, wire, first, second, a, b, runs } = pairedPools();
    const inspect = (value: unknown) => workerPoolView({ ...source, read: async () => value }, async () => true);
    for (const invalid of [
      { ...wire, pools: [] },
      { ...wire, pools: [first] },
      { ...wire, pools: [first, { ...second, namespace: "other" }] },
      { ...wire, pools: [first, second, { ...first, uid: crypto.randomUUID() }] },
      { ...wire, pools: [first, { ...second, uid: first.uid }] },
      { ...wire, workers: [a, { ...b, uid: a.uid }] },
      { ...wire, workers: [a, { ...b, podUid: a.podUid }] },
      { ...wire, workers: [a, { ...b, pool: undefined }] },
      { ...wire, pools: undefined },
      // A display-only aggregate must never masquerade as a single native pool.
      { ...wire, pools: undefined, workers: [{ ...a, pool: undefined }] },
    ]) await expect(inspect(invalid)).rejects.toThrow();
    expect(runs).not.toHaveBeenCalled();

    const mismatched = await inspect({ ...wire, workers: [{ ...a, pool: second.name }, b] });
    expect(mismatched.workers[0]!.assignments).toEqual([]);
    expect(mismatched.workers[1]!.assignments.map(row => row.task.id)).toEqual(["bb"]);
    const wrongScope = await inspect({ ...wire, pool: { ...wire.pool, namespace: "other" } });
    expect(wrongScope.workers.flatMap(worker => worker.assignments)).toEqual([]);
    const get = source.control.getActor;
    source.control.getActor = async (ref, signal) => {
      const actor = await get(ref, signal);
      if (actor?.status.workerAssignment) actor.status.workerAssignment.workerPool = wire.pool.name;
      return actor;
    };
    expect((await inspect(wire)).workers.flatMap(worker => worker.assignments)).toEqual([]);
  });

  it("links both pools independently and revalidates pool and pod identities before stopping one assignment", async () => {
    const app = Fastify();
    const { source, wire, first, a, binding } = pairedPools();
    const cancel = vi.fn(async () => true);
    const createAuditEvent = vi.fn();
    let write = true;
    app.addHook("onRequest", async request => setOauthUser(request, { id: 1, username: "owner" } as AuthenticatedGitLabUser));
    registerSubstrateWorkers(app, {
      isSystemManager: () => true,
      hasProjectAccess: async (_request, id, level) => level === REPORTER_ACCESS || (write && id === 5),
    }, source, { gitlabUrl: "https://git.example.org", store: { closeSession: vi.fn(), createAuditEvent }, cancel });
    const url = "/api/system/substrate/worker-pool";
    const rows = async () => (await app.inject(url)).json().workers;
    const key = async () => (await rows())[0].assignments[0].stopKey;
    const stop = async (stopKey: string) => (await app.inject({ method: "POST", url: url + "/stop", payload: { stopKey } })).statusCode;
    try {
      const workers = await rows();
      expect(workers[0].assignments).toEqual([expect.objectContaining({ runId: "aa", stopKey: expect.any(String) })]);
      expect(workers[1].assignments).toEqual([expect.objectContaining({ runId: "bb" })]);
      expect(workers[1].assignments[0]).not.toHaveProperty("stopKey");
      const observed = await key();
      write = false;
      expect(await stop(observed)).toBe(409);
      write = true;
      first.uid = crypto.randomUUID();
      expect(await stop(observed)).toBe(409);
      const next = await key();
      wire.pool.uid = crypto.randomUUID();
      expect(await stop(next)).toBe(409);
      const rotated = await key();
      a.podUid = binding.pod = crypto.randomUUID();
      expect(await stop(rotated)).toBe(409);
      expect(cancel).not.toHaveBeenCalled();
      expect(await stop(await key())).toBe(202);
      expect(cancel).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledWith("aa", "hidden-claim");
      expect(createAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ taskId: "aa", result: "substrate_task_cancelled" }));
    } finally { await app.close(); }
  });

  it("reads only the pinned Control origin over authenticated HTTP/1.1, keeping the same freshness and fail-closed gates", async () => {
    const { file, close } = createAxMtlsFixture("localhost");
    const { source, snapshot, runs } = fixture();
    let status = 200;
    let body = JSON.stringify(snapshot);
    const seen: unknown[] = [];
    const server = createServer({
      ca: readFileSync(file("ca.crt")), cert: readFileSync(file("server.crt")), key: readFileSync(file("server.key")),
      requestCert: true, rejectUnauthorized: true, ALPNProtocols: ["h2", "http/1.1"],
    }, (req, res) => {
      const socket = req.socket as TLSSocket;
      seen.push({ method: req.method, path: req.url, host: req.headers.host, headers: Object.keys(req.headers).sort(),
        protocol: socket.alpnProtocol, authenticated: socket.authorized });
      if (status === 0) return;
      if (status === 302) res.setHeader("location", "/redirect");
      res.writeHead(status, { "content-type": "application/json" }).end(body);
    });
    const app = Fastify();
    try {
      server.listen(0);
      await once(server, "listening");
      const port = (server.address() as AddressInfo).port;
      const config = { address: "localhost:" + port, caFile: file("ca.crt"),
        certFile: file("client.crt"), keyFile: file("client.key") };
      const read = workerPoolReader(config)!;
      const remote = { ...source, read };
      registerSubstrateWorkers(app, { isSystemManager: () => true, hasProjectAccess: async () => true }, remote, {
        gitlabUrl: "https://git.example.org", store: { closeSession: vi.fn(), createAuditEvent: vi.fn() }, cancel: vi.fn(),
      });
      const url = "/api/system/substrate/worker-pool";
      const unavailable = async () => {
        const response = await app.inject(url);
        expect(response.statusCode).toBe(503);
        expect(response.json()).toEqual({ code: "SUBSTRATE_WORKERS_UNAVAILABLE" });
      };
      const current = await app.inject(url);
      expect(current.json().workers[0].assignments).toHaveLength(2);
      expect(seen).toEqual([{ method: "GET", path: "/internal/worker-pool", host: config.address, headers: ["connection", "host"],
        protocol: "http/1.1", authenticated: true }]);
      body = JSON.stringify({ ...snapshot, observedAt: new Date(0).toISOString() });
      expect((await app.inject(url)).json()).toMatchObject({ stale: true, workers: [{ assignments: [], available: null }] });
      expect(runs).toHaveBeenCalledOnce();
      body = JSON.stringify({ ...snapshot, atespace: "other" });
      await unavailable();
      body = "[]";
      await unavailable();
      body = " ".repeat(1024 * 1024) + JSON.stringify(snapshot);
      await unavailable();
      body = JSON.stringify(snapshot);
      for (status of [302, 401, 500, 0]) await unavailable();
      expect(seen).toHaveLength(9);
      for (const overrides of [
        { caFile: file("other-ca.crt") }, { keyFile: file("rogue.key"), certFile: file("rogue.crt") },
        { address: "127.0.0.1:" + port },
      ]) await expect(workerPoolReader({ ...config, ...overrides })!()).rejects.toThrow();
      expect(workerPoolReader({ address: config.address, certFile: config.certFile, keyFile: config.keyFile })).toBeUndefined();
      writeFileSync(file("worker-pool.json"), JSON.stringify(snapshot));
      await expect(workerPoolReader({ ...config, tokenFile: file("token") })!()).resolves.toEqual(snapshot);
      expect(seen).toHaveLength(9);
      status = 200;
      const gateway = { ...config, address: "127.0.0.1:" + port, authority: "localhost" };
      await expect(workerPoolReader(gateway)!()).resolves.toEqual(snapshot);
      expect(seen.at(-1)).toMatchObject({ host: "localhost", authenticated: true, protocol: "http/1.1" });
      await expect(workerPoolReader({ ...gateway, authority: "other.example.invalid" })!()).rejects.toThrow();
    } finally {
      await app.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      close();
    }
  }, 30_000);

  it("accounts for multiple Actors on one Worker, including anonymous capacity, and fails closed on stale observations", async () => {
    const { source, snapshot, runs } = fixture();
    const result = await workerPoolView(source, async id => id === 5);
    expect(result.workers[0]?.available).toEqual({ cpuMillicores: 2890, memoryBytes: 5000, actors: 98 });
    expect(result.workers[0]?.assignments).toHaveLength(1);
    expect(result.workers[0]?.assignments[0]).toMatchObject({ task: { id: "aa" }, request: { cpuMillicores: 1500 } });
    expect(JSON.stringify(result)).not.toContain("hidden-claim");
    snapshot.observedAt = new Date(0).toISOString();
    const stale = await workerPoolView(source, async () => true);
    expect(stale.stale).toBe(true);
    expect(stale.workers[0]).toMatchObject({ assignments: [], available: null });
    expect(runs).toHaveBeenCalledOnce();
  });

  it("estimates each matching template separately, including CPU, memory, reserved resources and object limits", async () => {
    const { source, snapshot } = fixture();
    const worker = snapshot.workers[0]!;
    const workerSelector = { role: "native" };
    source.templates = {
      review: { workerSelector, resources: { cpuMillicores: 1500, memoryBytes: 2000 } },
      index: { workerSelector, resources: { cpuMillicores: 250, memoryBytes: 2300 } },
      session: { workerSelector: { role: "dedicated" }, resources: { cpuMillicores: 250, memoryBytes: 2000 } },
    };
    const view = async () => (await workerPoolView(source, async () => true)).workers[0]!;
    const slots = async () => (await view()).templates.map(row => row.slots);
    expect(await slots()).toEqual([null, null, null]);
    Object.assign(worker, { labels: { ...workerSelector, rack: "internal-label" } });
    expect(await slots()).toEqual([1, 2, 0]);
    expect(JSON.stringify(await view())).not.toContain("internal-label");
    worker.reserved.actors = 97;
    expect(await slots()).toEqual([1, 1, 0]);
    worker.allocated.cpuMillicores = 5890;
    expect(await slots()).toEqual([0, 0, 0]);
    worker.allocated.cpuMillicores = 2999;
    expect(await slots()).toEqual([null, null, null]);
    worker.allocated.cpuMillicores = 3000;
    worker.state = "WORKER_STATE_DRAINING";
    expect(await slots()).toEqual([null, null, null]);
    worker.state = "WORKER_STATE_ACTIVE";
    snapshot.observedAt = new Date(0).toISOString();
    expect(await slots()).toEqual([null, null, null]);
  });

  it("requires an administrator, live project access and the exact observed assignment before cancelling", async () => {
    const app = Fastify();
    const { source, binding, read } = fixture();
    let manager = false;
    let project = true;
    const cancel = vi.fn(async () => true);
    app.addHook("onRequest", async request => setOauthUser(request, { id: 1, username: "owner" } as AuthenticatedGitLabUser));
    registerSubstrateWorkers(app, { isSystemManager: () => manager, hasProjectAccess: async () => project }, source, {
      gitlabUrl: "https://git.example.org", store: { closeSession: vi.fn(), createAuditEvent: vi.fn() }, cancel,
    });
    const url = "/api/system/substrate/worker-pool";
    const stop = (stopKey: string) => app.inject({ method: "POST", url: url + "/stop", payload: { stopKey } });
    try {
      expect((await app.inject(url)).statusCode).toBe(403);
      expect((await stop("a".repeat(64))).statusCode).toBe(403);
      expect(read).not.toHaveBeenCalled();
      manager = true;
      const rows = (await app.inject(url)).json().workers[0].assignments;
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ generation: 0, stopKey: expect.stringMatching(/^[a-f0-9]{64}$/) });
      const key = rows[0].stopKey;
      project = false;
      expect((await stop(key)).statusCode).toBe(409);
      project = true;
      binding.generation++;
      expect((await stop(key)).statusCode).toBe(409);
      binding.generation--;
      binding.activation = crypto.randomUUID();
      const observed = (await app.inject(url)).json().workers[0].assignments[0].stopKey;
      binding.activation = crypto.randomUUID();
      expect((await stop(observed)).statusCode).toBe(409);
      binding.activation = "";
      binding.claim = "new-owner";
      expect((await stop(key)).statusCode).toBe(409);
      expect(cancel).not.toHaveBeenCalled();
      const fresh = (await app.inject(url)).json().workers[0].assignments[0].stopKey;
      expect((await stop(fresh)).statusCode).toBe(202);
      expect(cancel).toHaveBeenCalledWith("aa", "new-owner");
    } finally { await app.close(); }
  });
});
