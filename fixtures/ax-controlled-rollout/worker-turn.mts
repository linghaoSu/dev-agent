import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import type { Task } from "../../packages/shared/src/index.ts";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCodexNativeOAuthCredentialDelivery, createCopilotCredentialDelivery, createCredentialDeliveryRegistry } from "../../apps/server/src/credential-delivery.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import { writeCredentialMaterial } from "../../apps/server/src/credential-storage.ts";
import { GitLabContextProvider } from "../../apps/server/src/gitlab-context.ts";
import { enqueueWithQueuedStatusNote } from "../../apps/server/src/http/task-enqueue.ts";
import { hasWriteScope, type GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import type { SessionManager } from "../../apps/server/src/session.ts";
import { databaseClock, PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { suspendIdleAxTaskSandboxes } from "../../apps/server/src/runtime/ax/task/retention.ts";
import { providerResolvedFromTask } from "../../apps/server/src/provider-config.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { loadAxBackend, workerCredentialHooks } from "../../apps/server/src/startup-steps.ts";
import { TaskControlError } from "../../apps/server/src/task-control.ts";
import { CONTROLLED_BOOTSTRAP_RECEIPT_MS, CONTROLLED_BRIDGE_READY_MS, type ControlledRuntimeRecord } from "../../apps/server/src/task-control-runtime.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";
import { defaultTaskHandlers } from "../../tests/helpers/enforce-worker.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const appTemp = await mkdtemp(path.join(tmpdir(), "controlled-rollout-worker-"));
const credentialRoot = path.join(appTemp, "credentials");
const withNativeWebtty = process.env.FIXTURE_NATIVE_WEBTTY === "1";
const config = loadConfig({
  ...process.env, GITLAB_FE_PR_TOKEN: "synthetic-gitlab-key",
  CREDENTIALS_ROOT: credentialRoot, CREDENTIALS_ROOT_HOST: credentialRoot,
  WORKSPACE_ROOT: path.join(appTemp, "workspaces"),
});
assert(config.credentialsRoot && config.databaseUrl && config.ax?.substrateAddress && config.taskControl);
assert.equal(config.credentialsRoot, credentialRoot);
assert.equal(config.credentialsRootHost, credentialRoot);
assert.equal(config.runnerBackend, "docker");
assert.deepEqual(config.axProjects, ["123"]);
assert.equal(config.gitlabUrl, "http://git-fixture.ax-controlled-rollout.svc.cluster.local:8080");
assert.equal(new URL(config.databaseUrl).hostname, "127.0.0.1");
assert.equal(config.ax.atespace, "ax-controlled-rollout");
assert(config.ax.socksProxyFile && !config.ax.httpProxy, "The Worker must use the existing private SOCKS setting");
assert.match(config.ax.image, /^localhost:5001\/ax-controlled-rollout-native@sha256:[a-f0-9]{64}$/);
const loopback = (address: string | undefined) => {
  assert(address && /^127[.]0[.]0[.]1:[0-9]+$/.test(address));
  return `http://${address}`;
};
const hostGitLab = loopback(process.env.FIXTURE_GITLAB_ADDRESS);
const fixtureAtespace = config.ax.atespace;
const substrate = new AxSubstrateReadClient({
  address: config.ax.substrateAddress, caFile: config.ax.substrateCaFile,
  tokenFile: config.ax.substrateTokenFile, authority: config.ax.substrateAuthority,
});
const fixtureWire = loopback(process.env.FIXTURE_NATIVE_RECEIPT_ADDRESS);
const fixtureRouter = loopback(process.env.AX_GUEST_ADDRESS);
const redis = new URL(loopback(process.env.FIXTURE_REDIS_ADDRESS));
const queue = createTaskQueue(`redis://${redis.host}/1`, { name: "ax-controlled-rollout", concurrency: withNativeWebtty ? 1 : 2 });
const prisma = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
const client = new GitLabClient({ baseUrl: hostGitLab, token: config.gitlabToken });
const reporter = withNativeWebtty ? new GitLabReporter(client, "http://127.0.0.1") : undefined;
const contextProvider = new GitLabContextProvider(client);
const deliveryDeps = { config, tokens: createProxyTaskTokenService(store) };
const credentialDelivery = createCopilotCredentialDelivery(deliveryDeps);
let backend: Awaited<ReturnType<typeof loadAxBackend>>;
let failed = false;

async function within<T>(name: string, ms: number, operation: Promise<T>): Promise<T> {
  const deadline = new AbortController();
  try {
    return await Promise.race([operation, sleep(ms, undefined, { signal: deadline.signal }).then(() => {
      throw new Error(`Worker fixture timed out during ${name}`);
    })]);
  } finally {
    deadline.abort();
  }
}

let stage = "synthetic GitLab identity";
try {
  console.log(`Worker fixture: ${stage}`);
  const fixture = await fetch(`${hostGitLab}/receipt`).then(async response => {
    assert(response.ok);
    return response.json() as Promise<{ head: string; base: string }>;
  });
  assert.match(fixture.head, /^[a-f0-9]{40}$/);
  assert.notEqual(fixture.head, fixture.base);
  assert.equal((await client.getUser(1))?.state, "active");
  assert.equal((await client.getProjectMemberAll(123, 1))?.access_level, 40);
  stage = "synthetic credential persistence";
  console.log(`Worker fixture: ${stage}`);
  const credential = await store.createCredential({ method: "apikey", agent: "codex", label: "Synthetic native key",
    ownerGitlabUserId: 1, ownerUsername: "fixture", storageDir: "native-fixture", verifiedOk: true,
    verifiedAt: new Date().toISOString() });
  await writeCredentialMaterial(path.join(config.credentialsRoot, "native-fixture"), "codex", "apiKey", "fixture-native-api-key");
  const nativeApiKeyBinding = await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "codex",
    targetKind: "project", targetRef: "123", boundByUserId: 1 });

  stage = "AX backend construction";
  console.log(`Worker fixture: ${stage}`);
  backend = await within(stage, 45_000, loadAxBackend(config, store, { credentialDelivery }));
  assert(backend?.worker.controlled);
  let fixtureTaskId: string | undefined;
  const kubectl = promisify(execFile);
  const failedReadSamples = new Set<number>();
  let initialFailureActorUid: string | undefined;
  let initialFailurePodUid: string | undefined;
  let failureSamples: Promise<void> = Promise.resolve();
  function sampleReadFailure(actorName: string, code: 13 | 14) {
    if (!fixtureTaskId || failedReadSamples.has(code) || !/^ci-agent-[a-f0-9]{40}$/.test(actorName)) return;
    const taskId = fixtureTaskId;
    failedReadSamples.add(code);
    failureSamples = failureSamples.then(async () => {
      const task = await within("Guest failure task lookup", 2_500, store.getTask(taskId));
      const sandbox = (task?.payload as { runnerSandbox?: { name?: string; atespace?: string } } | undefined)?.runnerSandbox;
      if (sandbox?.name !== actorName || sandbox.atespace !== fixtureAtespace) return;
      const signal = AbortSignal.timeout(2_500);
      const actor = await substrate.getActor({ name: actorName, atespace: fixtureAtespace }, signal);
      const assignment = actor?.status.workerAssignment;
      if (actor?.metadata.name !== actorName || actor.metadata.atespace !== fixtureAtespace || !actor.metadata.uid || !assignment) {
        console.log(`Worker Guest read failure routing grpcCode=${code} exactAssignment=false`);
        return;
      }
      const worker = await substrate.getWorker(assignment.worker.name, signal);
      const uid = worker?.workerPodUid;
      if (!uid || uid !== assignment.workerPodUid || !/^[a-f0-9-]{36}$/.test(uid)) return;
      const sameActor = initialFailureActorUid === undefined ? null : initialFailureActorUid === actor.metadata.uid;
      initialFailureActorUid ??= actor.metadata.uid;
      const sameWorkerPod = initialFailurePodUid === undefined ? null : initialFailurePodUid === uid;
      initialFailurePodUid ??= uid;
      const { workerNamespace, workerPod } = assignment;
      if (!workerNamespace || !workerPod) {
        console.log(`Worker Guest read failure routing grpcCode=${code} status=missing_pod_reference`);
        return;
      }
      const get = async (...args: string[]) => {
        const { stdout } = await kubectl("kubectl", ["--context", "kind-ax-data-cache", "-n", workerNamespace,
          "get", ...args, "-o", "json"], { timeout: 2_500, maxBuffer: 2 * 1024 * 1024 });
        return stdout.trim() ? JSON.parse(stdout) : undefined;
      };
      const [observedPod, events] = await Promise.all([
        get("pod", workerPod, "--ignore-not-found"),
        get("events", "--field-selector", `involvedObject.uid=${uid}`).catch(() => undefined),
      ]);
      type Termination = { reason?: string; exitCode?: number };
      type WorkerPod = { metadata: { uid: string }; status?: { phase?: string; reason?: string; containerStatuses?: Array<{
        ready?: boolean; restartCount?: number; state?: { terminated?: Termination }; lastState?: { terminated?: Termination };
      }> } };
      const pod = observedPod?.metadata.uid === uid ? observedPod as WorkerPod : undefined;
      const reason = (value?: string) => value && [
        "OOMKilled", "Error", "Completed", "ContainerCannotRun", "Evicted", "Killing",
        "BackOff", "Unhealthy", "NodeNotReady", "Preempting", "Failed", "MemoryPressure",
      ].includes(value) ? value : value ? "other" : "none";
      const termination = (state?: Termination) => state ? { reason: reason(state.reason), exitCode: state.exitCode } : undefined;
      console.log("Worker Guest read failure routing", JSON.stringify({
        grpcCode: code, exactAssignment: true, actorState: actor.status.state, sameActor, sameWorkerPod,
        workerPodPresent: Boolean(pod), podReason: reason(pod?.status?.reason),
        podRunning: pod?.status?.phase === "Running",
        containers: pod?.status?.containerStatuses?.map(container => ({
          ready: container.ready === true, restarts: container.restartCount,
          terminated: termination(container.state?.terminated), previousTermination: termination(container.lastState?.terminated),
        })),
        events: events?.items.map((event: { reason?: string }) => reason(event.reason)),
      }));
    }).catch(() => console.log(`Worker Guest read failure routing grpcCode=${code} status=unavailable`));
  }
  const controlStore = backend.worker.controlled.store;
  const registerInitialTurn = controlStore.registerInitialTurn.bind(controlStore);
  controlStore.registerInitialTurn = async input => {
    if (input.taskId !== fixtureTaskId) return registerInitialTurn(input);
    const started = performance.now();
    console.log("Worker TaskControl initial registration entered");
    try {
      const state = await registerInitialTurn(input);
      console.log(`Worker TaskControl initial registration committed elapsedMs=${Math.round(performance.now() - started)}`);
      return state;
    } catch (error) {
      const kind = error instanceof TaskControlError && /^[a-z_]{1,64}$/u.test(error.code) ? error.code :
        error instanceof Error && /(?:timed out|deadline)/iu.test(error.message) ? "deadline" : "other";
      console.log(`Worker TaskControl initial registration failed kind=${kind} elapsedMs=${Math.round(performance.now() - started)}`);
      throw error;
    }
  };
  const guest = backend.worker.guest;
  const readGuest = guest.readFile.bind(guest);
  guest.readFile = async function* (...args: Parameters<typeof readGuest>) {
    const filename = path.posix.basename(args[1]);
    const attestation = /^(codex|node|ax-task-runner|git|codex-code-mode-host|codex-controlled-image-pins[.]json|(?:ax-(?:execute|workspace|codex-session-server|codex-session-relay)|codex-controlled-(?:bridge|quiescence|environment))[.]mjs)$/.test(filename);
    const stageFile = args[0].atespace === fixtureAtespace && args[1].startsWith("/workspace/") &&
      (filename === "request.json" ? "sealed-request" : filename === "auth.json" && args[1].includes("/private/") ? "native-auth" : undefined);
    const started = performance.now();
    if (attestation) console.log(`Worker Guest ReadFile start target=${filename}`);
    if (stageFile) console.log(`Worker Guest ReadFile start kind=${stageFile}`);
    let bytes = 0;
    try {
      for await (const chunk of readGuest(...args)) {
        if (attestation) bytes += chunk.length;
        yield chunk;
      }
      if (attestation) console.log(`Worker Guest ReadFile complete target=${filename} bytes=${bytes}`);
      if (stageFile) console.log(`Worker Guest ReadFile complete kind=${stageFile} elapsedMs=${Math.round(performance.now() - started)}`);
    } catch (error) {
      const candidate = error && typeof error === "object" && "code" in error ? error.code : undefined;
      const code = typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 0 && candidate <= 16 ? candidate : "unknown";
      if (attestation) console.log(`Worker Guest ReadFile failed target=${filename} grpcCode=${code}`);
      if (attestation && (code === 13 || code === 14) && args[0].atespace === fixtureAtespace) {
        sampleReadFailure(args[0].name, code);
      }
      if (stageFile) console.log(`Worker Guest ReadFile failed kind=${stageFile} grpcCode=${code} aborted=${args[2]?.aborted === true} elapsedMs=${Math.round(performance.now() - started)}`);
      throw error;
    }
  };
  let dockerCommands = 0;
  const docker = new DockerAgentRunner(async () => {
    dockerCommands++;
    throw new Error("Synthetic rollout fixture does not run Docker commands");
  });
  // This leg tests an AX controlled turn. A Docker attempt for the listed task
  // is an unexpected side effect and must fail before it launches.
  const unexpectedDocker = () => {
    dockerCommands++;
    throw new Error("Synthetic rollout fixture does not launch a Docker agent");
  };
  docker.executePrompt = unexpectedDocker;
  docker.executePromptInContainer = unexpectedDocker;
  docker.ensurePersistentContainer = unexpectedDocker;

  const workspaceProvider = new WorkspaceProvider({ gitlabUrl: hostGitLab, gitlabToken: config.gitlabToken,
    gitlabUsername: config.botUsername, defaultBranch: config.defaultBranch, workspaceRoot: config.workspaceRoot });
  let sessionOwner: { sessions: SessionManager; auth: GitLabUserAuth } | undefined;
  const worker = createWorkerForQueue({ store, config, runner: docker, queue, axRollout: backend.worker,
    credentialDelivery, gitlabClient: client, contextProvider, workspaceProvider, reporter,
    ...(!withNativeWebtty ? { credentialDeliveries: createCredentialDeliveryRegistry([
      credentialDelivery, createCodexNativeOAuthCredentialDelivery(deliveryDeps),
    ]) } : {}),
    taskHandlers: defaultTaskHandlers(store, config, { gitlabClient: client }),
    ...workerCredentialHooks({ store, gitlab: client, cache: createCredentialResolverCache(), config }),
  });
  const ordinaryConfig = { ...config, taskControl: undefined };
  const { controlled: _controlled, backendStop: _backendStop, ...ordinaryRuntime } = backend.worker;
  const ordinaryWorker = withNativeWebtty ? createWorkerForQueue({ store, config: ordinaryConfig, runner: docker, queue, axRollout: ordinaryRuntime,
    credentialDelivery, gitlabClient: client, contextProvider, workspaceProvider, reporter,
    liveQuestionChannel: (scope, signal) => sessionOwner?.sessions.liveQuestionChannel(scope, signal) ?? Promise.resolve(undefined),
    userAuth: { authenticateUserId: id => sessionOwner?.auth.authenticateUserId(id) ?? Promise.resolve(undefined), hasWriteScope },
    taskHandlers: defaultTaskHandlers(store, ordinaryConfig, { gitlabClient: client }),
    ...workerCredentialHooks({ store, gitlab: client, cache: createCredentialResolverCache(), config: ordinaryConfig }),
  }) : undefined;
  let ordinaryReviewId: string | undefined;
  const finished = new Set<string>();
  queue.start(async id => {
    const liveQuestion = ordinaryWorker && sessionOwner && (await store.getTask(id))?.trigger === "SESSION_ASK";
    const owner = id === ordinaryReviewId || liveQuestion ? ordinaryWorker : worker;
    assert(owner);
    await owner.processTask(id);
    finished.add(id);
  });

  const project = { id: 123, pathWithNamespace: "synthetic/project", defaultBranch: "main" };
  const mergeRequest = { iid: 1, title: "Synthetic controlled rollout", sourceBranch: "fixture-change", targetBranch: "main" };
  const { task } = await store.reserveMergeRequestReviewTask({
    trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" }, project, mergeRequest,
    triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: { object_kind: "merge_request" }, headSha: fixture.head,
  });
  fixtureTaskId = task.id;
  assert.equal(task.status, "PENDING");
  assert.equal(savedRunnerRoute(task), undefined);
  let requireCliRecovery: ((terminal: Task) => void) | undefined;
  if (withNativeWebtty) {
    const { verifyControlledCliRecovery } = await import("./controlled-cli-recovery.mts");
    requireCliRecovery = verifyControlledCliRecovery({ config: { ...config, redisUrl: `redis://${redis.host}/1` },
      store, queue, runner: docker, gitlabClient: client, hostGitLab, taskId: task.id }, backend.worker);
  }
  async function readWire() {
    const read = async (endpoint: string, fields: string[]) => fetch(`${fixtureWire}/${endpoint}`, {
      redirect: "error", signal: AbortSignal.timeout(3_000),
    }).then(async response => {
      if (!response.ok) return undefined;
      const data = await response.json() as Record<string, unknown>;
      return Object.fromEntries(fields.map(key => [key, Number.isSafeInteger(data[key]) ? data[key] : "unavailable"]));
    }).catch(() => undefined);
    const [transport, receipt] = await Promise.all([
      read("diagnostics", ["connect", "denied", "deniedProtocol", "deniedHostname", "deniedPort",
        "deniedExpectedModel", "deniedKnownTelemetry", "deniedAlternateModel", "deniedOtherHostname", "tls", "tlsErrors", "tlsHttp1OrDefault", "requests", "postResponses", "postModelMatch",
        "postResponseCreateType", "unauthorized", "upgrades", "upgradeResponses", "upgradeAuthenticated",
        "upgradeWebSocket13", "upgradeUnexpectedBytes", "upgrade426Flushed", "upgradeCleanClose", "upgradeUncleanClose"]),
      read("receipt", ["responseCount"]),
    ]);
    return { transport, receipt };
  }
  const wireBaseline = await readWire();
  assert.equal(wireBaseline.transport?.denied, 1, "The fixed SOCKS responder must reject the non-fixture destination");
  assert.equal(wireBaseline.transport?.deniedHostname, 1);
  assert.equal(wireBaseline.transport?.connect, 0, "No tunnel may reach the TLS fixture before the Worker turn");
  stage = "listed task enqueue";
  console.log(`Worker fixture: ${stage}`);
  await within(stage, 15_000, queue.enqueue(task.id));

  async function readActorIdentity(name: string) {
    const signal = AbortSignal.timeout(3_000);
    const actor = await substrate.getActor({ name, atespace: fixtureAtespace }, signal);
    if (!actor) return { available: false };
    const template = await substrate.getActorTemplate(actor.actorTemplate, signal);
    const assignment = actor.status.workerAssignment;
    const worker = assignment ? await substrate.getWorker(assignment.worker.name, signal) : undefined;
    return {
      available: true,
      state: actor.status.state,
      exactActor: actor.metadata.name === name && actor.metadata.atespace === fixtureAtespace,
      dedicatedTemplate: actor.actorTemplate.atespace === fixtureAtespace && actor.actorTemplate.name.startsWith(`${name}-tmpl-`),
      templateUidMatches: Boolean(template?.metadata.uid && actor.status.currentActorTemplateUid === template.metadata.uid),
      exactImage: template?.containers.length === 1 && template.containers[0]?.image === config.ax!.image,
      workerMatched: Boolean(worker?.workerPodUid && worker.workerPodUid === assignment?.workerPodUid),
    };
  }
  async function observeCompletion(terminal: Task) {
    const control = await backend!.worker.controlled!.store.get(terminal.id);
    const checkpoint = terminal.runnerExecution as (NonNullable<Task["runnerExecution"]> & {
      controlledRuntime?: ControlledRuntimeRecord;
    }) | undefined;
    const runtime = checkpoint?.controlledRuntime;
    const reason = (terminal.payload as { axRecoveryRetention?: { reason?: string } } | undefined)?.axRecoveryRetention?.reason ?? "";
    const transportCode = /(?:^|: )(\d{1,2}) (CANCELLED|UNKNOWN|DEADLINE_EXCEEDED|NOT_FOUND|RESOURCE_EXHAUSTED|INTERNAL|UNAVAILABLE)(?=:|$)/.exec(reason);
    const completionProblem = [/ended without an exit receipt/i, /start is unconfirmed/i, /workspace preparation/i]
      .find(pattern => pattern.test(reason))?.source;
    const reservationCount = await prisma.axCredentialReservation.count({ where: { taskId: terminal.id } });
    const issuedGrants = await prisma.proxyTaskToken.count({ where: { taskId: terminal.id } });
    const scopedRequests = stage === "concurrent scoped controlled OAuth"
      ? await fetch(`${fixtureWire}/scoped-controlled-receipt`, { signal: AbortSignal.timeout(3_000) })
        .then(async response => {
          const receipts = await response.json() as Array<{ requests: number }>;
          return receipts.map(receipt => receipt.requests);
        }, () => undefined)
        .catch(() => undefined)
      : undefined;
    console.error("Worker fixture completion evidence", JSON.stringify({
      iid: terminal.mergeRequest?.iid, status: terminal.status, executionPhase: terminal.runnerExecution?.phase,
      runtimePhase: runtime?.phase, initialize: runtime?.initialize.state,
      threadStart: runtime?.threadStart.state, frozen: Boolean(runtime?.frozen),
      transportCode: transportCode?.[1], completionProblem, reservationCount, issuedGrants, scopedRequests,
      exitCode: terminal.runnerExecution?.exitCode, initial: control?.initial?.phase,
      turn: control?.activeTurn?.status, completion: Boolean(control?.completion),
      wire: await readWire(),
    }));
  }

  const awaitTerminal = async (id: string, budgetMs = 120_000) => {
    let last = "", lastSide = "";
    let firstRetention = false;
    const safe = (value?: string) => value && /^[a-zA-Z0-9_-]{1,50}$/.test(value) ? value : "none";
    let latest: Task | undefined;
    const deadline = Date.now() + budgetMs;
    for (let attempt = 0; Date.now() < deadline; attempt++) {
      const current = await within("Task state read", 5_000, store.getTask(id));
      assert(current, "Queued fixture task must remain queryable");
      latest = current;
      const payload = current.payload as {
        runnerControlledBackend?: { state?: string };
        runnerSandbox?: { name?: string; atespace?: string };
        axRecoveryRetention?: { count?: number; reason?: string };
      } | undefined;
      const checkpoint = current.runnerExecution;
      const state = `${current.status}/${current.workerPhase ?? "none"} controlled=${safe(payload?.runnerControlledBackend?.state)}`
        + ` sandbox=${Boolean(payload?.runnerSandbox)} workspace=${Boolean(current.workspacePath)}`
        + ` retention=${Number.isSafeInteger(payload?.axRecoveryRetention?.count) ? payload?.axRecoveryRetention?.count : 0}`
        + ` execution=${safe(checkpoint?.phase)}`;
      const route = payload?.runnerSandbox;
      if (attempt % 12 === 0 && route?.name && /^ci-agent-[0-9a-f]{40}$/.test(route.name) && route.atespace === fixtureAtespace) {
        const observed = await within("AX Task state", 3_000, backend!.worker.client.getTask({
          name: route.name, atespace: route.atespace,
        }, AbortSignal.timeout(2_500))).then(task => ({
          phase: safe(task?.status?.phase),
          conditions: task?.status?.conditions?.map(condition => safe(condition.reason)) ?? [],
        }), () => ({ error: "AX Task status unavailable" }));
        const routedReadiness = await fetch(`${fixtureRouter}/readyz?check=workspace`, {
          headers: { "ate-target-actor": `${route.atespace}/${route.name}` },
          redirect: "error", signal: AbortSignal.timeout(2_500),
        }).then(async response => {
          await response.body?.cancel();
          return response.status;
        }, () => "unavailable");
        const identity = await readActorIdentity(route.name).catch(() => ({ available: false }));
        const side = JSON.stringify({ ...observed, routedReadiness, identity });
        if (side !== lastSide) console.log(`Worker fixture: ${stage} AX Task ${side}`);
        lastSide = side;
      }
      if (state !== last) {
        console.log(`Worker fixture: ${stage} state=${state}`);
        const reason = payload?.axRecoveryRetention?.reason;
        if (reason && !firstRetention) {
          firstRetention = true;
          const code = /^AX controlled backend: ([a-z_]{1,80})(?: \(([a-zA-Z0-9_.-]{1,70})\))?$/.exec(reason);
          const runtimeCode = /^Controlled task execution pending: (controlled_worker_[a-z_]{1,48})(?: \(([a-z_]{1,48})(?:: [^)]*)?\))?$/u.exec(reason);
          const known = code ?? runtimeCode;
          console.log(`Worker preparation retention reason=${known ? JSON.stringify(known.slice(1).filter(Boolean)) : "unclassified"}`);
        }
      }
      last = state;
      if (!["PENDING", "RUNNING"].includes(current.status)) {
        if (id !== task.id && current.status !== "COMPLETED") {
          await observeCompletion(current).catch(() => console.error("Worker completion evidence unavailable"));
        }
        return current;
      }
      await sleep(1000);
    }
    if (latest && id === task.id) await failureSamples;
    if (latest) await observeCompletion(latest).catch(() => console.error("Worker completion evidence unavailable"));
    throw new Error("Synthetic Worker task did not reach a terminal state");
  };
  stage = "listed task completion";
  const terminal = await awaitTerminal(task.id);
  if (terminal.status !== "COMPLETED") await observeCompletion(terminal);
  assert.equal(terminal.status, "COMPLETED");
  requireCliRecovery?.(terminal);
  assert.equal(dockerCommands, 0);
  assert.equal(savedRunnerRoute(terminal), "ax");
  assert.equal(terminal?.headSha, fixture.head);
  const control = await backend.worker.controlled.store.get(task.id);
  assert.equal(control?.launch.backend, "ax");
  assert(control?.completion);
  const payload = terminal?.payload as { runnerControlledBackend?: { ref?: { name: string }; receipt?: { creation?: { actorUid?: string; templateUid?: string; image?: string } } } } | undefined;
  const creation = payload?.runnerControlledBackend?.receipt?.creation;
  const actorName = payload?.runnerControlledBackend?.ref?.name;
  const egressCheck = process.env.FIXTURE_EGRESS_CHECK;
  assert(actorName && egressCheck);

  assert(creation?.actorUid && creation.templateUid);
  assert.equal(creation.image, config.ax.image);
  execFileSync(egressCheck, [actorName, creation.actorUid], { stdio: "inherit", timeout: 25_000 });
  const wire = await fetch(`${fixtureWire}/receipt`).then(response => response.json());
  assert.deepEqual(wire, { responseCount: 1 });
  const nativeCounts = (await readWire()).transport;
  assert(nativeCounts && ["connect", "tls", "requests", "denied"]
    .every(key => typeof nativeCounts[key] === "number" && nativeCounts[key] > 0),
  "The fixed SOCKS responder must record the native tunnel, TLS, HTTP, and a rejected non-fixture destination");
  assert.equal(nativeCounts.tlsErrors, 0);
  assert((await store.getLogs(task.id)).some(log => log.stream === "stdout" && log.message.includes("SYNTHETIC_CONTROLLED_RESULT")),
    "The synthetic model response did not reach the original Task log");
  const reservations = await prisma.axCredentialReservation.count({ where: { taskId: task.id } });
  assert.equal(reservations, 0);
  console.log("Listed Worker completed with the original AX execution, one response, no credential reservations and verified egress");
  const { task: noCredential } = await store.reserveMergeRequestReviewTask({
    trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
    project: { ...project, id: 456, pathWithNamespace: "synthetic/unbound" }, mergeRequest,
    triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: { object_kind: "merge_request" }, headSha: fixture.head,
  });
  stage = "unbound task admission";
  await within(stage, 15_000, queue.enqueue(noCredential.id));
  const refused = await awaitTerminal(noCredential.id);
  assert.equal(refused.status, "BLOCKED_CREDENTIAL_SCOPE");
  assert.equal(savedRunnerRoute(refused), undefined);
  assert.equal(await backend.worker.controlled.store.get(refused.id), undefined);
  assert.equal(dockerCommands, 0);

  await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "codex",
    targetKind: "project", targetRef: "457", boundByUserId: 1 });
  const { task: unlisted } = await store.reserveMergeRequestReviewTask({
    trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
    project: { ...project, id: 457, pathWithNamespace: "synthetic/unlisted" }, mergeRequest,
    triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: { object_kind: "merge_request" }, headSha: fixture.head,
  });
  assert.equal(savedRunnerRoute(unlisted), undefined);
  stage = "unlisted task enqueue";
  console.log(`Worker fixture: ${stage}`);
  await within(stage, 15_000, queue.enqueue(unlisted.id));
  stage = "unlisted task completion";
  const unlistedResult = await awaitTerminal(unlisted.id);
  assert.equal(savedRunnerRoute(unlistedResult), "docker");
  assert.equal(unlistedResult.runnerExecution, undefined);
  assert.equal((unlistedResult.payload as { runnerSandbox?: unknown } | undefined)?.runnerSandbox, undefined);
  assert.equal(await prisma.axCredentialReservation.count({ where: { taskId: unlisted.id } }), 0);
  assert.equal(await backend.worker.controlled.store.get(unlisted.id), undefined);
  assert.deepEqual(await fetch(`${fixtureWire}/receipt`).then(response => response.json()), { responseCount: 1 });

  if (!withNativeWebtty) {
    stage = "concurrent scoped controlled OAuth";
    await suspendIdleAxTaskSandboxes(prisma, backend.worker.client, {
      completedBefore: await databaseClock(prisma), max: 4, settled: new Set(), suspendTimeoutMs: 30_000,
      onError(error) { throw error; },
    });
    // Only the synthetic gateway uses the fixture's fixed TLS responder.
    // Production bypasses its own public hostname because that route is directly reachable.
    const fixtureGatewayHost = "api.openai.com";
    config.publicBaseUrl = `https://${fixtureGatewayHost}`;
    const runControlled = backend.worker.controlled.run;
    backend.worker.controlled.run = (task, input) => {
      const env = { ...input.options.env };
      for (const key of ["NO_PROXY", "no_proxy"]) {
        if (env[key]) env[key] = env[key].split(",").filter(host => host !== fixtureGatewayHost).join(",");
      }
      return runControlled(task, { ...input, options: { ...input.options, env } });
    };
    const oauth = await store.createCredential({ method: "oauth", agent: "codex", label: "Synthetic scoped controlled OAuth",
      ownerGitlabUserId: 1, ownerUsername: "fixture", verifiedOk: true, verifiedAt: new Date().toISOString() });
    assert(await store.deleteCredentialBinding(nativeApiKeyBinding.id));
    await store.createCredentialBinding({ credentialId: oauth.id, runnerAgent: "codex",
      targetKind: "project", targetRef: "123", boundByUserId: 1 });
    const pair = await Promise.all([2, 3].map(iid => store.reserveMergeRequestReviewTask({
      trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" }, project,
      mergeRequest: { ...mergeRequest, iid }, headSha: fixture.head,
      triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: { object_kind: "merge_request" },
    })));
    await within(stage, 15_000, Promise.all(pair.map(({ task }) => queue.enqueue(task.id))));
    // Observe a complete bridge startup and both native acknowledgements.
    // Leave time for workspace preparation and Worker reporting around them.
    const overlapBudget = CONTROLLED_BRIDGE_READY_MS + 2 * CONTROLLED_BOOTSTRAP_RECEIPT_MS + 60_000;
    const results = await Promise.all(pair.map(({ task }) => awaitTerminal(task.id, overlapBudget)));
    const cleanupDeadline = Date.now() + 30_000;
    while (results.some(result => !finished.has(result.id))) {
      assert(Date.now() < cleanupDeadline, "Controlled OAuth task cleanup did not settle");
      await sleep(100);
    }
    const wireGrants = await fetch(`${fixtureWire}/scoped-controlled-receipt`).then(response => response.json());
    assert.equal(wireGrants.length, 2);
    for (const result of results) {
      assert.equal(result.status, "COMPLETED", result.errorMessage);
      assert.equal(providerResolvedFromTask(result)?.gateway, "codex-native-oauth");
      assert.equal(providerResolvedFromTask(result)?.credentialId, oauth.id);
      const controlled = await backend.worker.controlled.store.get(result.id);
      assert.equal(controlled?.launch.provider, "custom");
      assert(controlled?.completion);
      assert((result.payload as { runnerControlledStop?: unknown }).runnerControlledStop);
      assert.equal(await prisma.axCredentialReservation.count({ where: { taskId: result.id } }), 0);
      const grants = await prisma.proxyTaskToken.findMany({ where: { taskId: result.id } });
      assert.equal(grants.length, 1);
      assert(grants[0].revokedAt, "Terminal task must revoke its model grant");
      assert(wireGrants.some((entry: { tokenHash: string; credentialId: string; requests: number }) =>
        entry.tokenHash === grants[0].tokenHash && entry.credentialId === oauth.id && entry.requests === 1));
    }
    console.log("Controlled AX OAuth verified two overlapping turns, distinct scoped grants and retirement");
  }

  if (withNativeWebtty) {
    stage = "ordinary review template source";
    const reportDeadline = Date.now() + 30_000;
    while (!finished.has(task.id) || (await store.getTask(task.id))?.reportStatus !== "REPORTED") {
      assert(Date.now() < reportDeadline, "Controlled review reporter did not settle before the ordinary review");
      await sleep(100);
    }
    const cutoff = await databaseClock(prisma);
    await suspendIdleAxTaskSandboxes(prisma, backend.worker.client, { completedBefore: cutoff, routeOnlySettledBefore: cutoff,
      max: 4, settled: new Set(), suspendTimeoutMs: 30_000,
      onError(error) { throw error; } });
    const oauth = await store.createCredential({ method: "oauth", agent: "codex", label: "Synthetic ordinary Codex account",
      ownerGitlabUserId: 1, ownerUsername: "fixture", storageDir: "native-oauth-fixture", verifiedOk: true,
      verifiedAt: new Date().toISOString() });
    const encoded = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
    const account = "fixture-native-oauth-account";
    const idToken = `${encoded({ alg: "none", typ: "JWT" })}.${encoded({
      email: "fixture@example.com", "https://api.openai.com/auth": {
        chatgpt_plan_type: "pro", chatgpt_account_id: account, chatgpt_user_id: "fixture-native-user",
      },
    })}.c2ln`;
    await writeCredentialMaterial(path.join(credentialRoot, "native-oauth-fixture"), "codex", "json", JSON.stringify({
      auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
      tokens: { id_token: idToken, access_token: "fixture", refresh_token: "fixture-native-unused-refresh",
        account_id: account },
    }));
    assert(await store.deleteCredentialBinding(nativeApiKeyBinding.id));
    await store.createCredentialBinding({ credentialId: oauth.id, runnerAgent: "codex",
      targetKind: "project", targetRef: "123", boundByUserId: 1 });
    const ordinary = await store.reserveMergeRequestReviewTask({ trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
      project, mergeRequest: { ...mergeRequest, iid: 3, title: "Synthetic ordinary review template source" },
      triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: { object_kind: "merge_request" }, headSha: fixture.head });
    assert(ordinary.task);
    ordinaryReviewId = ordinary.task.id;
    await within(stage, 15_000, enqueueWithQueuedStatusNote(ordinaryReviewId, queue, store, reporter));
    const ordinarySource = await awaitTerminal(ordinaryReviewId);
    if (ordinarySource.status !== "COMPLETED") {
      console.log("Worker fixture ordinary native OAuth failure", JSON.stringify({
        provider: providerResolvedFromTask(ordinarySource)?.actual, method: providerResolvedFromTask(ordinarySource)?.nativeMethod,
        exit: ordinarySource.runnerExecution?.exitCode,
        phase: ordinarySource.runnerExecution?.phase,
      }));
    }
    assert.equal(ordinarySource.status, "COMPLETED");
    assert.equal(savedRunnerRoute(ordinarySource), "ax");
    assert.equal(providerResolvedFromTask(ordinarySource)?.credentialId, oauth.id);
    assert.equal(providerResolvedFromTask(ordinarySource)?.nativeMethod, "oauth");
    assert.equal(await backend.worker.controlled.store.get(ordinaryReviewId), undefined);
    const ordinaryNative = await backend.worker.client.getTask(ordinarySource.runnerExecution!.execution.task);
    assert.deepEqual(ordinaryNative?.spec.command, ["sleep", "infinity"]);
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(project.id) }, {
      perAgent: { codex: { model: "gpt-5.4" } },
    });
    stage = "native WebTTY lifecycle";
    const { verifyHostedWebtty } = await import("./webtty-session.mts");
    await verifyHostedWebtty({ config, taskId: ordinaryReviewId, hostGitLab, fixtureWire, backend, db: prisma, store, substrate,
      queue, runner: docker, workspace: workspaceProvider,
      workerFinished: () => finished.has(ordinaryReviewId!),
      bindWorker(sessions, auth) { sessionOwner = { sessions, auth }; },
      scopedCopilotStarted() { stage = "scoped Copilot OAuth renewal"; },
      async prepareClaudeSource() {
        stage = "ordinary AX Claude source";
        // Bootstrap a real resumable AX workspace with a no-op batch executable.
        // The separate WebTTY app requests the missing Claude executable.
        config.claudeExecutable = "/bin/true";
        const credential = await store.createCredential({ method: "apikey", agent: "claude", label: "Synthetic Claude key",
          ownerGitlabUserId: 1, ownerUsername: "fixture", storageDir: "claude-fixture", verifiedOk: true,
          verifiedAt: new Date().toISOString() });
        await writeCredentialMaterial(path.join(credentialRoot, "claude-fixture"), "claude", "apiKey", "fixture-claude-api-key");
        await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "claude",
          targetKind: "project", targetRef: "123", boundByUserId: 1 });
        const reserved = await store.reserveMergeRequestReviewTask({
          trigger: "SLASH_REVIEW", agent: "claude", command: { kind: "review", scope: "diff" }, project,
          mergeRequest: { ...mergeRequest, iid: 2, title: "Synthetic Claude terminal source" },
          triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: { object_kind: "merge_request" }, headSha: fixture.head,
        });
        assert(reserved.task);
        const id = reserved.task.id;
        await within(stage, 15_000, queue.enqueue(id));
        const source = await awaitTerminal(id);
        assert.equal(savedRunnerRoute(source), "ax");
        stage = "missing Claude WebTTY executable";
        return id;
      } });
  }

  console.log(`Controlled Worker turn completed head=${fixture.head} image=${creation.image} backend=ax requests=1 reservations=0 policy=verified; unbound refused before route claim, eligible unlisted route=docker, no controlled launch`);
} catch (error) {
  failed = true;
  console.error(`Worker fixture failed during ${stage}`);
  // Emit the original failure before graceful cleanup, which waits for active BullMQ jobs.
  console.error(error);
  throw error;
} finally {
  let cleanupFailure: unknown;
  for (const [name, close] of [
    ["queue close", () => queue.close()],
    ["AX backend close", () => backend?.close()],
    ["Substrate diagnostics close", () => substrate.close()],
    ["Prisma disconnect", () => prisma.$disconnect()],
    ["fixture directory cleanup", () => rm(appTemp, { recursive: true, force: true })],
  ] as const) {
    try {
      await within(name, 10_000, Promise.resolve().then(() => close()));
    } catch (error) {
      console.error(`Worker fixture: ${name} did not complete`);
      cleanupFailure ??= error;
    }
  }
  if (!failed && cleanupFailure) throw cleanupFailure;
}
