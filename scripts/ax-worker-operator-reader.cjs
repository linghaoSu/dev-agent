"use strict";

const { timingSafeEqual } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");

const uid = value => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
  && value !== "00000000-0000-0000-0000-000000000000";
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const poolName = value => typeof value === "string" && value.length <= 253 && value.split(".").every(part => label.test(part));

function createWorkerOperatorHandlers({ grpc, atespace, pools, authorized, getMetadata, upstream }) {
  const unavailable = { code: grpc.status.UNAVAILABLE, message: "AX WorkerPool read incomplete" };
  const denied = { code: grpc.status.PERMISSION_DENIED, message: "Worker outside operator scope" };
  const inScope = worker => pools.has(`${worker?.workerNamespace}/${worker?.workerPool}`);

  function handler(read) {
    return (call, callback) => {
      if (!authorized(call.metadata)) return callback({ code: grpc.status.UNAUTHENTICATED, message: "Operator credential required" });
      const { pageToken = "", pageSize } = call.request;
      if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100 || typeof pageToken !== "string" || pageToken.length > 256) {
        return callback({ code: grpc.status.INVALID_ARGUMENT, message: "Invalid Worker page" });
      }
      const deadline = new Date(Date.now() + 4_000);
      let pending;
      const cancel = () => pending?.cancel();
      call.once("cancelled", cancel);
      const rpc = (method, input) => new Promise((resolve, reject) => {
        if (call.cancelled) { reject(unavailable); return; }
        pending = upstream[method](input, getMetadata(), { deadline }, (error, result) => error ? reject(error) : resolve(result));
      });
      read(call.request, { pageToken, pageSize }, rpc).then(
        value => { if (!call.cancelled) callback(null, value); },
        error => { if (!call.cancelled) callback(error === denied ? denied : unavailable); },
      ).finally(() => call.removeListener("cancelled", cancel));
    };
  }

  return {
    ListWorkers: handler(async (_request, page, rpc) => {
      const { workers, nextPageToken } = await rpc("ListWorkers", page);
      return { workers: workers.filter(inScope), nextPageToken };
    }),

    ListWorkerActorAssignments: handler(async (request, page, rpc) => {
      const { worker, expectedWorkerUid, expectedWorkerPodUid } = request;
      if (worker?.atespace || !label.test(worker?.name ?? "") || !uid(expectedWorkerUid) || !uid(expectedWorkerPodUid)) throw denied;
      const ref = { worker: { name: worker.name } };
      const before = await rpc("GetWorker", ref);
      if (!inScope(before)) throw denied;
      const matches = observed => inScope(observed) && observed.metadata?.name === worker.name && observed.metadata.uid === expectedWorkerUid
        && observed.workerPodUid === expectedWorkerPodUid && observed.workerNamespace === before.workerNamespace && observed.workerPool === before.workerPool;
      if (!matches(before)) throw unavailable;
      const { actorAssignments, nextPageToken } = await rpc("ListWorkerActorAssignments", { ...ref, ...page });
      if (!matches(await rpc("GetWorker", ref))) throw unavailable;
      return { actorAssignments: actorAssignments.map(item => item.actor?.atespace === atespace ? item : { occupancyOnly: true }), nextPageToken };
    }),
  };
}

function main() {
  const runnerRequire = createRequire("/app/packages/runner/package.json");
  const grpc = runnerRequire("@grpc/grpc-js");
  const { loadSync } = runnerRequire("@grpc/proto-loader");
  const { atespace, pools: configuredPools } = JSON.parse(readFileSync("/run/operator-scope/config.json", "utf8"));
  if (!label.test(atespace ?? "") || !Array.isArray(configuredPools) || !configuredPools.length || configuredPools.length > 12 ||
      configuredPools.some(pool => !label.test(pool?.namespace ?? "") || !poolName(pool?.name))) throw new Error("Invalid AX Worker operator scope");
  const pools = new Set(configuredPools.map(pool => `${pool.namespace}/${pool.name}`));
  const ca = readFileSync("/run/operator-tls/upstream-ca.pem");
  const token = Buffer.from(readFileSync("/run/operator-client/token", "utf8").trim());
  if (token.length < 32 || token.length > 256) throw new Error("Invalid AX Worker operator reader credential");
  const schema = loadSync("/app/packages/runner/src/ax/substrate-worker-pools.proto", { defaults: true, longs: String });
  const control = schema["ateapi.Control"];
  const Upstream = grpc.makeGenericClientConstructor(control, "WorkerOperatorUpstream");
  const upstream = new Upstream("api.ate-system.svc:443", grpc.credentials.createSsl(ca));
  const { ListWorkers, ListWorkerActorAssignments } = control;
  const server = new grpc.Server({ "grpc.max_receive_message_length": 16_384, "grpc.max_send_message_length": 4 * 1024 * 1024 });

  function authorized(metadata) {
    const [value, extra] = metadata.get("authorization");
    if (extra !== undefined || typeof value !== "string" || !value.startsWith("Bearer ")) return false;
    const provided = Buffer.from(value.slice(7));
    return provided.length === token.length && timingSafeEqual(provided, token);
  }

  function getMetadata() {
    const bearer = readFileSync("/run/operator-upstream/token", "utf8").trim();
    if (!bearer || Buffer.byteLength(bearer) > 32_768 || /[\x00-\x20\x7f]/.test(bearer)) throw new Error("Invalid AX Worker operator upstream credential");
    const metadata = new grpc.Metadata();
    metadata.set("authorization", `Bearer ${bearer}`);
    return metadata;
  }

  server.addService({ ListWorkers, ListWorkerActorAssignments }, createWorkerOperatorHandlers({ grpc, pools, atespace, authorized, getMetadata, upstream }));
  const bundle = "/run/operator-tls/identity.pem";
  const identity = new grpc.experimental.FileWatcherCertificateProvider({ certificateFile: bundle, privateKeyFile: bundle, refreshIntervalMs: 30_000 });
  const tls = grpc.experimental.createCertificateProviderServerCredentials(identity, null, false);
  server.bindAsync("0.0.0.0:8443", tls, error => {
    if (error) {
      console.error("Scoped AX Worker operator reader could not bind");
      process.exitCode = 1;
    }
  });
}

module.exports = { createWorkerOperatorHandlers };
if (require.main === module) main();
