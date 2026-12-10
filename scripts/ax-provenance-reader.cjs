"use strict";

const { timingSafeEqual } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");

function createProvenanceHandlers({ grpc, expectedAtespace, authorized, upstreamAuthorization, upstream }) {
  const namePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  function readerError(code, message) {
    return { code, message };
  }

  function read(method, field) {
    return (call, callback) => {
      if (!authorized(call.metadata)) {
        return callback(readerError(grpc.status.UNAUTHENTICATED, "Read credential required"));
      }
      const ref = call.request?.[field];
      if (!ref || ref.atespace !== expectedAtespace || typeof ref.name !== "string" || !namePattern.test(ref.name)) {
        return callback(readerError(grpc.status.PERMISSION_DENIED, "Read is outside the allowed Atespace"));
      }
      let metadata;
      try {
        metadata = upstreamAuthorization();
      } catch {
        return callback(readerError(grpc.status.UNAVAILABLE, "Reader upstream authentication unavailable"));
      }
      const rpc = upstream[method]({ [field]: { atespace: expectedAtespace, name: ref.name } }, metadata,
        { deadline: new Date(Date.now() + 6_000) }, (error, response) => {
          if (error?.code === grpc.status.NOT_FOUND) {
            return callback(readerError(grpc.status.NOT_FOUND, "Object not found"));
          }
          if (error || response?.metadata?.atespace !== expectedAtespace || response?.metadata?.name !== ref.name) {
            return callback(readerError(grpc.status.UNAVAILABLE, "Scoped provenance read did not complete"));
          }
          return callback(null, response);
        });
      call.once("cancelled", () => rpc.cancel());
    };
  }

  function readAssignedWorker(call, callback) {
    if (!authorized(call.metadata)) {
      return callback(readerError(grpc.status.UNAUTHENTICATED, "Read credential required"));
    }
    const header = (name) => {
      const values = call.metadata.get(name);
      return values.length === 1 && typeof values[0] === "string" ? values[0] : "";
    };
    const atespace = header("x-dev-agent-atespace"), actorName = header("x-dev-agent-actor");
    const actorUid = header("x-dev-agent-actor-uid"), templateUid = header("x-dev-agent-template-uid");
    const workerPodUid = header("x-dev-agent-worker-pod-uid");
    const worker = call.request?.worker;
    const uid = (value) => typeof value === "string" && value !== "00000000-0000-0000-0000-000000000000"
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
    if (atespace !== expectedAtespace || !/^ci-agent-[0-9a-f]{40}$/.test(actorName)
      || worker?.atespace !== "" || !namePattern.test(worker?.name ?? "")
      || ![actorUid, templateUid, workerPodUid].every(uid)) {
      return callback(readerError(grpc.status.PERMISSION_DENIED, "Worker read requires the original task Actor scope"));
    }
    let metadata;
    try {
      metadata = upstreamAuthorization();
    } catch {
      return callback(readerError(grpc.status.UNAVAILABLE, "Reader upstream authentication unavailable"));
    }
    const actor = { atespace, name: actorName };
    const matches = (value) => value?.metadata?.name === actor.name && value.metadata.atespace === actor.atespace
      && value.metadata.uid === actorUid && value.status?.state === 2 && value.status.currentActorTemplateUid === templateUid
      && value.status.workerAssignment?.worker?.name === worker.name && value.status.workerAssignment.workerPodUid === workerPodUid;
    const deadline = new Date(Date.now() + 6_000);
    let pending;
    const onCancel = () => pending?.cancel();
    call.once("cancelled", onCancel);
    const finish = (error, value) => {
      call.removeListener("cancelled", onCancel);
      if (!call.cancelled) callback(error, value);
    };
    const scopeChanged = () => finish(readerError(grpc.status.FAILED_PRECONDITION, "Original Actor assignment is unconfirmed"));
    const upstreamUnavailable = () => finish(readerError(grpc.status.UNAVAILABLE, "Scoped provenance read did not complete"));
    pending = upstream.GetActor({ actor }, metadata, { deadline }, (firstErr, firstActor) => {
      if (firstErr) return upstreamUnavailable();
      if (!matches(firstActor)) return scopeChanged();
      pending = upstream.GetWorker({ worker: { name: worker.name } }, metadata, { deadline }, (workerErr, observed) => {
        if (workerErr) return upstreamUnavailable();
        if (observed?.metadata?.name !== worker.name || !uid(observed?.metadata?.uid) || observed?.workerPodUid !== workerPodUid) return scopeChanged();
        pending = upstream.GetActor({ actor }, metadata, { deadline }, (lastErr, currentActor) => {
          if (lastErr) return upstreamUnavailable();
          if (!matches(currentActor)) return scopeChanged();
          finish(null, { metadata: { name: worker.name, uid: observed.metadata.uid }, workerPodUid });
        });
      });
    });
  }

  return {
    GetActor: read("GetActor", "actor"),
    GetActorTemplate: read("GetActorTemplate", "actorTemplate"),
    GetWorker: readAssignedWorker,
  };
}

function main() {
  const runnerRequire = createRequire("/app/packages/runner/package.json");
  const grpc = runnerRequire("@grpc/grpc-js");
  const { loadSync } = runnerRequire("@grpc/proto-loader");

  const schema = loadSync("/app/packages/runner/src/ax/substrate-read.proto", { defaults: true, longs: String });
  const { GetActor, GetActorTemplate, GetWorker } = schema["ateapi.Control"];
  const readService = { GetActor, GetActorTemplate, GetWorker };
  const socketLimit = { "grpc.max_receive_message_length": 8 * 1024, "grpc.max_send_message_length": 4 * 1024 * 1024 };
  const expectedAtespace = process.env.READER_ATESPACE;
  const namePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!namePattern.test(expectedAtespace || "")) throw new Error("Expected one allowed Atespace");

  const ca = readFileSync("/run/reader-tls/trust-bundle.pem");
  const bundlePath = "/run/reader-tls/credential-bundle.pem";
  const clientToken = Buffer.from(readFileSync("/run/reader-client/token", "utf8").trim());
  if (clientToken.length < 32 || clientToken.length > 256) throw new Error("Invalid reader credential configuration");

  const Upstream = grpc.makeGenericClientConstructor(readService, "SubstrateReader");
  const upstream = new Upstream("api.ate-system.svc:443", grpc.credentials.createSsl(ca));
  const server = new grpc.Server(socketLimit);

  function authorized(headers) {
    const values = headers.get("authorization");
    if (values.length !== 1 || typeof values[0] !== "string" || !values[0].startsWith("Bearer ")) return false;
    const provided = Buffer.from(values[0].slice(7));
    return provided.length === clientToken.length && timingSafeEqual(provided, clientToken);
  }

  function upstreamAuthorization() {
    const upstreamToken = readFileSync("/run/reader-upstream/token", "utf8").trim();
    if (!upstreamToken || /[\x00-\x20\x7f]/.test(upstreamToken)) throw new Error("Invalid upstream token");
    const metadata = new grpc.Metadata();
    metadata.set("authorization", "Bearer " + upstreamToken);
    return metadata;
  }

  server.addService(readService, createProvenanceHandlers({ grpc, expectedAtespace, authorized, upstreamAuthorization, upstream }));
  const identity = new grpc.experimental.FileWatcherCertificateProvider({
    certificateFile: bundlePath,
    privateKeyFile: bundlePath,
    refreshIntervalMs: 30_000,
  });
  const tls = grpc.experimental.createCertificateProviderServerCredentials(identity, null, false);
  server.bindAsync("0.0.0.0:8443", tls, error => {
    if (error) {
      console.error("Scoped Substrate reader could not bind");
      process.exitCode = 1;
    } else {
      console.log("Scoped Substrate reader ready");
    }
  });
}

module.exports = { createProvenanceHandlers };
if (require.main === module) main();
