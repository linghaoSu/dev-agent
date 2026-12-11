import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import * as grpc from "@grpc/grpc-js";
import { expect, it, vi } from "vitest";

const { createWorkerOperatorHandlers } = createRequire(import.meta.url)("../scripts/ax-worker-operator-reader.cjs");
const uid = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, "0")}`;

it("limits the operator relay to allowed pools, filters other tenants, and rechecks the exact Pod and Worker", async () => {
  const worker = { metadata: { name: "worker", uid: uid(1) }, workerPodUid: uid(2), workerNamespace: "ops", workerPool: "pool" };
  const outside = { ...worker, workerNamespace: "other" };
  let hostingWorker = worker;
  let afterRead = worker;
  let reads = 0;
  type Reply = (error: unknown, data?: unknown) => void;
  const cancel = { cancel: vi.fn() };
  const upstream = {
    ListWorkers: vi.fn((_input, _metadata, _options, reply: Reply) => {
      reply(null, { workers: [worker, outside], nextPageToken: "next" });
      return cancel;
    }),
    GetWorker: vi.fn((_input, _metadata, _options, reply: Reply) => {
      reply(null, reads++ % 2 === 0 ? hostingWorker : afterRead);
      return cancel;
    }),
    ListWorkerActorAssignments: vi.fn((_input, _metadata, _options, reply: Reply) => {
      reply(null, { actorAssignments: [
        { actor: { atespace: "ours", name: "business" }, actorUid: uid(3) },
        { actor: { atespace: "theirs", name: "foreign" }, actorUid: uid(4) },
      ] });
      return cancel;
    }),
  };
  const handlers = createWorkerOperatorHandlers({ grpc, atespace: "ours", pools: new Set(["ops/pool"]),
    authorized: Boolean, getMetadata: () => new grpc.Metadata(), upstream });
  const call = (method: string, request: object, authorized = true) => new Promise((resolve, reject) => {
    handlers[method](Object.assign(new EventEmitter(), { metadata: authorized, request }),
      (error: unknown, result: unknown) => error ? reject(error) : resolve(result));
  });
  const page = { pageSize: 40 };
  await expect(call("ListWorkers", page, false)).rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED });
  await expect(call("ListWorkers", { pageSize: 101 })).rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT });
  expect(upstream.ListWorkers).not.toHaveBeenCalled();
  await expect(call("ListWorkers", page)).resolves.toEqual({ workers: [worker], nextPageToken: "next" });
  const assignment = { ...page, worker: { name: "worker" }, expectedWorkerUid: uid(1), expectedWorkerPodUid: uid(2) };
  await expect(call("ListWorkerActorAssignments", assignment)).resolves.toEqual({ actorAssignments: [
    { actor: { atespace: "ours", name: "business" }, actorUid: uid(3) }, { occupancyOnly: true },
  ] });
  afterRead = { ...worker, workerPodUid: uid(9) };
  await expect(call("ListWorkerActorAssignments", assignment)).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE });
  hostingWorker = outside;
  await expect(call("ListWorkerActorAssignments", assignment)).rejects.toMatchObject({ code: grpc.status.PERMISSION_DENIED });
  expect(upstream.ListWorkerActorAssignments).toHaveBeenCalledTimes(2);
  expect(handlers).not.toHaveProperty("GetWorker");
});
