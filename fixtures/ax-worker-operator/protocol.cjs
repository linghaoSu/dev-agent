"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const dependency = createRequire("/app/packages/runner/package.json");
const grpc = dependency("@grpc/grpc-js");
const { loadSync } = dependency("@grpc/proto-loader");
const wire = loadSync("/app/packages/runner/src/ax/substrate-worker-pools.proto", { defaults: true, longs: String })["ateapi.Control"];
const workerUid = "40000000-0000-4000-8000-000000000001";
const podUid = "40000000-0000-4000-8000-000000000002";
const own = { metadata: { name: "own", uid: workerUid }, workerNamespace: "scoped", workerPool: "pool", workerPodUid: podUid, status: { state: 1 } };
const outside = { ...own, metadata: { ...own.metadata, name: "outside" }, workerNamespace: "other" };

function upstream() {
  const token = readFileSync("/fixtures-source/token", "utf8").trim();
  const source = new grpc.Server();
  let current = own;
  const read = makeResponse => (call, done) => {
    if (call.metadata.get("authorization")[0] !== `Bearer ${token}`) return done({ code: grpc.status.UNAUTHENTICATED });
    done(null, makeResponse(call.request));
  };
  source.addService(wire, {
    ListWorkers: read(() => ({ workers: [own, outside] })),
    GetWorker: read(({ worker }) => worker.name === "own" ? current : outside),
    ListWorkerActorAssignments: read(({ pageToken }) => {
      if (pageToken === "pod-replaced") current = { ...own, workerPodUid: "40000000-0000-4000-8000-000000000003" };
      return { actorAssignments: [
        { actor: { atespace: "ours", name: "synthetic-own" }, actorUid: "40000000-0000-4000-8000-000000000004" },
        { actor: { atespace: "theirs", name: "synthetic-foreign" }, actorUid: "40000000-0000-4000-8000-000000000005" },
      ] };
    }),
  });
  const tls = grpc.ServerCredentials.createSsl(null, [{ private_key: readFileSync("/fixtures-source/key.pem"),
    cert_chain: readFileSync("/fixtures-source/cert.pem") }], false);
  source.bindAsync("0.0.0.0:443", tls, error => { if (error) { console.error(error.message); process.exitCode = 1; } });
}

async function probe() {
  const Client = grpc.makeGenericClientConstructor(wire, "Probe");
  const token = readFileSync("/fixtures-probe/token", "utf8").trim();
  const trusted = new Client("relay.test:8443", grpc.credentials.createSsl(readFileSync("/fixtures-probe/ca.pem")));
  const untrusted = new Client("relay.test:8443", grpc.credentials.createSsl());
  const read = (client, method, input, bearer) => new Promise((resolve, reject) => {
    const metadata = new grpc.Metadata();
    if (bearer) metadata.set("authorization", `Bearer ${bearer}`);
    client[method](input, metadata, { deadline: new Date(Date.now() + 5_000) }, (error, value) => error ? reject(error) : resolve(value));
  });
  try {
    await new Promise((resolve, reject) => trusted.waitForReady(new Date(Date.now() + 20_000), error => error ? reject(error) : resolve()));
    const page = { pageSize: 20 };
    await assert.rejects(read(untrusted, "ListWorkers", page, token), { code: grpc.status.UNAVAILABLE });
    await assert.rejects(read(trusted, "ListWorkers", page), { code: grpc.status.UNAUTHENTICATED });
    const { workers } = await read(trusted, "ListWorkers", page, token);
    assert.deepEqual(workers.map(worker => worker.metadata.name), ["own"]);
    const input = { ...page, worker: { name: "own" }, expectedWorkerUid: workerUid, expectedWorkerPodUid: podUid };
    const { actorAssignments } = await read(trusted, "ListWorkerActorAssignments", input, token);
    assert.equal(actorAssignments[0].actor.name, "synthetic-own");
    assert.equal(actorAssignments[1].occupancyOnly, true);
    assert.equal(actorAssignments[1].actor, null);
    await assert.rejects(read(trusted, "GetWorker", { worker: { name: "own" } }, token), { code: grpc.status.UNIMPLEMENTED });
    await assert.rejects(read(trusted, "ListWorkerActorAssignments", { ...input, worker: { name: "outside" } }, token), { code: grpc.status.PERMISSION_DENIED });
    await assert.rejects(read(trusted, "ListWorkerActorAssignments", { ...input, pageToken: "pod-replaced" }, token), { code: grpc.status.UNAVAILABLE });
    console.log("Packaged operator relay verified TLS, separate credentials, read-only methods, pool scope, opaque foreign occupancy, and Pod replacement refusal");
  } finally {
    trusted.close();
    untrusted.close();
  }
}

if (process.argv[2] === "source") upstream();
else probe().catch(error => { console.error(error); process.exitCode = 1; });
