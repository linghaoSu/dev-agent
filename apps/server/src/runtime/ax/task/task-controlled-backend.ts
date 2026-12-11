import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { Task } from "@ci-agent/shared";
import { validateAxTaskRef, validateAxWorkerOptIn, type AxClient, type AxTask, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { AxSubstrateReader } from "@ci-agent/runner/src/ax/substrate-read.ts";
import type { AxControlledAgentInput } from "../execution/ax-task-controlled-agent.ts";
import { ensureTaskAxSandbox, taskAxSandboxRef } from "./sandbox.ts";
import { taskControlHash } from "../../../task-control.ts";
import { hasTaskControlledRetentionState } from "../../../task-controlled-retention.ts";
import { databaseClock } from "../../../prisma-store.ts";
import type { TaskQueueStore } from "../../../store.ts";

const MANIFEST = "/opt/ci-agent/codex-controlled-image-pins.json";
const GUEST = "/usr/local/bin/ax-task-runner";
// The Guest deadline covers the whole stream, including router contention
// from concurrent attestations. Even the small manifest and helpers can wait
// behind a large native executable read.
const IMAGE_ATTESTATION_READ_TIMEOUT_MS = 30_000;
const ANCHOR = Object.freeze(["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"]);
const HELPERS = { bridgeModuleHash: "codex-controlled-bridge.mjs", censusModuleHash: "codex-controlled-quiescence.mjs",
  environmentModuleHash: "codex-controlled-environment.mjs", executeModuleHash: "ax-execute.mjs" } as const;
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const same = (left: unknown, right: unknown) => taskControlHash(left) === taskControlHash(right);
function fail(code: string): never { throw new Error(`AX controlled backend: ${code}`); }
type Store = Pick<TaskQueueStore, "getTask" | "updateTaskIfStatusAndRunOwner">;
type Client = Pick<AxClient, "getTask" | "ensureTask" | "resumeTask" | "waitForReady">;
type Guest = Pick<AxGuestClient, "readFile">;
interface ImageManifest {
  version: 1; backend: "ax"; platform: "linux"; arch: "amd64" | "arm64";
  executables: { codex: { path: string; sha256: string }; codeModeHost?: { path: string; sha256: string }; node: { path: string; sha256: string }; guest: { path: string; sha256: string } };
  helpers: AxControlledAgentInput["runtime"]["pins"];
  gitProof?: NonNullable<AxControlledAgentInput["runtime"]["pins"]["gitProof"]>;
}
interface ActorCreationReceipt {
  actorUid: string; templateUid: string; templateRef: AxTaskRef; currentTemplateUid: string;
  sandboxClass: 1; sandboxConfig: "gvisor-default"; container: "guest"; image: string; guestCommand: string[];
  workerOptIn?: string;
}
interface BackendIntent {
  version: 1; backend: "ax"; kind: "dedicated-task-guest"; taskId: string; ref: AxTaskRef; image: string;
  anchorCommand: string[]; creationNonce: string;
  workerOptIn?: string;
  state: "create-intent" | "ready";
  receipt?: { creation: ActorCreationReceipt; manifest: ImageManifest; manifestHash: string; hash: string };
}
/** `db` answers only the database clock: Task claims are judged against it, never the server's clock. */
type Scope = { store: Store; db: Parameters<typeof databaseClock>[0]; client: Client; guest: Guest; substrate: AxSubstrateReader;
  taskId: string; runOwner: string; image: string; workerOptIn?: string; signal?: AbortSignal };

/** Presence is also a routing fence when the opt-in flag later changes. A
 * malformed saved intent cannot cause a legacy native execution fallback. */
export function hasTaskAxControlledBackend(task: Pick<Task, "payload">): boolean {
  return typeof task.payload === "object" && task.payload !== null && !Array.isArray(task.payload)
    && Object.prototype.hasOwnProperty.call(task.payload, "runnerControlledBackend");
}

export function taskAxControlledActor(task: Pick<Task, "id" | "payload">): { ref: AxTaskRef; actorUid: string } | undefined {
  const saved = readIntent(task);
  const actorUid = saved?.receipt?.creation?.actorUid;
  if (saved?.state === "ready" && uuid(actorUid)) {
    return { ref: saved.ref, actorUid };
  }
}

/** Read under the terminal Task lock. Only an unstarted, failed creation
 * intent may use this path. The caller still has to check the remote sandbox. */
export function failedTaskAxControlledCreation(task: Task): AxTask | undefined {
  if (task.status !== "FAILED" || task.agent !== "codex" || task.runnerExecution || task.workspacePath || task.containerId
    || !hasTaskAxControlledBackend(task)) return;
  const { runnerControlledBackend: _intent, ...payload } = task.payload as Record<string, unknown>;
  if (hasTaskControlledRetentionState(payload)) return;
  try {
    const intent = readIntent(task);
    const binding = payload.runnerSandbox as Pick<AxTask["spec"], "image" | "command" | "workerOptIn" | "resources">
      & { pinnedTemplate?: unknown };
    if (intent?.state === "create-intent" && same(taskAxSandboxRef(task), intent.ref)
      && binding.image === intent.image && same(binding.command, intent.anchorCommand)
      && binding.workerOptIn === intent.workerOptIn && !binding.pinnedTemplate) {
      return {
        apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: intent.ref,
        spec: { image: intent.image, command: intent.anchorCommand, debug: true,
          workerOptIn: intent.workerOptIn, resources: binding.resources },
      };
    }
  } catch { /* A malformed or mismatched creation intent cannot authorize retirement. */ }
}

/** Early Worker gate, before workspace/private files or any Guest process.
 * The Task-id route is a newly created, dedicated Actor. Its usual retirement
 * route remains runnerSandbox, so lifecycle cleanup does not fork a second
 * resource. A legacy or previously started Actor cannot be promoted here. */
export async function ensureTaskAxControlledBackend(input: Scope & {
  atespace: string; resources?: AxTask["spec"]["resources"]; timeoutMs: number;
  confirmNoControlledStartupState?: (taskId: string) => Promise<boolean>;
}): Promise<AxTaskRef> {
  assertImage(input.image);
  validateAxWorkerOptIn(input.workerOptIn);
  let task = await claimed(input), intent = readIntent(task);
  if (!intent) {
    if (task.agent !== "codex" || task.workspacePath || task.runnerExecution || task.containerId
      || (task.payload as { runnerSandbox?: unknown } | undefined)?.runnerSandbox !== undefined) fail("fresh_task_required");
    const ref = { name: `ci-agent-${createHash("sha256").update(task.id).digest("hex").slice(0, 40)}`, atespace: input.atespace };
    validateAxTaskRef(ref);
    // Initial adoption is forbidden even if the foreign route has a matching
    // spec. An uncertain later CreateTask is reconciled under our saved intent.
    if (await input.client.getTask(ref) || await input.substrate.getActor(ref, input.signal)) fail("preexisting_actor_not_owned");
    await claimed(input);
    intent = { version: 1, backend: "ax", kind: "dedicated-task-guest", taskId: task.id, ref, image: input.image,
      ...(input.workerOptIn ? { workerOptIn: input.workerOptIn } : {}),
      anchorCommand: [...ANCHOR], creationNonce: randomUUID(), state: "create-intent" };
    await saveIntent(input, intent);
  }
  assertScope(intent, input);
  if (intent.ref.atespace !== input.atespace) fail("sandbox_configuration_changed");
  if (intent.state === "ready") {
    // No EnsureTask/Resume here: they can replace a crashed Actor. A retained
    // creation receipt must never silently move to a replacement Guest.
    await assertCreation(input, intent);
    return { ...intent.ref };
  }
  if (task.workspacePath || task.runnerExecution || task.containerId) fail("early_creation_receipt_missing");
  const sandbox = (task.payload as { runnerSandbox?: { workerOptIn?: string } } | undefined)?.runnerSandbox;
  if (sandbox && (sandbox.workerOptIn ?? "") !== (intent.workerOptIn ?? "")) fail("saved_sandbox_worker_opt_in_changed");
  const original = intent;
  const confirmNoStartupState = input.confirmNoControlledStartupState;
  const stillUnstarted = (current: Task) => same(readIntent(current), original) && !current.runnerExecution && !current.workspacePath && !current.containerId;
  const ref = await ensureTaskAxSandbox({
    ...input, image: original.image, workerOptIn: original.workerOptIn, command: ANCHOR, controlledLaunch: true,
    ...(confirmNoStartupState ? {
      saveIncarnation: async binding => {
        const current = await claimed(input);
        if (!stillUnstarted(current)) return false;
        return Boolean(await input.store.updateTaskIfStatusAndRunOwner(current.id, "RUNNING", input.runOwner, {
          payload: { ...current.payload as object, runnerSandbox: binding },
        }));
      },
      confirmControlledStartupUnstarted: async (current: Task) => stillUnstarted(current) && await confirmNoStartupState(current.id),
    } : {}),
  });
  if (!same(ref, intent.ref)) fail("created_route_changed");
  task = await claimed(input);
  if (task.workspacePath || task.runnerExecution) fail("early_creation_receipt_missing");
  const creation = await readCreation(input, intent);
  const { manifest, hash: manifestHash } = await readImage(input, intent.ref);
  if (!same(creation, await readCreation(input, intent))) fail("actor_changed_during_image_attestation");
  const body = { creation, manifest, manifestHash };
  intent = { ...intent, state: "ready", receipt: { ...body, hash: taskControlHash({
    version: 1, taskId: intent.taskId, ref: intent.ref, image: intent.image, anchorCommand: intent.anchorCommand,
    creationNonce: intent.creationNonce, ...body,
    ...(intent.workerOptIn ? { workerOptIn: intent.workerOptIn } : {}),
  }) } };
  await saveIntent(input, intent);
  return { ...intent.ref };
}

/** Late Worker gate. Only validates an already saved early receipt. It never
 * infers exclusive ownership from writable workspace contents or a census. */
export async function prepareTaskAxControlledRuntime(input: Scope): Promise<Omit<AxControlledAgentInput["runtime"], "model" | "modelProvider">> {
  const task = await claimed(input), intent = readIntent(task);
  if (!intent || intent.state !== "ready" || !intent.receipt) fail("early_creation_receipt_required");
  assertScope(intent, input);
  if (!same(taskAxSandboxRef(task), intent.ref)) fail("saved_sandbox_route_changed");
  await assertCreation(input, intent);
  const image = await readImage(input, intent.ref);
  if (image.hash !== intent.receipt.manifestHash || !same(image.manifest, intent.receipt.manifest)) fail("image_content_changed");
  const manifest = intent.receipt.manifest;
  const isolationPolicy: AxControlledAgentInput["runtime"]["isolationPolicy"] = {
    kind: "exclusive-linux-pid-namespace", receiptHash: intent.receipt.hash,
    pid1: { role: "guest", command: [GUEST], executableHash: manifest.executables.guest.sha256 },
    anchor: { command: [...ANCHOR], executableHash: manifest.executables.node.sha256 },
    nodeExecutableHash: manifest.executables.node.sha256,
    ...(manifest.executables.codeModeHost ? { codeModeHostExecutableHash: manifest.executables.codeModeHost.sha256 } : {}),
  };
  const pins = { ...manifest.helpers, ...(manifest.gitProof ? { gitProof: manifest.gitProof } : {}) };
  return { pins, executable: manifest.executables.codex.path, executableHash: manifest.executables.codex.sha256,
    isolationPolicy, async assertPrepared(plan) {
      const current = await claimed(input), saved = readIntent(current);
      if (!saved || !same(saved, intent) || !same(taskAxSandboxRef(current), intent.ref)
        || plan.launch.backend !== "ax" || plan.launch.taskId !== input.taskId || !same(plan.execution.task, intent.ref)
        || plan.launch.executableHash !== manifest.executables.codex.sha256 || plan.bridgeLaunch.executable !== manifest.executables.codex.path
        || !same(plan.pins, pins) || !same(plan.isolationPolicy, isolationPolicy)) fail("prepared_backend_identity_changed");
      await assertCreation(input, intent);
    } };
}

async function claimed(input: Scope): Promise<Task> {
  input.signal?.throwIfAborted();
  const task = await input.store.getTask(input.taskId);
  if (!task || task.agent !== "codex" || task.status !== "RUNNING" || task.runOwner !== input.runOwner
    || !(Date.parse(task.runClaimUntil ?? "") > (await databaseClock(input.db)).getTime())) fail("live_task_claim_required");
  return task;
}
async function saveIntent(input: Scope, intent: BackendIntent): Promise<void> {
  const task = await claimed(input), previous = readIntent(task);
  const intentIdentity = ({ state: _state, receipt: _receipt, ...identity }: BackendIntent) => identity;
  if (previous && (!same(intentIdentity(previous), intentIdentity(intent))
      || (previous.state === "ready" && !same(previous, intent)))) fail("backend_receipt_changed");
  const payload = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload : {};
  const saved = await input.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", input.runOwner, { payload: { ...payload, runnerControlledBackend: intent } });
  if (!saved || !same(readIntent(await claimed(input)), intent)) fail("backend_receipt_cas_failed");
}
function assertImage(image: string): void {
  if (typeof image !== "string" || image.length > 512 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(image)) fail("immutable_image_required");
}
function assertScope(intent: BackendIntent, input: Scope): void {
  assertImage(input.image);
  // readIntent validates the saved immutable image; creation/manifest checks
  // remain bound to it rather than the configuration's new-launch default.
  if (intent.taskId !== input.taskId) fail("sandbox_configuration_changed");
}
function readIntent(task: Pick<Task, "id" | "payload">): BackendIntent | undefined {
  if (!hasTaskAxControlledBackend(task)) return undefined;
  const value = (task.payload as { runnerControlledBackend: BackendIntent }).runnerControlledBackend;
  if (!value || value.version !== 1 || value.backend !== "ax" || value.kind !== "dedicated-task-guest" || value.taskId !== task.id
    || !uuid(value.creationNonce) || !same(value.anchorCommand, ANCHOR) || !["create-intent", "ready"].includes(value.state)) fail("invalid_saved_backend_intent");
  validateAxTaskRef(value.ref); assertImage(value.image);
  validateAxWorkerOptIn(value.workerOptIn);
  if (value.ref.name !== `ci-agent-${createHash("sha256").update(task.id).digest("hex").slice(0, 40)}`) fail("invalid_saved_backend_route");
  if (value.state === "ready") {
    const receipt = value.receipt;
    if (!receipt || !digest(receipt.manifestHash) || !digest(receipt.hash)) fail("invalid_saved_backend_receipt");
    validateManifest(receipt.manifest);
    const { hash: _hash, ...body } = receipt;
    if (taskControlHash({ version: 1, taskId: value.taskId, ref: value.ref, image: value.image,
      anchorCommand: value.anchorCommand, creationNonce: value.creationNonce, ...body,
      ...(value.workerOptIn ? { workerOptIn: value.workerOptIn } : {}) }) !== receipt.hash) fail("invalid_saved_backend_receipt");
  } else if (value.receipt !== undefined) fail("invalid_saved_backend_receipt");
  return structuredClone(value);
}
async function assertCreation(input: Scope, intent: BackendIntent): Promise<void> {
  const current = await readCreation(input, intent);
  if (!intent.receipt || !same(current, intent.receipt.creation)) fail("actor_creation_identity_changed");
}
async function readCreation(input: Scope, intent: BackendIntent): Promise<ActorCreationReceipt> {
  const claimedTask = await claimed(input);
  if (((claimedTask.payload as { runnerSandbox?: { workerOptIn?: string } } | undefined)?.runnerSandbox?.workerOptIn ?? "") !== (intent.workerOptIn ?? "")) fail("saved_sandbox_worker_opt_in_changed");
  const task = await input.client.getTask(intent.ref), actor = await input.substrate.getActor(intent.ref, input.signal);
  if (!task || task.metadata.name !== intent.ref.name || task.metadata.atespace !== intent.ref.atespace || task.spec.image !== intent.image || !same(task.spec.command, ANCHOR)
    || task.spec.debug !== true || (task.spec.env?.length ?? 0) || (task.spec.workspaces?.length ?? 0)
    || task.status?.phase !== "Running" || task.status.actor !== intent.ref.name
    || !actor || !same({ name: actor.metadata.name, atespace: actor.metadata.atespace }, intent.ref) || !uuid(actor.metadata.uid)
    || actor.status.state !== 2 || actor.sourceTag?.name || actor.sourceTag?.atespace) fail("exclusive_actor_identity_unconfirmed");
  if ((task.spec.workerOptIn ?? "") !== (intent.workerOptIn ?? "") || (intent.workerOptIn && task.status.workerOptIn !== intent.workerOptIn)) fail("task_worker_opt_in_unconfirmed");
  validateAxTaskRef(actor.actorTemplate);
  // Fixed AX creates a separate template for each Task. Default-template
  // fallback and a shared MR/session template cannot supply this receipt.
  if (actor.actorTemplate.atespace !== intent.ref.atespace || !new RegExp(`^${intent.ref.name}-tmpl-[a-f0-9]{8}$`).test(actor.actorTemplate.name)) fail("dedicated_template_required");
  const template = await input.substrate.getActorTemplate(actor.actorTemplate, input.signal);
  const container = template?.containers?.[0];
  const workspaceMount = container?.volumeMounts[0];
  // Substrate's gVisor OCI creation contract starts each container in a new
  // PID namespace (the `pid` namespace entry has no host/join path):
  // github.com/agent-substrate/substrate/blob/944abe3278b895ccbf5d45555a49dd0f2f6ceae7/internal/ocispec/ocispec.go
  // The sole container, fixed Guest entrypoint, immutable template UID/image
  // and fresh unseeded Actor are the backend authority. The runtime's early
  // census subsequently checks this authority; it cannot invent it.
  if (!template || template.metadata.name !== actor.actorTemplate.name || template.metadata.atespace !== actor.actorTemplate.atespace
    || !uuid(template.metadata.uid) || actor.status.currentActorTemplateUid !== template.metadata.uid
    || template.containers.length !== 1 || !container || container.name !== "guest" || container.image !== intent.image
    || !same(container.command, [GUEST]) || (container.args?.length ?? 0)
    || container.volumeMounts.length !== 1 || workspaceMount?.name !== "workspace" || workspaceMount.mountPath !== "/workspace"
    || workspaceMount.readOnly === true
    || template.sandboxConfig?.sandboxClass !== 1 || template.sandboxConfig.configName !== "gvisor-default") fail("immutable_dedicated_guest_required");
  if (intent.workerOptIn && (!template.workerSelector || !same(template.workerSelector, { matchLabels: { "ate.dev/worker-opt-in": intent.workerOptIn } }))) fail("template_worker_opt_in_unconfirmed");
  await claimed(input);
  return { actorUid: actor.metadata.uid, templateUid: template.metadata.uid, templateRef: { ...actor.actorTemplate },
    currentTemplateUid: actor.status.currentActorTemplateUid, sandboxClass: 1, sandboxConfig: "gvisor-default", container: "guest", image: container.image, guestCommand: [...container.command],
    ...(intent.workerOptIn ? { workerOptIn: intent.workerOptIn } : {}) };
}
function validateManifest(value: unknown): asserts value is ImageManifest {
  const manifest = value as ImageManifest;
  if (!manifest || manifest.version !== 1 || manifest.backend !== "ax" || manifest.platform !== "linux" || !["amd64", "arm64"].includes(manifest.arch)
    || !manifest.executables || !manifest.helpers || !["codex,guest,node", "codeModeHost,codex,guest,node"].includes(Object.keys(manifest.executables).sort().join())
    || Object.keys(manifest.helpers).sort().join() !== Object.keys(HELPERS).sort().join()
    || Object.values(manifest.helpers).some(value => !digest(value))) fail("invalid_image_manifest");
  if (manifest.gitProof && (Object.keys(manifest.gitProof).sort().join() !== "gitExecutableHash,workspaceModuleHash" || !Object.values(manifest.gitProof).every(digest))) fail("invalid_image_manifest");
  for (const identity of Object.values(manifest.executables)) {
    if (!identity || !digest(identity.sha256) || typeof identity.path !== "string" || path.posix.normalize(identity.path) !== identity.path
      || /[\x00-\x1f\x7f]/.test(identity.path) || Object.keys(identity).sort().join() !== "path,sha256") fail("invalid_image_manifest");
  }
  const triple = manifest.arch === "amd64" ? "x86_64" : "aarch64";
  const nativeSuffixes = ["codex/codex", "bin/codex"].map(leaf => `/vendor/${triple}-unknown-linux-musl/${leaf}`);
  if (!manifest.executables.codex.path.startsWith("/pnpm/global/5/") || !nativeSuffixes.some(suffix => manifest.executables.codex.path.endsWith(suffix))
    || manifest.executables.node.path !== "/usr/local/bin/node" || manifest.executables.guest.path !== GUEST
    || (manifest.executables.codeModeHost && manifest.executables.codeModeHost.path !== path.posix.join(path.posix.dirname(manifest.executables.codex.path), "codex-code-mode-host"))) fail("invalid_image_executable_path");
}
async function readImage(input: Scope, ref: AxTaskRef): Promise<{ manifest: ImageManifest; hash: string }> {
  const bytes = await readBounded(input, ref, MANIFEST, 64 * 1024);
  let manifest: unknown;
  try { manifest = JSON.parse(bytes.toString("utf8")); } catch { fail("invalid_image_manifest"); }
  validateManifest(manifest);
  for (const identity of Object.values(manifest.executables)) {
    if (await readDigest(input, ref, identity.path, 512 * 1024 * 1024) !== identity.sha256) fail("image_executable_hash_changed");
  }
  for (const [key, filename] of Object.entries(HELPERS)) {
    if (await readDigest(input, ref, `/opt/ci-agent/${filename}`, 1024 * 1024) !== manifest.helpers[key as keyof typeof HELPERS]) fail("image_helper_hash_changed");
  }
  if (manifest.gitProof) {
    if (await readDigest(input, ref, "/opt/ci-agent/ax-workspace.mjs", 1024 * 1024) !== manifest.gitProof.workspaceModuleHash
      || await readDigest(input, ref, "/usr/bin/git", 64 * 1024 * 1024) !== manifest.gitProof.gitExecutableHash) fail("image_git_proof_changed");
  }
  if (!bytes.equals(await readBounded(input, ref, MANIFEST, 64 * 1024))) fail("image_manifest_changed_during_attestation");
  await claimed(input);
  return { manifest: structuredClone(manifest), hash: createHash("sha256").update(bytes).digest("hex") };
}
/** Names the fixed image file that could not be read (never the Guest's
 * message); a size limit keeps its own code. */
function readFailure(error: unknown, filename: string): never {
  if (error instanceof Error && error.message === "AX controlled backend: image_file_limit") throw error;
  fail(`image_file_read_failed (${path.posix.basename(filename)})`);
}
async function readBounded(input: Scope, ref: AxTaskRef, filename: string, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []; let bytes = 0;
  try { for await (const chunk of input.guest.readFile(ref, filename, input.signal, IMAGE_ATTESTATION_READ_TIMEOUT_MS)) {
    bytes += chunk.length; if (bytes > limit) fail("image_file_limit"); chunks.push(Buffer.from(chunk));
  } } catch (error) { readFailure(error, filename); }
  if (!bytes) fail("empty_image_file");
  return Buffer.concat(chunks);
}
async function readDigest(input: Scope, ref: AxTaskRef, filename: string, limit: number): Promise<string> {
  const hash = createHash("sha256"); let bytes = 0;
  try { for await (const chunk of input.guest.readFile(ref, filename, input.signal, IMAGE_ATTESTATION_READ_TIMEOUT_MS)) {
    bytes += chunk.length; if (bytes > limit) fail("image_file_limit"); hash.update(chunk);
  } } catch (error) { readFailure(error, filename); }
  if (!bytes) fail("empty_image_file");
  return hash.digest("hex");
}
