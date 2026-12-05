import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { Script } from "node:vm";

import { taskAxAgentExecutionId } from "../../apps/server/src/ax-task-agent.ts";
import { createTaskRedactor, type Task } from "../../packages/shared/src/index.ts";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import { writeCredentialMaterial } from "../../apps/server/src/credential-storage.ts";
import { GitLabContextProvider } from "../../apps/server/src/gitlab-context.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { loadAxBackend, workerCredentialHooks } from "../../apps/server/src/startup-steps.ts";
import type { ControlledRuntimeRecord } from "../../apps/server/src/task-control-types.ts";
import { TaskControlError } from "../../apps/server/src/task-control.ts";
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
const queue = createTaskQueue(`redis://${redis.host}/1`, { name: "ax-controlled-rollout", concurrency: 1 });
const prisma = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
const client = new GitLabClient({ baseUrl: hostGitLab, token: config.gitlabToken });
const withNativeWebtty = process.env.FIXTURE_NATIVE_WEBTTY === "1";
const reporter = withNativeWebtty ? new GitLabReporter(client, "http://127.0.0.1") : undefined;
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
      const get = async (resource: string, selector?: string) => {
        const args = ["--context", "kind-ax-data-cache", "-n", "ate-system", "get", resource, "-o", "json"];
        if (selector) args.push("--field-selector", selector);
        const { stdout } = await kubectl("kubectl", args, { timeout: 2_500, maxBuffer: 2 * 1024 * 1024 });
        return JSON.parse(stdout);
      };
      const [pods, events] = await Promise.all([get("pods"), get("events", `involvedObject.uid=${uid}`).catch(() => undefined)]);
      type Termination = { reason?: string; exitCode?: number };
      const pod = (pods.items as Array<{ metadata: { uid: string }; status?: { phase?: string; reason?: string; containerStatuses?: Array<{
        ready?: boolean; restartCount?: number; state?: { terminated?: Termination }; lastState?: { terminated?: Termination };
      }> } }>).find(item => item.metadata.uid === uid);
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
    const attestation = /^(codex|node|ax-task-runner|git|codex-code-mode-host|codex-controlled-image-pins[.]json|(?:ax-(?:execute|workspace)|codex-controlled-(?:bridge|quiescence|environment))[.]mjs)$/.test(filename);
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
  const worker = createWorkerForQueue({ store, config, runner: docker, queue, axRollout: backend.worker,
    credentialDelivery, gitlabClient: client, contextProvider, workspaceProvider, reporter,
    taskHandlers: defaultTaskHandlers(store, config, { gitlabClient: client }),
    ...workerCredentialHooks({ store, gitlab: client, cache: createCredentialResolverCache(), config }),
  });
  const finished = new Set<string>();
  queue.start(async id => {
    await worker.processTask(id);
    if (withNativeWebtty) finished.add(id);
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
  async function observeNativeRoute(runtime: ControlledRuntimeRecord, turnId?: string) {
    const { plan } = runtime;
    const { execution, bridgeLaunch } = plan;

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
    const proxyMatches = env.CI_AGENT_AX_SOCKS_PROXY_FILE === `${execution.directory}/private/network/socks-proxy-url`;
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

    const birth = runtime.frozen?.nativeBirth;
    const role = runtime.isolationRoles?.native;
    if (!birth || birth.platform !== "linux" || !Number.isSafeInteger(birth.pid) || birth.pid <= 1 ||
        !birth.startTicks || !birth.bootId || !role || role.pid !== birth.pid || !isDeepStrictEqual(birth, role.birth)) {
      return { ...verified, nativeInspection: "unconfirmed-birth" };
    }
    // In the failing synthetic Actor, read only allowlisted native properties
    // and fixed journal event types. Never emit a process environment, raw
    // journal record, prompt, or authentication data.
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const probe = `
      const fs = require("node:fs"), crypto = require("node:crypto");
      const hash = value => crypto.createHash("sha256").update(value).digest("hex");
      const [pid, ticks, bootId, cwd, bridge, binding, turn, expectedNoProxy, expectedLowerNoProxy] = process.argv.slice(1);
      const dir = "/proc/" + pid;
      function matchesBirth() {
        const stat = fs.readFileSync(dir + "/stat", "utf8");
        return stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\\s+/)[19] === ticks &&
          fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() === bootId;
      }
      const result = { matchedNativeBirth: false, matchedNativeUid: false, effectiveProxyMatches: false,
        effectiveNoProxyMatches: false, effectiveSystemTrust: false, effectiveCwdMatches: false,
        bridgeTurnStarted: false, bridgeTurnCompleted: false, bridgeErrorEvent: false, bridgeNativeExit: false,
        bridgeRuntimeUnknown: false, bridgeJournalRead: false, turnErrors: [] };
      try {
        result.matchedNativeBirth = matchesBirth();
        const owner = fs.readFileSync(dir + "/status", "utf8").match(/^Uid:\\s+(\\d+)\\s+(\\d+)/m);
        result.matchedNativeUid = Boolean(owner && Number(owner[1]) === process.getuid() && Number(owner[2]) === process.getuid());
        if (result.matchedNativeBirth && result.matchedNativeUid) {
          const allow = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
            "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"]);
          const selected = Object.create(null), fd = fs.openSync(dir + "/environ", "r");
          try {
            const bytes = Buffer.alloc(32 * 1024);
            const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
            if (count === bytes.length) throw Error("probe limit");
            for (const entry of bytes.subarray(0, count).toString("utf8").split("\\0")) {
              const equal = entry.indexOf("="), name = entry.slice(0, equal);
              if (equal > 0 && allow.has(name)) selected[name] = entry.slice(equal + 1);
            }
          } finally { fs.closeSync(fd); }
          result.effectiveProxyMatches = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]
            .every(name => selected[name] === selected.HTTP_PROXY) &&
            /^http:\\/\\/127[.]0[.]0[.]1:[0-9]{1,5}$/.test(selected.HTTP_PROXY ?? "");
          result.effectiveNoProxyMatches = hash(selected.NO_PROXY ?? "") === expectedNoProxy && hash(selected.no_proxy ?? "") === expectedLowerNoProxy;
          const ca = fs.readFileSync("/usr/local/share/ca-certificates/ax-rollout-fixture.crt", "utf8").trim();
          result.effectiveSystemTrust = selected.SSL_CERT_FILE === undefined && selected.SSL_CERT_DIR === undefined &&
            Boolean(ca) && fs.readFileSync("/etc/ssl/certs/ca-certificates.crt", "utf8").includes(ca);
          result.effectiveCwdMatches = fs.readlinkSync(dir + "/cwd") === cwd;
          if (!matchesBirth()) throw Error("process birth changed");

        }
      } catch { result.matchedNativeBirth = false; }
      try {
        const fd = fs.openSync(bridge + "/events.ndjson", fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const info = fs.fstatSync(fd);
          if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 511) !== 384 || info.size > 128 * 1024) throw Error("journal unavailable");
          const bytes = Buffer.alloc(info.size), count = fs.readSync(fd, bytes, 0, bytes.length, 0);
          const lines = bytes.subarray(0, count).toString("utf8").split("\\n");
          lines.pop();
          for (const line of lines) {
            const event = JSON.parse(line);
            if (event.bindingHash !== binding) throw Error("journal binding changed");
            result.bridgeNativeExit ||= event.kind === "native-exit" && event.pid === Number(pid);
            result.bridgeRuntimeUnknown ||= event.kind === "runtime-unknown";
            if (event.kind !== "native-notification") continue;
            const method = event.message?.method, params = event.message?.params;
            if (method === "error" && params?.turnId === turn) {
              result.bridgeErrorEvent = true;
              if (result.turnErrors.length < 8) {
                const info = params.error?.codexErrorInfo;
                const name = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] : undefined;
                const allowed = ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected",
                  "responseTooManyFailedAttempts", "unauthorized", "badRequest", "sandboxError", "modelNotFound", "other"];
                const kind = allowed.includes(name) ? name : "unclassified";
                const status = kind !== "unclassified" && typeof info === "object" && info ? info[kind]?.httpStatusCode : null;
                result.turnErrors.push({ kind, retry: params.willRetry === true,
                  status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null });
              }
            }
            if (params?.turn?.id !== turn) continue;
            result.bridgeTurnStarted ||= method === "turn/started";
            result.bridgeTurnCompleted ||= method === "turn/completed";
          }
          result.bridgeJournalRead = true;
        } finally { fs.closeSync(fd); }
      } catch {}
      process.stdout.write(JSON.stringify(result));
    `;
    let probeStage = "compile";
    try {
      new Script(probe);
      probeStage = "start";
      const probeSignal = AbortSignal.timeout(4_500);
      const started = await guest.startProcess(execution.task, {
        command: ["/usr/local/bin/node", "-e", probe, String(birth.pid), birth.startTicks, birth.bootId,
          plan.launch.cwd, plan.root, codexBridgeBindingHash(bridgeLaunch.binding), turnId ?? "",
          hash(env.NO_PROXY ?? ""), hash(env.no_proxy ?? "")],
        cwd: plan.launch.cwd, timeoutMs: 3_000,
      }, probeSignal);
      probeStage = "follow";
      let receipt = "";
      const result = await guest.followProcess(execution.task, started.processId, { timeoutMs: 3_500,
        signal: probeSignal, onOutput(source, bytes) {
          if (source === "stdout") receipt += bytes.toString("utf8");
          assert(receipt.length <= 2_048);
        },
      });
      probeStage = "exit";
      assert.equal(result.process.exitCode, 0);
      probeStage = "parse";
      const observed = JSON.parse(receipt) as Record<string, unknown> & {
        turnErrors?: Array<{ kind?: unknown; retry?: unknown; status?: unknown }>;
      };
      const fields = ["matchedNativeBirth", "matchedNativeUid", "effectiveProxyMatches", "effectiveNoProxyMatches",
        "effectiveSystemTrust", "effectiveCwdMatches", "bridgeTurnStarted", "bridgeTurnCompleted",
        "bridgeErrorEvent", "bridgeNativeExit", "bridgeRuntimeUnknown", "bridgeJournalRead"];
      const httpStatus = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
      const allowed = ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected",
        "responseTooManyFailedAttempts", "unauthorized", "badRequest", "sandboxError", "modelNotFound", "other"];
      const errors = Array.isArray(observed.turnErrors) ? observed.turnErrors.slice(0, 8).map(error => ({
        kind: typeof error?.kind === "string" && allowed.includes(error.kind) ? error.kind : "unclassified",
        retry: error?.retry === true, status: httpStatus(error?.status),
      })) : [];
      return { ...verified, nativeInspection: Object.fromEntries(fields.map(key => [key, observed[key] === true])), errors };
    } catch {
      return { ...verified, nativeInspection: "unavailable", probeStage };
    }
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
    // Snapshot native counters before the optional credential-free diagnostic sends traffic.
    const nativeRoute = runtime?.phase === "running" && runtime.frozen
      ? await observeNativeRoute(runtime, control.activeTurn?.id).catch(() => ({ status: "unavailable" }))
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
    let firstRetention = false;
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
        if (reason && !firstRetention) {
          firstRetention = true;
          const code = /^AX controlled backend: ([a-z_]{1,80})(?: \(([a-zA-Z0-9_.-]{1,70})\))?$/.exec(reason);
          const runtimeCode = /^Controlled task execution pending: (controlled_worker_[a-z_]{1,48})(?: \(([a-z_]{1,48})(?:: [^)]*)?\))?$/u.exec(reason);
          const known = code ?? runtimeCode;
          console.log(`Worker preparation retention reason=${known ? JSON.stringify(known.slice(1).filter(Boolean)) : "unclassified"}`);
        }
      }
      last = state;
      if (!["PENDING", "RUNNING"].includes(current.status)) return current;
      await sleep(1000);
    }
    if (latest && id === task.id) await failureSamples;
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

  if (withNativeWebtty) {
    stage = "native WebTTY lifecycle";
    const { verifyHostedWebtty } = await import("./webtty-session.mts");
    await verifyHostedWebtty({ config, taskId: task.id, hostGitLab, backend, db: prisma, store,
      queue, runner: docker, workspace: workspaceProvider, delivery: credentialDelivery,
      workerFinished: () => finished.has(task.id) });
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
