import * as grpc from "@grpc/grpc-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AxClient, loadAxServiceDefinition, type AxBackendStopIdentity, type AxTask } from "../packages/runner/src/ax/client.ts";

const ref = { atespace: "ci-agent", name: "task-one" };
const identity: AxBackendStopIdentity = { operationId: "a3b8970c-cfa3-4920-ba0c-ecfaf66338b5",
  actorUid: "11111111-1111-4111-8111-111111111111", workerUid: "22222222-2222-4222-8222-222222222222",
  workerPodUid: "33333333-3333-4333-8333-333333333333", actorTemplateUid: "44444444-4444-4444-8444-444444444444" };
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

async function fixture(stop?: grpc.handleUnaryCall<any, any>, retire?: grpc.handleUnaryCall<any, any>) {
  let task: AxTask | undefined;
  const deleted = vi.fn(), read = vi.fn();
  const server = new grpc.Server();
  server.addService(loadAxServiceDefinition(), {
    ...(stop ? { StopTaskBackend: stop } : {}),
    ...(retire ? { RetireStoppedTask: retire } : {}),
    GetTask(_call: grpc.ServerUnaryCall<any, any>, done: grpc.sendUnaryData<any>) {
      read(); done(task ? null : { code: grpc.status.NOT_FOUND }, task);
    },
    DeleteTask(_call: grpc.ServerUnaryCall<any, any>, done: grpc.sendUnaryData<any>) { deleted(); task = undefined; done(null, {}); },
  });
  const port = await new Promise<number>((resolve, reject) => server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(),
    (error, port) => error ? reject(error) : resolve(port)));
  const client = new AxClient({ address: `127.0.0.1:${port}`, insecure: true, rpcTimeoutMs: 1000 });
  cleanups.push(() => { client.close(); server.forceShutdown(); });
  return { client, deleted, read, setTask: (status: AxTask["status"]) => {
    task = { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref, spec: { image: "test", command: ["test"] }, status };
  } };
}

describe("strict backend stop wire boundary", () => {
  const stopFields = ["operationId", "actorUid", "workerUid", "workerPodUid", "actorTemplateUid"] as const;
  it.each(stopFields)("rejects invalid %s before sending any strict RPC", async field => {
    const stop = vi.fn(), retire = vi.fn();
    const h = await fixture(stop, retire);
    for (const value of ["stop-once", "00000000-0000-0000-0000-000000000000"]) {
      const invalid = { ...identity, [field]: value };
      await expect(h.client.stopTaskBackend(ref, invalid)).rejects.toThrow("Invalid AX backend stop identity");
      await expect(h.client.retireStoppedTask(ref, invalid)).rejects.toThrow("Invalid AX backend stop identity");
      await expect(h.client.readBackendStopReceipt(ref, invalid)).rejects.toThrow("Invalid AX backend stop identity");
    }
    expect(stop).not.toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
    expect(h.deleted).not.toHaveBeenCalled();
  });

  it("keeps a valid uppercase UUID unchanged on the wire and in its exact receipt", async () => {
    const upper = { ...identity, operationId: identity.operationId.toUpperCase() };
    const h = await fixture((call, done) => {
      expect(call.request.strictStop).toEqual(upper);
      done(null, { strictStop: { identity: upper, completed: true } });
    });
    expect(await h.client.stopTaskBackend(ref, upper)).toEqual({ identity: upper, completed: true });
  });

  it("refuses a legacy server without calling its ordinary DeleteTask", async () => {
    const h = await fixture();
    await expect(h.client.stopTaskBackend(ref, identity)).rejects.toThrow("AX backend stop receipt is unconfirmed");
    expect(h.deleted).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
  });

  it("accepts only an exact whole-backend receipt and reconciles a lost ACK using reads", async () => {
    const stop = vi.fn((call: grpc.ServerUnaryCall<any, any>, done: grpc.sendUnaryData<any>) => {
      expect(call.request).toEqual({ ...ref, strictStop: identity });
      h.setTask({ phase: "Terminating", strictStop: { identity, completed: true } });
      done({ code: grpc.status.UNAVAILABLE, details: "synthetic-private-detail" });
    });
    const h = await fixture(stop);
    await expect(h.client.stopTaskBackend(ref, identity)).rejects.toThrow(/^AX backend stop receipt is unconfirmed$/);
    expect(await h.client.readBackendStopReceipt(ref, identity)).toEqual({ identity, completed: true });
    expect(await h.client.readBackendStopReceipt(ref, identity)).toEqual({ identity, completed: true });
    expect(stop).toHaveBeenCalledOnce();
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.deleted).not.toHaveBeenCalled();
  });

  it.each([undefined, { identity, completed: false }, { identity: { ...identity, workerPodUid: identity.actorUid }, completed: true }])(
    "rejects absent, incomplete and replaced-Worker ACKs", async strictStop => {
      const stop = vi.fn((_call: grpc.ServerUnaryCall<any, any>, done: grpc.sendUnaryData<any>) => done(null, { strictStop }));
      const h = await fixture(stop);
      await expect(h.client.stopTaskBackend(ref, identity)).rejects.toThrow("unconfirmed");
      expect(stop).toHaveBeenCalledOnce();
      expect(h.read).not.toHaveBeenCalled();
      expect(h.deleted).not.toHaveBeenCalled();
    });

  it("requires the saved Terminating operation for a positive read receipt", async () => {
    const h = await fixture();
    expect(await h.client.readBackendStopReceipt(ref, identity)).toBeUndefined();
    h.setTask({ phase: "Terminating", strictStop: { identity, completed: false } });
    expect(await h.client.readBackendStopReceipt(ref, identity)).toBeUndefined();
    h.setTask({ phase: "Running", strictStop: { identity, completed: true } });
    await expect(h.client.readBackendStopReceipt(ref, identity)).rejects.toThrow("identity changed");
    expect(h.deleted).not.toHaveBeenCalled();
  });

  it("round-trips a confirmed strict reply without a follow-up delete", async () => {
    const h = await fixture((_call, done) => done(null, { strictStop: { identity, completed: true } }));
    expect(await h.client.stopTaskBackend(ref, identity)).toEqual({ identity, completed: true });
    expect(h.deleted).not.toHaveBeenCalled();
  });

  it("refuses legacy retirement without deleting a replacement Task", async () => {
    const h = await fixture();
    await expect(h.client.retireStoppedTask(ref, identity)).rejects.toThrow("receipt is unconfirmed");
    expect(h.deleted).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
  });

  it("binds retirement to the original stopped operation and requires its exact positive reply", async () => {
    const retire = vi.fn((call: grpc.ServerUnaryCall<any, any>, done: grpc.sendUnaryData<any>) => {
      expect(call.request).toEqual({ ...ref, strictStop: identity });
      done(null, { strictStop: { identity, completed: true } });
    });
    const h = await fixture(undefined, retire);
    expect(await h.client.retireStoppedTask(ref, identity)).toEqual({ identity, completed: true });
    retire.mockImplementation((_call, done) => done(null, { strictStop: { identity: { ...identity, actorUid: identity.workerUid }, completed: true } }));
    await expect(h.client.retireStoppedTask(ref, identity)).rejects.toThrow("receipt is unconfirmed");
    expect(h.deleted).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
  });
});
