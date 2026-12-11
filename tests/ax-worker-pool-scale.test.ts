import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { registerAxWorkerPoolScaleRoute, type RecordWorkerPoolScale } from "../apps/server/src/http/ax-worker-pool-scale.ts";
import type { KubernetesScaleTransport } from "../apps/server/src/runtime/ax/worker-pool-scale.ts";

const poolUid = "40000000-0000-4000-8000-000000000005";
const endpoint = "/api/system/ax/worker-pools/scoped/pool/scale";
const current = { metadata: { namespace: "scoped", name: "pool", uid: poolUid, resourceVersion: "101" }, spec: { replicas: 3 } };

function fixture() {
  const ordered: string[] = [];
  const audit = vi.fn<RecordWorkerPoolScale>(async (_request, _scope, result) => { ordered.push(result); });
  const transport = vi.fn<KubernetesScaleTransport>(async ({ body }) => {
    ordered.push(body ? "PUT" : "GET");
    return { status: 200, body: body ? { metadata: { ...current.metadata, resourceVersion: "102" }, spec: { replicas: 4 } } : current };
  });
  const app = Fastify();
  registerAxWorkerPoolScaleRoute(app, { isSystemManager: req => req.headers["x-fixture"] === "manager" }, audit,
    { maxReplicas: new Map([["scoped/pool", 8]]), transport });
  const send = (targetReplicas: number, scaleResourceVersion = "101", url = endpoint, authorized = true) => app.inject({
    method: "PUT", url, headers: authorized ? { "x-fixture": "manager" } : {}, payload: { poolUid, scaleResourceVersion, targetReplicas },
  });
  return { app, send, audit, transport, ordered };
}

it("writes only the configured pool's Scale with a resource-version precondition and audits intent before mutation", async () => {
  const f = fixture();
  try {
    const response = await f.send(4);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ state: "accepted", desiredReplicas: 4, scaleResourceVersion: "102", operationId: expect.any(String) });
    expect(f.ordered).toEqual(["GET", "requested", "PUT", "accepted"]);
    expect(f.transport.mock.calls[1]?.[0]).toMatchObject({ path: "/apis/ate.dev/v1alpha1/namespaces/scoped/workerpools/pool/scale",
      body: { apiVersion: "autoscaling/v1", metadata: { uid: poolUid, resourceVersion: "101" }, spec: { replicas: 4 } } });
    expect(f.audit.mock.calls[0]?.[1]).toMatchObject({ currentReplicas: 3, targetReplicas: 4 });
    expect(f.audit.mock.calls[0]?.[1].operationId).toBe(f.audit.mock.calls[1]?.[1].operationId);
    expect(response.json().operationId).toBe(f.audit.mock.calls[0]?.[1].operationId);
  } finally { await f.app.close(); }
});

it("returns an operation reference when Kubernetes accepted but the audit result write failed", async () => {
  const f = fixture();
  try {
    f.audit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("synthetic unavailable audit result"));
    const response = await f.send(4);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ state: "accepted", operationId: f.audit.mock.calls[0]?.[1].operationId });
  } finally { await f.app.close(); }
});

it("refuses other pools, stale revisions, and scale-down requests without mutating upstream", async () => {
  const f = fixture();
  try {
    expect((await f.send(4, "101", endpoint, false)).statusCode).toBe(403);
    expect((await f.send(4, "101", endpoint.replace("scoped", "other"))).statusCode).toBe(404);
    expect((await f.send(9)).statusCode).toBe(400);
    expect((await f.send(4, "99")).json()).toMatchObject({ code: "AX_WORKER_POOL_CHANGED" });
    expect((await f.send(2)).json()).toMatchObject({ code: "AX_WORKER_POOL_SHRINK_UNAVAILABLE" });
    expect((await f.send(3)).json()).toMatchObject({ state: "unchanged" });
    expect(f.ordered).toEqual(["GET", "GET", "GET"]);
    expect(f.audit).not.toHaveBeenCalled();
  } finally { await f.app.close(); }
});

it("reports an update conflict and prevents the write when the intent cannot be saved", async () => {
  const f = fixture();
  try {
    f.transport.mockResolvedValueOnce({ status: 200, body: current }).mockResolvedValueOnce({ status: 409, body: null });
    expect((await f.send(4)).statusCode).toBe(409);
    expect(f.audit.mock.calls.map(call => call[2])).toEqual(["requested", "conflict"]);
    f.transport.mockClear();
    f.audit.mockRejectedValueOnce(new Error("synthetic unavailable audit"));
    const unresolved = await f.send(4);
    expect(unresolved.statusCode).toBe(503);
    expect(unresolved.json()).toEqual({ code: "AX_WORKER_POOL_SCALE_UNCONFIRMED" });
    expect(f.transport.mock.calls).toHaveLength(1);
  } finally { await f.app.close(); }
});
