import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SubstrateControlClient, SubstrateControlError } from "../../packages/runner/src/substrate/control.ts";
import { unaryRpc } from "../../packages/runner/src/transport/grpc.ts";

const image = process.env.SMOKE_IMAGE;
assert.match(image, /^localhost:5001\/ci-agent-codex-probe@sha256:[0-9a-f]{64}$/);
const probe = readFileSync(new URL("./sandbox-probe.mjs", import.meta.url), "utf8");
const { SMOKE_ACTOR: name, SMOKE_ATESPACE: atespace, SMOKE_NONCE: nonce, SMOKE_CA: caFile, SMOKE_TOKEN: tokenFile } = process.env;
assert.match(name, /^[a-z0-9-]+$/);
assert.match(atespace, /^[a-z0-9-]+$/);
assert.match(nonce, /^[a-z0-9-]+$/);
const host = "receipt.sub-smoke.svc.cluster.local";
const audience = `urn:ci-agent:substrate-smoke:${nonce}`;
const api = new SubstrateControlClient({
  address: "127.0.0.1:18443", authority: "api.ate-system.svc", caFile, tokenFile, rpcTimeoutMs: 180_000,
});
const require = createRequire(new URL("../../packages/runner/package.json", import.meta.url));
const grpc = require("@grpc/grpc-js");
const { loadSync } = require("@grpc/proto-loader");
const services = loadSync(fileURLToPath(new URL("./assignment.proto", import.meta.url)), { defaults: true });
const assignmentService = services["substrate.ateapi.v1.Control"];
const AssignmentClient = grpc.makeGenericClientConstructor(assignmentService, "Control");
const assignmentClient = new AssignmentClient("127.0.0.1:18443", grpc.credentials.createSsl(readFileSync(caFile)), {
  "grpc.ssl_target_name_override": "api.ate-system.svc", "grpc.default_authority": "api.ate-system.svc",
});
async function workerHasActor(worker, uid) {
  const metadata = new grpc.Metadata();
  metadata.set("authorization", `Bearer ${readFileSync(tokenFile, "utf8").trim()}`);
  const page = await unaryRpc(assignmentClient, assignmentService.ListWorkerActorAssignments, { worker }, { metadata, timeoutMs: 15000 });
  assert.equal(page.nextPageToken, "", "Isolated worker should fit in one page");
  return page.actorAssignments.some(assignment => assignment.actorUid === uid);
}

const actorRef = { atespace, name };
const templateRef = { atespace, name: `${name}-template` };
let template;
let actor;
let evidence;
let worker;
try {
  template = await api.createActorTemplate({
    metadata: templateRef,
    resources: { limits: { cpuMillicores: "500", memoryBytes: "536870912" } },
    containers: [{
      name: "smoke", image, command: ["/usr/local/bin/node", "--input-type=module", "-e"],
      args: [probe, `http://${host}:7070/result/${nonce}`],
      securityContext: { capabilities: { drop: ["ALL"], add: ["CHOWN", "FSETID", "KILL", "SETGID", "SETUID"] } },
    }],
  });
  actor = await api.createActor({ metadata: actorRef, actorTemplate: templateRef });
  const started = await api.startActor(actor.metadata, [{
    http: {
      hostnames: [host], ports: { numbers: [7070] },
      effects: { replaceHeaders: [{ header: "Authorization", prefix: "Bearer ", actorJwt: { audiences: [audience], expirationSeconds: "300" } }] },
    },
  }]);
  assert.equal(started.actor.metadata.uid, actor.metadata.uid);
  assert.equal(started.actor.status.state, 2, "Actor is running");
  assert.ok(started.actor.status.workerAssignment?.workerPodUid, "Actor has a worker assignment");
  worker = started.actor.status.workerAssignment.worker;
  assert.ok(worker?.name, "Actor identifies its assigned worker");
  assert.ok(await workerHasActor(worker, actor.metadata.uid), "Worker lists the original Actor UID");
  await assert.rejects(api.deleteActor({ ...started.actor.metadata, uid: randomUUID() }),
    error => error instanceof SubstrateControlError && [9, 10].includes(error.code), "Wrong UID must prevent deletion");
  const current = await api.getActor(actorRef);
  assert.equal(current?.metadata.uid, actor.metadata.uid, "Guarded delete leaves the Actor intact");
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && evidence === undefined) {
    const response = await fetch(`http://127.0.0.1:17070/receipt/${nonce}`, { signal: AbortSignal.timeout(5_000) });
    if (response.ok) evidence = await response.json();
    else {
      assert.equal(response.status, 404);
      await delay(1000);
    }
  }
  assert.equal(evidence?.actorUid, actor.metadata.uid, "Signed receipt must belong to original Actor UID");
  assert.equal(evidence.audience, audience);
  assert.equal(evidence.subject, `actor/${atespace}/${name}`);
  console.log(JSON.stringify({ event: "gvisor-codex-sandbox-result", ...evidence, image, node: current.status.assignedNode, assignment: current.status.workerAssignment }));
  assert.deepEqual(evidence.payload, {
    baseline: true, sandboxExit: 0, workspaceWrite: true, outsideWriteBlocked: true,
    network: { uid: 1000, gid: 1000, egressAllowed: true, egressDenied: true }, diagnostics: "",
  });
} finally {
  try {
    // Query the fresh version and ensure cleanup still targets the created UID.
    if (actor) {
      const current = await api.getActor(actorRef);
      if (current && current.metadata.uid !== actor.metadata.uid) throw new Error("Actor name now refers to a different UID");
      if (current) await api.deleteActor(current.metadata);
      assert.equal(await api.getActor(actorRef), undefined);
      if (worker) assert.equal(await workerHasActor(worker, actor.metadata.uid), false, "Worker no longer lists deleted Actor UID");
      console.log(JSON.stringify({ event: "guarded-deletion-confirmed", actorUid: actor.metadata.uid, worker: worker?.name }));
    }
    if (template) {
      const current = await api.getActorTemplate(templateRef);
      if (current) {
        assert.equal(current.metadata.uid, template.metadata.uid);
        await api.deleteActorTemplate(current.metadata);
      }
    }
  } finally {
    api.close();
    assignmentClient.close();
  }
}
