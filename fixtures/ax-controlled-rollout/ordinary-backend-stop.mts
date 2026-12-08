import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import * as grpc from "@grpc/grpc-js";

import { AxClient, isNonZeroAxUuid, loadAxServiceDefinition, type AxBackendStopIdentity, type AxTask } from "../../packages/runner/src/ax/client.ts";
import { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import { unaryRpc } from "../../packages/runner/src/ax/grpc.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.KUBECTL_CONTEXT, "kind-ax-data-cache");
assert.equal(process.env.AX_INSECURE, "true");
assert.equal(process.env.AX_GUEST_UNAUTHENTICATED, "isolated-network");
assert.equal(process.env.AX_ATESPACE, "ax-controlled-rollout");

function environment(name: string): string {
  const value = process.env[name];
  assert(value, `Missing ${name} in the disposable AX fixture`);
  return value;
}

function loopback(name: string): string {
  const address = environment(name);
  assert.match(address, /^127\.0\.0\.1:[0-9]+$/);
  return address;
}

const image = environment("AX_RUNNER_IMAGE");
assert.match(image, /^localhost:5001\/ax-controlled-rollout-native@sha256:[a-f0-9]{64}$/);
const controlAddress = loopback("AX_ADDRESS");
const guestAddress = loopback("AX_GUEST_ADDRESS");
const substrate = new AxSubstrateReadClient({ address: loopback("AX_SUBSTRATE_ADDRESS"),
  caFile: environment("AX_SUBSTRATE_CA_FILE"), tokenFile: environment("AX_SUBSTRATE_TOKEN_FILE"), authority: "api.ate-system.svc" });
const control = new AxClient({ address: controlAddress, insecure: true, rpcTimeoutMs: 90_000 });
const guest = new AxGuestClient({ address: guestAddress, insecure: true });
const wire = new grpc.Client(controlAddress, grpc.credentials.createInsecure());
const service = loadAxServiceDefinition();
const ref = { name: `ci-agent-${randomBytes(20).toString("hex")}`, atespace: "ax-controlled-rollout" };
const gVisorClass = 1;
const runningActorState = 2;

type StopReceipt = { completed: boolean; identity: AxBackendStopIdentity; templateRef: { atespace: string; name: string; uid: string } };
type StopTask = AxTask & { status?: { strictStop?: StopReceipt } };
type TaskBirth = { taskId: string; taskCreatedAt: { seconds: string; nanos: number } };

function birthOf(task: AxTask): TaskBirth {
  const taskId = task.status?.id;
  const created = task.metadata.creationTimestamp;
  assert(taskId && created && typeof created.seconds === "string" && typeof created.nanos === "number");
  return { taskId, taskCreatedAt: { seconds: created.seconds, nanos: created.nanos } };
}

function stop(birth: TaskBirth, operationId: string) {
  return unaryRpc<{ strictStop: StopReceipt }>(wire, service.StopOrdinaryTaskBackend!, { ...ref, ...birth, operationId }, { timeoutMs: 90_000 });
}
function readTask() {
  return unaryRpc<StopTask>(wire, service.GetTask!, ref, { timeoutMs: 10_000 });
}

let birth: TaskBirth | undefined;
try {
  const added = await control.ensureTask({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
    spec: { image, command: ["sleep", "infinity"], debug: true } });
  birth = birthOf(added);
  const birthConditions = added.status?.conditions?.filter(c => c.type === "OriginalTaskActor");
  assert(birthConditions?.length === 1 && birthConditions[0]);
  const condition = birthConditions[0];
  assert.equal(condition.status, "True");
  assert.equal(condition.reason, "Created");
  const original = JSON.parse(condition.message ?? "");
  assert(isNonZeroAxUuid(original.actorUid) && isNonZeroAxUuid(original.templateUid));
  assert.equal(original.taskId, birth.taskId);
  assert.equal(original.taskBirthSeconds, Number(birth.taskCreatedAt.seconds));
  assert.equal(original.taskBirthNanos, birth.taskCreatedAt.nanos);
  assert.equal(original.templateAtespace, ref.atespace);
  assert.match(original.templateName, new RegExp(`^${ref.name}-tmpl-[0-9a-f]{8}$`));
  const templateRef = { atespace: original.templateAtespace, name: original.templateName };
  const template = await substrate.getActorTemplate(templateRef);
  assert(template && template.metadata.uid === original.templateUid && template.sandboxConfig.sandboxClass === gVisorClass);

  await control.resumeTask(ref, { timeoutMs: 90_000 });
  const running = await control.waitForReady(ref, { timeoutMs: 60_000 });
  assert.deepEqual(birthOf(running), birth);
  assert.deepEqual(running.status?.conditions?.find(c => c.type === "OriginalTaskActor"), condition);
  const actor = await substrate.getActor(ref);
  assert(actor && actor.metadata.uid === original.actorUid && actor.status.state === runningActorState);
  assert.deepEqual(actor.actorTemplate, templateRef);
  assert.equal(actor.status.currentActorTemplateUid, original.templateUid);
  const assignment = actor.status.workerAssignment;
  assert(assignment && isNonZeroAxUuid(assignment.workerPodUid));
  const worker = await substrate.getWorker(assignment.worker.name);
  assert(worker && isNonZeroAxUuid(worker.metadata.uid) && worker.workerPodUid === assignment.workerPodUid);

  const process = await guest.startProcess(ref, { command: ["/usr/bin/sleep", "240"], cwd: "/workspace", timeoutMs: 240_000 });
  assert.equal((await guest.getProcess(ref, process.processId)).state, "PROCESS_STATE_RUNNING");
  const operationId = randomUUID();
  const foreign = { ...birth, taskCreatedAt: { ...birth.taskCreatedAt, nanos: (birth.taskCreatedAt.nanos + 1) % 1_000_000_000 } };
  await assert.rejects(stop(foreign, operationId), { code: grpc.status.FAILED_PRECONDITION });
  const stillRunning = await readTask();
  assert.equal(stillRunning.status?.phase, "Running");
  assert(!stillRunning.status?.strictStop);
  assert.equal((await guest.getProcess(ref, process.processId)).state, "PROCESS_STATE_RUNNING");

  const expected: StopReceipt = { completed: true, identity: { operationId, actorUid: original.actorUid, workerUid: worker.metadata.uid,
    workerPodUid: worker.workerPodUid, actorTemplateUid: original.templateUid }, templateRef: { ...templateRef, uid: original.templateUid } };
  assert.deepEqual((await stop(birth, operationId)).strictStop, expected);
  const stored = await readTask();
  assert.equal(stored.status?.phase, "Terminating");
  assert.deepEqual(birthOf(stored), birth);
  assert.deepEqual(stored.status?.strictStop, expected);
  assert.deepEqual((await stop(birth, operationId)).strictStop, expected);
  assert.equal(await substrate.getActor(ref), undefined);
  assert.equal((await substrate.getWorker(assignment.worker.name))?.workerPodUid, worker.workerPodUid);
  await assert.rejects(guest.getProcess(ref, process.processId), (error: unknown) => {
    if (typeof error !== "object" || error === null || !("code" in error)) return false;
    return error.code === grpc.status.NOT_FOUND || (error.code === grpc.status.UNIMPLEMENTED &&
      "details" in error && typeof error.details === "string" && error.details.includes("404"));
  });

  assert.deepEqual(await control.retireStoppedTask(ref, expected.identity), { completed: true, identity: expected.identity });
  assert.equal(await control.getTask(ref), undefined);
  assert.equal(await substrate.getActorTemplate(templateRef), undefined);
  console.log("Ordinary AX strict stop verified the original Task and gVisor assignment, rejected a foreign generation, and retired the stopped sandbox");
} finally {
  try {
    // A negative fixture result must never overwrite a strict stop whose ACK is unknown.
    const saved = await control.getTask(ref);
    if (birth && saved && !saved.status?.strictStop && saved.status?.phase !== "Terminating") {
      assert.deepEqual(birthOf(saved), birth);
      await control.deleteTask(ref);
    }
  } finally {
    substrate.close();
    control.close();
    guest.close();
    wire.close();
  }
}
