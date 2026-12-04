import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { taskAxAgentExecutionId } from "../../apps/server/src/ax-task-agent.ts";
import { createTaskRedactor, type Task } from "../../packages/shared/src/index.ts";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import { writeCredentialMaterial } from "../../apps/server/src/credential-storage.ts";
import { GitLabContextProvider } from "../../apps/server/src/gitlab-context.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { loadAxBackend, workerCredentialHooks } from "../../apps/server/src/startup-steps.ts";
import type { ControlledRuntimeRecord } from "../../apps/server/src/task-control-types.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";
import { codexBridgeBindingHash } from "../../packages/runner/src/codex-controlled-bridge.ts";
import { validateCodexControlledEnvironment } from "../../docker/codex-controlled-environment.mjs";
import { defaultTaskHandlers } from "../../tests/helpers/enforce-worker.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const appTemp = await mkdtemp(path.join(tmpdir(), "controlled-rollout-worker-"));
const credentialRoot = path.join(appTemp, "credentials");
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
const queue = createTaskQueue(`redis://${redis.host}/1`, { name: "ax-controlled-rollout", concurrency: 1 });
const prisma = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
const client = new GitLabClient({ baseUrl: hostGitLab, token: config.gitlabToken });
const contextProvider = new GitLabContextProvider(client);
const credentialDelivery = createCopilotCredentialDelivery({ config, tokens: createProxyTaskTokenService(store) });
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
  await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "codex",
    targetKind: "project", targetRef: "123", boundByUserId: 1 });

  stage = "AX backend construction";
  console.log(`Worker fixture: ${stage}`);
  backend = await within(stage, 45_000, loadAxBackend(config, store, { credentialDelivery }));
  assert(backend?.worker.controlled);
  const guest = backend.worker.guest;
  const readGuest = guest.readFile.bind(guest);
  guest.readFile = async function* (...args: Parameters<typeof readGuest>) {
    const filename = path.posix.basename(args[1]);
    const attestation = /^(codex|node|ax-task-runner|git|codex-code-mode-host|codex-controlled-image-pins[.]json|(?:ax-(?:execute|workspace)|codex-controlled-(?:bridge|quiescence|environment))[.]mjs)$/.test(filename);
    if (attestation) console.log(`Worker Guest ReadFile start target=${filename}`);
    let bytes = 0;
    try {
      for await (const chunk of readGuest(...args)) {
        bytes += chunk.length;
        yield chunk;
      }
      if (attestation) console.log(`Worker Guest ReadFile complete target=${filename} bytes=${bytes}`);
    } catch (error) {
      if (attestation) {
        const code = error && typeof error === "object" && "code" in error && Number.isSafeInteger(error.code) ? error.code : "unknown";
        console.log(`Worker Guest ReadFile failed target=${filename} grpcCode=${code}`);
      }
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
  const worker = createWorkerForQueue({ store, config, runner: docker, queue, axRollout: backend.worker,
    credentialDelivery, gitlabClient: client, contextProvider, workspaceProvider,
    taskHandlers: defaultTaskHandlers(store, config, { gitlabClient: client }),
    ...workerCredentialHooks({ store, gitlab: client, cache: createCredentialResolverCache(), config }),
  });
  queue.start(taskId => worker.processTask(taskId));

  const project = { id: 123, pathWithNamespace: "synthetic/project", defaultBranch: "main" };
  const mergeRequest = { iid: 1, title: "Synthetic controlled rollout", sourceBranch: "fixture-change", targetBranch: "main" };
  const { task } = await store.reserveMergeRequestReviewTask({
    trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" }, project, mergeRequest,
    triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: { object_kind: "merge_request" }, headSha: fixture.head,
  });
  assert.equal(task.status, "PENDING");
  assert.equal(savedRunnerRoute(task), undefined);
  async function readWire() {
    const read = async (endpoint: string, fields: string[]) => fetch(`${fixtureWire}/${endpoint}`, {
      redirect: "error", signal: AbortSignal.timeout(3_000),
    }).then(async response => {
      if (!response.ok) return undefined;
      const data = await response.json() as Record<string, unknown>;
      return Object.fromEntries(fields.map(key => [key, Number.isSafeInteger(data[key]) ? data[key] : "unavailable"]));
    }).catch(() => undefined);
    const [transport, receipt] = await Promise.all([
      read("diagnostics", ["connect", "denied", "tls", "tlsErrors", "requests", "upgrades", "unauthorized"]),
      read("receipt", ["responseCount"]),
    ]);
    return { transport, receipt };
  }
  const wireBaseline = await readWire();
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
  async function observeNativeRoute(runtime: ControlledRuntimeRecord) {
    const { plan } = runtime;
    const { execution, bridgeLaunch } = plan;
    const expectedProxy = "http://native-wire.ax-controlled-rollout.svc.cluster.local:8080";
    const descriptor = bridgeLaunch.environment;
    assert(execution.task.atespace === fixtureAtespace && /^ci-agent-[a-f0-9]{40}$/.test(execution.task.name));
    assert.equal(plan.root, `${execution.directory}/private/bridge`);
    assert(descriptor && /^[a-f0-9]{64}$/.test(descriptor.sha256));
    const signal = AbortSignal.timeout(3_000);
    const fragments: Buffer[] = [];
    let length = 0;
    for await (const chunk of guest.readFile(execution.task, `${plan.root}/task-env.json`, signal, 2_500)) {
      length += chunk.length;
      assert(length <= 256 * 1024);
      fragments.push(chunk);
    }
    const bytes = Buffer.concat(fragments);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), descriptor.sha256);
    const env = validateCodexControlledEnvironment(JSON.parse(bytes.toString("utf8")), {
      bindingHash: codexBridgeBindingHash(bridgeLaunch.binding), home: bridgeLaunch.binding.home,
    });
    const proxyMatches = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]
      .every(key => env[key] === expectedProxy);
    const officialBypass = [env.NO_PROXY, env.no_proxy].some(value => value?.split(",").some(entry => {
      const candidate = entry.trim().toLowerCase().replace(/^\./, "").replace(/:443$/, "");
      return candidate === "*" || candidate === "api.openai.com" || "api.openai.com".endsWith(`.${candidate}`);
    }));
    const verified = {
      descriptorVerified: true, proxyMatches, officialBypass, expectedModel: plan.launch.model === "gpt-5.4",
      expectedProvider: plan.launch.provider === "default" && plan.launch.modelProvider === "openai",
      usesDefaultBase: env.OPENAI_BASE_URL === undefined, usesSystemTrust: env.SSL_CERT_FILE === undefined,
    };
    if (!verified.proxyMatches || verified.officialBypass || !verified.expectedModel || !verified.expectedProvider || !verified.usesDefaultBase) return verified;

    // At the failure deadline only, ask the already-bound Actor to resolve and
    // connect once to the synthetic proxy. Never run a native command or send
    // HTTP payloads. Only an exit-status bitset is read back.
    const probe = `
      const fs = require("node:fs"), dns = require("node:dns").promises, net = require("node:net");
      (async () => {
        let bits = 0;
        try {
          const ca = fs.readFileSync("/usr/local/share/ca-certificates/ax-rollout-fixture.crt", "utf8").trim();
          if (ca && fs.readFileSync("/etc/ssl/certs/ca-certificates.crt", "utf8").includes(ca)) bits |= 1;
        } catch {}
        try {
          const { address } = await dns.lookup("native-wire.ax-controlled-rollout.svc.cluster.local");
          bits |= 2;
          if (await new Promise(resolve => {
            const socket = net.createConnection({ host: address, port: 8080 });
            const finish = connected => { socket.destroy(); resolve(connected); };
            socket.setTimeout(1_000, () => finish(false));
            socket.once("error", () => finish(false));
            socket.once("connect", () => finish(true));
          })) bits |= 4;
        } catch {}
        process.exitCode = bits;
      })();
    `;
    try {
      const probeSignal = AbortSignal.timeout(4_500);
      const started = await guest.startProcess(execution.task, { command: ["/usr/local/bin/node", "-e", probe],
        cwd: plan.launch.cwd, timeoutMs: 3_000 }, probeSignal);
      for (let attempt = 0; attempt < 16; attempt++) {
        const result = await guest.getProcess(execution.task, started.processId, probeSignal);
        if (result.state === "PROCESS_STATE_EXITED" && result.exitCode >= 0 && result.exitCode <= 7) {
          return { ...verified, caInstalled: Boolean(result.exitCode & 1), resolvedFixtureDns: Boolean(result.exitCode & 2),
            connectedFixtureTcp: Boolean(result.exitCode & 4) };
        }
        await sleep(125, undefined, { signal: probeSignal });
      }
    } catch {
      return { ...verified, connectivity: "unavailable" };
    }
    return { ...verified, connectivity: "unconfirmed" };
  }

  async function observeCompletion(terminal: Task) {
    const checkpoint = terminal.runnerExecution;
    const runtime = (checkpoint as typeof checkpoint & { controlledRuntime?: ControlledRuntimeRecord })?.controlledRuntime;
    const id = checkpoint?.execution.executionId;
    const executionKind = id === taskAxAgentExecutionId(task.id, "initial") ? "initial" :
      id?.startsWith("ws-") ? "workspace" : id ? "other" : "none";
    const redactor = createTaskRedactor({ secrets: [
      config.gitlabToken, "fixture-native-api-key", process.env.GITLAB_USER_TOKEN_ENCRYPTION_KEY,
    ] });
    const safeLine = (message: string) => redactor.redact(message)
      .replace(/https?:\/\/[^\s]+/g, "[url]")
      .replace(/[\x00-\x1f\x7f]/g, " ")
      .slice(0, 350);
    const logs = terminal.status === "RUNNING" || terminal.status === "PENDING" ? [] :
      await within("terminal system logs", 5_000, store.getLogs(task.id)).then(
      rows => rows.filter(({ stream }) => stream === "system").slice(-12).map(({ message }) => safeLine(message)),
      () => [],
    );
    const [wire, control] = await Promise.all([
      readWire(),
      within("terminal control record", 5_000, backend.worker.controlled.store.get(task.id)).catch(() => undefined),
    ]);
    const nativeRoute = runtime?.phase === "running" && control?.initial?.phase === "ACKNOWLEDGED"
      ? await observeNativeRoute(runtime).catch(() => ({ status: "unavailable" }))
      : undefined;
    console.error("Worker fixture completion evidence", JSON.stringify({
      status: terminal.status, executionKind, executionPhase: checkpoint?.phase,
      exitCode: checkpoint?.exitCode,
      control: control ? {
        initial: control.initial?.phase ?? "none", turn: control.activeTurn?.status ?? "none",
        native: Boolean(control.native), launchReceipt: Boolean(control.nativeLaunchReceipt),
        observedJournal: Boolean(control.journal), completion: Boolean(control.completion),
      } : undefined,
      runtime: runtime ? { phase: runtime.phase, initialize: runtime.initialize?.state,
        threadStart: runtime.threadStart?.state, frozen: Boolean(runtime.frozen), shutdown: runtime.shutdown?.state } : undefined,
      wireBaseline, wire, nativeRoute, error: terminal.errorMessage ? safeLine(terminal.errorMessage) : undefined,
      system: logs,
    }));
  }

  const awaitTerminal = async (id: string) => {
    let last = "", lastSide = "";
    const safe = (value?: string) => value && /^[a-zA-Z0-9_-]{1,50}$/.test(value) ? value : "none";
    let latest: Task | undefined;
    for (let attempt = 0; attempt < 120; attempt++) {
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
        if (reason) {
          const code = /^AX controlled backend: ([a-z_]{1,80})(?: \(([a-zA-Z0-9_.-]{1,70})\))?$/.exec(reason);
          console.log(`Worker preparation retention reason=${code ? JSON.stringify(code.slice(1).filter(Boolean)) : "unclassified"}`);
        }
      }
      last = state;
      if (!["PENDING", "RUNNING"].includes(current.status)) return current;
      await sleep(1000);
    }
    if (latest && id === task.id) await observeCompletion(latest).catch(() => console.error("Worker completion evidence unavailable"));
    throw new Error("Synthetic Worker task did not reach a terminal state");
  };
  stage = "listed task completion";
  const terminal = await awaitTerminal(task.id);
  if (terminal.status !== "COMPLETED") await observeCompletion(terminal);
  assert.equal(terminal.status, "COMPLETED");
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
  const reservations = await prisma.axCredentialReservation.count({ where: { taskId: task.id } });
  assert.equal(reservations, 0);
  const { task: unlisted } = await store.reserveMergeRequestReviewTask({
    trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
    project: { ...project, id: 456, pathWithNamespace: "synthetic/unlisted" }, mergeRequest,
    triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: { object_kind: "merge_request" }, headSha: fixture.head,
  });
  assert.equal(savedRunnerRoute(unlisted), undefined);
  stage = "unlisted task enqueue";
  console.log(`Worker fixture: ${stage}`);
  await within(stage, 15_000, queue.enqueue(unlisted.id));
  stage = "unlisted task completion";
  const unlistedResult = await awaitTerminal(unlisted.id);
  assert.equal(savedRunnerRoute(unlistedResult), "docker");
  assert.equal(await backend.worker.controlled.store.get(unlisted.id), undefined);
  assert.deepEqual(await fetch(`${fixtureWire}/receipt`).then(response => response.json()), { responseCount: 1 });

  console.log(`Controlled Worker turn completed head=${fixture.head} image=${creation.image} backend=ax requests=1 reservations=0 policy=verified; unlisted route=docker, no controlled launch`);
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
