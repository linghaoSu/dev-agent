import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { globalAgent } from "node:http";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";

import { createServerApp } from "../../apps/server/src/app.ts";
import { isVerifiedEmptyReviewNote } from "../../apps/server/src/review-question/published-review.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { AX_OWNED_GIT_URL } from "../../apps/server/src/runtime/ax/session/owned-git.ts";
import { axSessionCredentialGuestName, axSessionExecutionId, axSessionGitFingerprints, axSessionSandboxName, readAxSessionCheckpoint } from "../../apps/server/src/runtime/ax/session/runtime.ts";
import type { AppConfig } from "../../apps/server/src/config.ts";
import { createCopilotCredentialDelivery, createCredentialDeliveryRegistry, createCustomCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { AxOAuthSessions } from "../../apps/server/src/runtime/ax/session/oauth.ts";
import { observeOwnedAxSessionWorkspaceTemplate } from "../../apps/server/src/runtime/ax/session/workspace.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { authorizeAxSessionModel } from "../../apps/server/src/http/route-access.ts";
import { COPILOT_API_BASE, CopilotAuthManager } from "../../apps/server/src/provider-auth.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { decrypt, encrypt, parseEncryptionKey } from "../../apps/server/src/token-cipher.ts";
import { rotatedModelReply, rotatedModelRequest, scopedWebttyModel, syntheticGithubIdentity } from "./scoped-webtty-model.mts";
import { createCopilotRouteProbe, createCredentialAttributionResolver, createCredentialScopeGateRunner } from "../../apps/server/src/credential-gate.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import type { PrismaTaskStore } from "../../apps/server/src/prisma-store.ts";
import { SessionManager } from "../../apps/server/src/session.ts";
import { assertAxBusinessTaskSessionAllowed } from "../../apps/server/src/store.ts";
import type { loadAxBackend } from "../../apps/server/src/startup-steps.ts";
import { createTaskLaunchGate } from "../../apps/server/src/task-launch-request.ts";
import type { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import type { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import type { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import type { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { isAxReadFileNotFoundError, readAxExecutionReceipt, type AxExecution } from "../../packages/runner/src/ax/execution.ts";
import type { RunnerExecutionCheckpoint } from "../../packages/shared/src/types.ts";
import type { AxSubstrateReader } from "../../packages/runner/src/ax/substrate-read.ts";

type Backend = NonNullable<Awaited<ReturnType<typeof loadAxBackend>>>;
type WireFrame = { type: string; data?: string; resize?: boolean; cols?: number; rows?: number; sequence?: number;
  turnId?: string | null; selectCompletedTurn?: boolean };
const protocol = "ci-agent-terminal.v2";
const { Terminal } = createRequire(import.meta.url)("@xterm/headless") as typeof import("@xterm/headless");
const slowCodeGraphProbe = "/workspace/.ci-agent-runtime/fixture-codegraph-delay";
const trustPrompt = "Trust this folder?";
const trustOption = "Trust and continue";
const composer = "Ask Codex to do anything";
// Codex 0.174.0 treats Enter as pasted text for 120 ms after a raw paste burst.
const pasteEnterWindowMs = 125;
const wireCounters = ["connect", "tls", "tlsErrors", "postResponses", "unauthorized", "webttyRequests",
  "deniedExpectedModel", "deniedAlternateModel", "deniedOtherHostname",
  "canonicalAskRequests", "canonicalAskApprovedOnly", "canonicalAskExecutionTools",
  "oauthResponses", "oauthCanonicalAskRequests"] as const;
const startupPhases = [
  "credential_resolution", "workspace", "native_ensure", "native_ready", "guest_init",
  "workspace_upload", "workspace_run", "workspace_receipt", "workspace_git", "credential_preparation",
  "history", "app_server_image", "credential_guest_plan", "credential_guest_ensure", "credential_guest_resume", "credential_guest_ready",
  "credential_guest_actor", "credential_guest_bind", "credential_guest", "paired_transport", "upload", "recovery_validation", "execution_validation", "output_preparation", "native_start",
] as const;
const terminalPhases = ["ownership", "pending-readback", "manifest", "image-pins", "wrapper", "native-handoff", "probe-launch", "probe-result", "binding"] as const;
const supervisorPhases = ["setup", "app-server-listen", "descriptor", "terminal-launch", "terminal-exit", "running"] as const;
const processStates = ["PROCESS_STATE_RUNNING", "PROCESS_STATE_EXITED"] as const;
const terminalProbeFailures = ["follow", "output-limit", "exit", "parse", "binding-receipt"] as const;
const terminalHelperCodes = [
  "EACCES", "EPERM", "ENOENT", "pty_metadata_limit", "pty_invalid_stat", "pty_native_not_live",
  "pty_invalid_image_file", "pty_image_hash_changed", "pty_image_file_changed", "pty_invalid_pid",
  "pty_invalid_executable", "pty_birth_changed", "pty_thread_limit", "pty_invalid_child",
  "pty_child_limit", "pty_invalid_child_group", "pty_native_birth_changed", "pty_native_stdio_not_slave_tty",
  "pty_stdio_identity_changed", "pty_invalid_image_pins", "pty_invalid_scope", "pty_wrapper_identity_changed",
  "pty_descendant_identity_changed", "pty_native_chain_ambiguous", "pty_native_chain_cycle",
  "pty_native_binding_missing", "pty_invalid_binding", "pty_wrapper_birth_changed", "pty_native_identity_changed",
  "pty_invalid_command",
] as const;
const terminalProcessKinds = ["shell", "script", "node", "native", "other"] as const;

function pickPhase<T extends string>(value: unknown, allowed: readonly T[]) {
  return typeof value === "string" && allowed.includes(value as T) ? value as T : "unclassified";
}

function projectTerminalChain(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) return;
  const chain = [];
  for (const step of value) {
    const parent = pickPhase(step?.parent, terminalProcessKinds);
    if (parent === "unclassified" || !step.counts || typeof step.counts !== "object") return;
    const counts = { shell: 0, script: 0, node: 0, native: 0, other: 0 };
    for (const kind of terminalProcessKinds) {
      const count: unknown = step.counts[kind];
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > 32) return;
      counts[kind] = count;
    }
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    if (total > 32 || (total - counts.other === 1) !== (chain.length < value.length - 1)) return;
    chain.push({ parent, counts });
  }
  return chain;
}

// Inspect the synthetic rollout inside the running Actor. Only its boolean
// receipt crosses the Guest channel. The PTY output does not supply the turn.
const liveTurnProbe = String.raw`
import { globSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const [directory, prompt] = process.argv.slice(1);
function completed() {
  const paths = globSync("**/rollout-*.jsonl", { cwd: directory });
  const observed = { files: paths.length, starts: 0, typedInputs: 0, completions: 0 };
  for (const path of paths) {
    const lines = readFileSync(directory + "/" + path, "utf8").split("\n");
    lines.pop(); // An in-flight append may have left an incomplete final record.
    let turnId;
    let userMatched = false;
    for (const line of lines) {
      const { type, payload } = JSON.parse(line);
      if (type !== "event_msg") continue;
      if (payload.type === "task_started") {
        observed.starts++;
        turnId = payload.turn_id;
        userMatched = false;
      }
      if (payload.type === "user_message" && payload.message === prompt) userMatched = true;
      if (payload.type === "item_completed" && payload.turn_id === turnId && payload.item?.type === "UserMessage") {
        observed.typedInputs++;
        userMatched ||= payload.item.content.some(input => input.type === "text" && input.text === prompt);
      }
      if (payload.type === "task_complete") {
        observed.completions++;
        if (turnId && payload.turn_id === turnId && userMatched &&
            !payload.error && payload.last_agent_message === "WEBTTY_FIXTURE_RESPONSE") return { completed: true };
        turnId = undefined;
        userMatched = false;
      }
    }
  }
  return { completed: false, ...observed };
}

const deadline = performance.now() + 8000;
let receipt;
do {
  receipt = completed();
  if (receipt.completed) break;
  await sleep(250);
} while (performance.now() < deadline);
console.log(JSON.stringify(receipt));
`;

async function readLiveTurnReceipt(
  guest: Backend["worker"]["guest"],
  execution: { task: { name: string; atespace: string }; directory: string },
  prompt: string,
): Promise<unknown> {
  const probe = await guest.startProcess(execution.task, {
    command: ["node", "--input-type=module", "-e", liveTurnProbe, `${execution.directory}/private/.codex/sessions`, prompt],
    cwd: execution.directory,
    timeoutMs: 10_000,
  });
  const receipt: Buffer[] = [];
  const { process } = await guest.followProcess(execution.task, probe.processId, {
    timeoutMs: 15_000,
    onOutput: (source, data) => { if (source === "stdout") receipt.push(data); },
  });
  assert(process.state === "PROCESS_STATE_EXITED" && process.exitCode === 0, "Could not read a completed turn from the live native rollout");
  return JSON.parse(Buffer.concat(receipt).toString("utf8"));
}

async function until<T>(label: string, callback: () => Promise<T | undefined> | T | undefined, ms = 25_000): Promise<T> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const result = await callback();
    if (result !== undefined) return result;
    await sleep(120);
  }
  throw new Error(`WebTTY fixture did not observe ${label}`);
}

function openSocket(origin: string, pathname: string, cookies: string) {
  const url = new URL(`${pathname}?terminalResize=1`, origin.replace(/^http:/, "ws:"));
  const socket = new WebSocket(url, protocol, { headers: { Cookie: cookies, Origin: origin }, maxPayload: 64 * 1024 });
  let closeCode: number | undefined;
  let closeReason: string | undefined;
  let text = "";
  let frames = 0;
  const terminal = new Terminal({ cols: 80, rows: 24, scrollback: 100, allowProposedApi: true });
  let finalScreen: string | undefined;
  const visibleScreen = () => {
    if (finalScreen !== undefined) return finalScreen;
    const buffer = terminal.buffer.active;
    return Array.from({ length: terminal.rows }, (_, row) =>
      buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "").join("\n");
  };
  let invalid = false;
  const control: WireFrame[] = [];
  socket.on("error", () => { invalid = true; });
  socket.on("close", (code, reason) => {
    closeCode = code;
    closeReason = reason.toString();
    finalScreen = visibleScreen();
    terminal.dispose();
  });
  socket.on("message", frame => {
    try {
      const packet = JSON.parse(frame.toString()) as WireFrame;
      if (packet.type === "data" && typeof packet.data === "string") {
        frames = Math.min(frames + 1, 10_000);
        text = (text + packet.data).slice(-64 * 1024);
        terminal.write(packet.data);
      }
      else if (control.length < 16) control.push(packet);
      else invalid = true;
    } catch { invalid = true; }
  });
  return {
    send(packet: object) { socket.send(JSON.stringify(packet)); },
    resize(cols: number, rows: number) { terminal.resize(cols, rows); },
    hasVisibleText(marker: string) { return visibleScreen().includes(marker); },
    close() { socket.close(1000); },
    terminate() { socket.terminate(); },
    closeCode: () => closeCode,
    closeReason: () => closeReason,
    control(type: string) {
      assert(!invalid, "WebTTY fixture socket failed");
      return control.find(packet => packet.type === type);
    },
    async selectCompletedTurn() {
      assert.equal(control.find(packet => packet.type === "ready")?.selectCompletedTurn, true);
      const index = control.findIndex(packet => packet.type === "completed-turn");
      if (index >= 0) control.splice(index, 1);
      socket.send(JSON.stringify({ type: "select-completed-turn" }));
      const receipt = await until("owner-only completed turn selection", () => control.find(packet => packet.type === "completed-turn"), 5_000);
      return receipt.turnId ?? undefined;
    },
    hasReply(marker: string) {
      return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").includes(marker);
    },
    screenHints() {
      const screen = visibleScreen();
      return { frames, trust: screen.includes(trustPrompt), option: screen.includes(trustOption),
        composer: screen.includes(composer),
        login: /sign in (with|to)|use an api key/i.test(screen),
        noHistory: /no saved session|could not (find|resume)|no sessions found/i.test(screen),
        requestEcho: screen.includes("WEBTTY_FIXTURE_REQUEST") };
    },
  };
}

export async function verifyHostedWebtty(input: {
  config: AppConfig; taskId: string; hostGitLab: string; fixtureWire: string; backend: Backend; db: PrismaClient;
  store: PrismaTaskStore; queue: ReturnType<typeof createTaskQueue>; runner: DockerAgentRunner;
  substrate: Pick<AxSubstrateReader, "getActor" | "getActorTemplate">;
  workspace: WorkspaceProvider; workerFinished: () => boolean;
  prepareClaudeSource: () => Promise<string>;
  scopedCopilotStarted: () => void;
  bindWorker: (sessions: SessionManager, userAuth: GitLabUserAuth) => void;
}) {
  const { taskId, db, store, backend, queue, runner } = input;
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.KUBECTL_CONTEXT, "kind-ax-data-cache");
  assert.equal(new URL(input.hostGitLab).hostname, "127.0.0.1");
  const host = process.env.FIXTURE_SESSION_BRIDGE_HOST;
  assert(host && /^(10[.]|172[.](1[6-9]|2[0-9]|3[01])[.]|192[.]168[.])[0-9.]+$/.test(host));
  const config = { ...input.config, publicBaseUrl: `http://${host}`, gitlabUrl: input.hostGitLab, taskControl: undefined,
    gitlabOAuthClientId: "fixture-session-client", gitlabOAuthClientSecret: "fixture-session-secret",
    providerProxyLegacyToken: false, providerProxyToken: undefined,
    claudeExecutable: "/fixture-claude-not-installed",
    codegraphInitEnabled: true } satisfies AppConfig;
  const key = parseEncryptionKey(config.gitlabUserTokenEncryptionKey);
  assert(key);
  const model = scopedWebttyModel();
  const copilotAuth = new CopilotAuthManager({ dir: config.providerAuthDir, store, encryptionKey: key, fetcher: model.fetcher });
  const userAuth = new GitLabUserAuth(config, store);
  const gitlab = new GitLabClient({ baseUrl: config.gitlabUrl, token: config.gitlabToken });
  const gates = { config, gitlab, store, cache: createCredentialResolverCache(), copilotRoute: createCopilotRouteProbe(copilotAuth) };
  const tokens = createProxyTaskTokenService(store, {
    authorizeAxSession: authorizeAxSessionModel(store, userAuth),
  });
  const delivery = createCopilotCredentialDelivery({ config, tokens });
  const deliveries = createCredentialDeliveryRegistry([delivery, createCustomCredentialDelivery({ config, tokens })]);
  const runtimeConfig = { ...config, gitlabUrl: input.config.gitlabUrl, publicBaseUrl: input.config.gitlabUrl };
  const runtimeDeps = { db, client: backend.worker.client, guest: backend.worker.guest, store, delivery };
  const reporter = new GitLabReporter(gitlab, config.publicBaseUrl);
  const runtime = new AxOAuthSessions({ ...runtimeDeps, config: runtimeConfig, userAuth });
  const sessions = new SessionManager(store, runtimeConfig, runner, input.workspace,
    createCredentialAttributionResolver(gates), createCredentialScopeGateRunner(gates), delivery, runtime, deliveries);
  input.bindWorker(sessions, userAuth);
  const replica = new SessionManager(store, runtimeConfig, runner, input.workspace,
    undefined, undefined, delivery, new AxOAuthSessions({ ...runtimeDeps, config: runtimeConfig }), deliveries);
  const launchGate = createTaskLaunchGate(gates);
  const app = await createServerApp({ config, store, queue, runner, gitlabClient: gitlab, userAuth, sessions, copilotAuth,
    credentialDelivery: delivery, launchGate, statusReporter: reporter, modelUpstream: { fetch: model.fetcher, redactionSecrets: [] } });
  const gitReplica = await createServerApp({ config: runtimeConfig, store, queue, runner, gitlabClient: gitlab,
    userAuth: new GitLabUserAuth(config, store), sessions: replica, credentialDelivery: delivery, launchGate });
  app.log.level = "silent";
  gitReplica.log.level = "silent";
  const fetchNetwork = globalThis.fetch;
  const gitlabServiceOrigin = new URL(input.config.gitlabUrl).origin;
  // The fixture server runs on the CI host. Its Guest peers use the Kind service,
  // while this exact Node HTTP pool reaches the same service through its existing forward.
  const gitlabService = new URL(gitlabServiceOrigin);
  const forwarded = new URL(input.hostGitLab);
  const openConnection = globalAgent.createConnection;
  globalAgent.createConnection = function (options, callback) {
    if (options.host === gitlabService.hostname && String(options.port) === gitlabService.port) {
      return openConnection.call(this, { ...options, hostname: forwarded.hostname, host: forwarded.hostname, port: Number(forwarded.port) }, callback);
    }
    return openConnection.call(this, options, callback);
  };
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === gitlabServiceOrigin && url.pathname.startsWith("/api/v4/")) {
      const configured = new URL(url.pathname + url.search, config.gitlabUrl);
      return fetchNetwork(input instanceof Request ? new Request(configured, input) : configured, init);
    }
    return url.origin === COPILOT_API_BASE || url.href === "https://api.github.com/copilot_internal/v2/token"
      ? model.fetcher(input, init) : fetchNetwork(input, init);
  };
  const sockets: ReturnType<typeof openSocket>[] = [];
  let opened: { id: string; gitlabUserId: number; createdAt: Date } | undefined;
  let expectedExit: { processId: string; task: { name: string; atespace: string } } | undefined;
  let cleanupExecutions: Array<{ execution: AxExecution; processId?: string }> = [];
  const sealedCleanupResults = new Set<string>();
  const credentialOwners = new Map<string, NonNullable<NonNullable<ReturnType<typeof readAxSessionCheckpoint>["credentialGuest"]>["appServer"]>>();
  const credentialExits = new Set<string>();
  const ownedWorkspaceGit = new Set<string>();
  const verifiedPreparationFences = new Set<string>();
  const gitRelayProcesses = new Map<string, string>();
  const gitRelayExits = new Map<string, number>();
  const verifiedRunningActors = new Map<string, string>();
  const observedTemplates = new Map<string, { uid: string; name: string; atespace: string }>();
  let templateRequests = 0;
  const readTemplate = backend.worker.client.observeGeneratedWorkspaceTemplate.bind(backend.worker.client);
  backend.worker.client.observeGeneratedWorkspaceTemplate = async (...args: Parameters<typeof readTemplate>) => {
    templateRequests++;
    const template = await readTemplate(...args);
    if (template) observedTemplates.set(args[0].metadata.name, template);
    return template;
  };
  const ensureTask = backend.worker.client.ensureTask.bind(backend.worker.client);
  backend.worker.client.ensureTask = async (...args: Parameters<typeof ensureTask>) => {
    try {
      return await ensureTask(...args);
    } catch (error) {
      const [planned] = args;
      if (planned.spec.pinnedActorTemplateUid) {
        const timeout = AbortSignal.timeout(3_000);
        const [current, actor] = await Promise.all([
          backend.worker.client.getTask(planned.metadata, timeout).catch(() => undefined),
          input.substrate.getActor(planned.metadata, timeout).catch(() => undefined),
        ]);
        const details = error && typeof error === "object" && "details" in error && typeof error.details === "string" ? error.details : "";
        const cause = details.includes("Actor did not confirm the pinned template and identity") ? "pin-acknowledgement" :
          details.includes("pinned ActorTemplate UID changed") ? "template-replaced" : "unclassified";
        const phase = current?.status?.phase;
        console.log("WebTTY fixture pinned credential provision", JSON.stringify({ cause,
          taskPresent: Boolean(current), actorPresent: Boolean(actor),
          phase: phase && ["Provisioning", "Failed", "Suspended", "Running"].includes(phase) ? phase : "unknown",
          requestedTemplate: Boolean(planned.spec.pinnedActorTemplateName && planned.spec.pinnedActorTemplateUid),
          storedTemplateMatches: current?.spec.pinnedActorTemplateUid === planned.spec.pinnedActorTemplateUid,
          storedPinnedActorMatches: Boolean(actor && current?.status?.pinnedActorUid === actor.metadata.uid),
          activeTemplateMatches: actor?.status.currentActorTemplateUid === planned.spec.pinnedActorTemplateUid,
          usesNoExplicitEnvOrMounts: !planned.spec.env?.length && !planned.spec.workspaces?.length && !planned.spec.workerOptIn }));
      }
      throw error;
    }
  };
  const verifyRunningActor = backend.worker.client.verifyRunningPinnedActor.bind(backend.worker.client);
  backend.worker.client.verifyRunningPinnedActor = async (...args: Parameters<typeof verifyRunningActor>) => {
    const verified = await verifyRunningActor(...args);
    if (verified && args[0].status?.pinnedActorUid) verifiedRunningActors.set(args[0].metadata.name, args[0].status.pinnedActorUid);
    return verified;
  };
  async function gitEvidence(): Promise<{ reads: number; writes: number; published: boolean }> {
    const response = await fetch(`${input.hostGitLab}/fixture/paired-git-result`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    return response.json();
  }
  let wireBeforeInput: Partial<Record<(typeof wireCounters)[number], number>> | undefined;
  async function inspectModelWire() {
    const response = await fetch(`${input.fixtureWire}/diagnostics`, { signal: AbortSignal.timeout(3_000) });
    assert.equal(response.status, 200);
    const data = await response.json() as Record<string, unknown>;
    const result: Partial<Record<(typeof wireCounters)[number], number>> = {};
    for (const key of wireCounters) {
      const value = data[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) result[key] = value;
    }
    return result;
  }
  let exitedBeforeDelete = false;
  let expirySweep: Awaited<ReturnType<Backend["sessions"]["reconcile"]>> | undefined;
  let cleanupState: { nativeExited: boolean; sessionClosed: boolean; sandboxAbsent: boolean; runtimeReleased: boolean; reservations: number } | undefined;
  const stopReceipts: Array<{ role: "workspace" | "credential"; state: "pending" | "exited" | "other" | "failed";
    elapsedMs?: number; exitCode?: number }> = [];
  const stopProcess = backend.worker.guest.stopProcess.bind(backend.worker.guest);
  backend.worker.guest.stopProcess = async (...args: Parameters<typeof stopProcess>) => {
    const credential = opened && credentialOwners.get(opened.id);
    const isCredential = credential?.processId === args[1] && isDeepStrictEqual(credential.execution.task, args[0]);
    const isWorkspace = expectedExit?.processId === args[1] && isDeepStrictEqual(expectedExit.task, args[0]);
    if (!isCredential && !isWorkspace) return stopProcess(...args);
    const receipt: (typeof stopReceipts)[number] = { role: isCredential ? "credential" : "workspace", state: "pending" };
    stopReceipts.push(receipt);
    const startedAt = performance.now();
    try {
      const result = await stopProcess(...args);
      receipt.state = result.processId === args[1] && result.state === "PROCESS_STATE_EXITED" ? "exited" : "other";
      if (receipt.state === "exited") receipt.exitCode = result.exitCode;
      return result;
    } catch (error) {
      receipt.state = "failed";
      throw error;
    } finally {
      receipt.elapsedMs = Math.round(performance.now() - startedAt);
    }
  };
  let terminalInput: { processId: string; task: { name: string; atespace: string } } | undefined;
  const inputWrites: Array<{ bytes: number; state: "sent" | "confirmed" | "failed" }> = [];
  const writeProcessInput = backend.worker.guest.writeProcessInput.bind(backend.worker.guest);
  const writeFile = backend.worker.guest.writeFile.bind(backend.worker.guest);
  backend.worker.guest.writeFile = async (...args: Parameters<typeof writeFile>) => {
    if (opened && args[0].name === axSessionSandboxName(opened.id, opened.gitlabUserId) &&
        args[1].includes(`/${axSessionExecutionId(opened.id, opened.gitlabUserId, "workspace")}/`) && args[1].endsWith("/prompt.txt")) {
      const raw = Buffer.from(args[2]).toString("utf8");
      const setup = JSON.parse(raw);
      if (setup.config?.gitlabUrl === AX_OWNED_GIT_URL) {
        const owner = await store.getGitLabUserCredential(opened.gitlabUserId);
        assert(owner && !raw.includes(decrypt(owner.encryptedAccessToken, key)), "Workspace preparation received raw GitLab OAuth");
        assert.equal(setup.config.gitlabToken, "", "Owned Workspace checkout sealed a bearer");
        assert.equal(setup.gitTransport, undefined, "Owned Workspace checkout wrote a persistent authorization header");
        ownedWorkspaceGit.add(opened.id);
      }
    }
    return writeFile(...args);
  };
  const startProcess = backend.worker.guest.startProcess.bind(backend.worker.guest);
  let slowCodeGraphOpening: string | undefined;
  backend.worker.guest.startProcess = async (...args: Parameters<typeof startProcess>) => {
    const session = opened;
    if (session && ownedWorkspaceGit.has(session.id) && args[0].name === axSessionSandboxName(session.id, session.gitlabUserId) &&
        args[1].command[1] === "/opt/ci-agent/ax-execute.mjs" &&
        args[1].command[3]?.endsWith(`/${axSessionExecutionId(session.id, session.gitlabUserId, "workspace")}`)) {
      const route = AX_OWNED_GIT_URL + "/synthetic/project.git";
      const probe = await startProcess(args[0], { cwd: "/workspace", timeoutMs: 15_000,
        command: ["node", "-e", `(async () => {
          const status = async url => (await fetch(url)).status;
          if (await status("${route}/info/refs?service=git-receive-pack") !== 403 ||
              await status("${AX_OWNED_GIT_URL}/synthetic/outside-session.git/info/refs?service=git-upload-pack") !== 403) process.exitCode = 1;
        })().catch(() => { process.exitCode = 1; })`],
      });
      const denied = await backend.worker.guest.followProcess(args[0], probe.processId, { timeoutMs: 15_000 });
      assert.equal(denied.process.processId, probe.processId);
      assert.equal(denied.process.exitCode, 0, "Initial checkout relay accepted a write or unrelated repository");
      verifiedPreparationFences.add(session.id);
      if (session.id === slowCodeGraphOpening) await writeFile(args[0], slowCodeGraphProbe, "armed", args[2]);
    }
    const started = await startProcess(...args);
    if (session && args[0].name === axSessionSandboxName(session.id, session.gitlabUserId) &&
        args[1].command[1] === "/opt/ci-agent/ax-codex-session-relay.mjs" && args[1].command[2] === "workspace-git") {
      assert(!gitRelayProcesses.has(session.id), "Workspace relay was started more than once");
      gitRelayProcesses.set(session.id, started.processId);
    }
    return started;
  };
  const followProcess = backend.worker.guest.followProcess.bind(backend.worker.guest);
  backend.worker.guest.followProcess = async (...args: Parameters<typeof followProcess>) => {
    const followed = await followProcess(...args);
    for (const [sessionId, processId] of gitRelayProcesses) {
      if (args[1] === processId && followed.process.processId === processId &&
          followed.process.state === "PROCESS_STATE_EXITED" && followed.process.exitCode === 0) {
        gitRelayExits.set(sessionId, (gitRelayExits.get(sessionId) ?? 0) + 1);
      }
    }
    return followed;
  };
  backend.worker.guest.writeProcessInput = async (...args: Parameters<typeof writeProcessInput>) => {
    if (args[1] !== terminalInput?.processId || !isDeepStrictEqual(args[0], terminalInput.task)) {
      return writeProcessInput(...args);
    }
    const write = { bytes: Buffer.byteLength(args[2]), state: "sent" as "sent" | "confirmed" | "failed" };
    inputWrites.push(write);
    try {
      await writeProcessInput(...args);
      write.state = "confirmed";
    } catch (error) {
      write.state = "failed";
      throw error;
    }
  };
  const getProcess = backend.worker.guest.getProcess.bind(backend.worker.guest);
  type WrapperExit = { exitCode?: number; supervisorPhase?: string; hasStderr: boolean };
  let wrapperExit: WrapperExit | undefined;
  backend.worker.guest.getProcess = async (...args: Parameters<typeof getProcess>) => {
    const result = await getProcess(...args);
    const [ref] = args;
    const command = result.command;
    if (wrapperExit || !opened || ref.name !== axSessionSandboxName(opened.id, opened.gitlabUserId)
      || result.state !== "PROCESS_STATE_EXITED" || command?.[1] !== "/opt/ci-agent/ax-execute.mjs"
      || !command[3]?.endsWith("/" + axSessionExecutionId(opened.id, opened.gitlabUserId, "agent"))) return result;

    // The product may delete the Actor after this read. Capture only the
    // fixed supervisor phase from the exact sealed wrapper before that happens.
    const receipt: WrapperExit = { exitCode: result.exitCode, hasStderr: false };
    wrapperExit = receipt;
    try {
      let stderr = "";
      for await (const chunk of backend.worker.guest.readFile(ref, command[3] + "/stderr.log", AbortSignal.timeout(2_000))) {
        receipt.hasStderr ||= chunk.length > 0;
        stderr += chunk.toString("utf8");
        if (stderr.length > 8192) break;
      }
      const phase = /^AX Codex session supervisor failed phase=([a-z-]+)$/m.exec(stderr)?.[1];
      if (phase) receipt.supervisorPhase = pickPhase(phase, supervisorPhases);
    } catch { /* An unavailable receipt does not change the wrapper result. */ }
    return result;
  };
  const deleteTask = backend.worker.client.deleteTask.bind(backend.worker.client);
  const stopBackend = backend.worker.client.stopTaskBackend.bind(backend.worker.client);
  const retireStopped = backend.worker.client.retireStoppedTask.bind(backend.worker.client);
  const retiredActorNames = new Set<string>();
  const strictStops = new Map<string, string>();
  const suspendTask = backend.worker.client.suspendTask.bind(backend.worker.client);
  let sourceRoute: { name: string; atespace: string } | undefined;
  type SuspendFailure = "snapshot-store" | "redis-state" | "task-read" | "controller" | "unknown";
  const sourceSuspend: Array<{ outcome: string; phase?: string; exact?: boolean; grpcCode?: number; failure?: SuspendFailure }> = [];
  function classifySuspendFailure(details: unknown): SuspendFailure {
    if (typeof details !== "string" || details.length > 8192) return "unknown";
    if (details.startsWith("getting task:")) return "task-read";
    if (details.startsWith("updating task status:")) return "redis-state";
    if (!details.startsWith("suspending task on substrate:")) return "unknown";
    return details.includes("while building the snapshot URI for actor ") ? "snapshot-store" : "controller";
  }
  const controlPhases = ["Pending", "Provisioning", "Resuming", "Running", "Suspending", "Suspended", "Failed", "Terminating"] as const;
  backend.worker.client.suspendTask = async (...args: Parameters<typeof suspendTask>) => {
    if (!sourceRoute || !isDeepStrictEqual(args[0], sourceRoute) || sourceSuspend.length >= 3) return suspendTask(...args);
    try {
      const after = await suspendTask(...args);
      sourceSuspend.push({ outcome: "returned", phase: pickPhase(after.status?.phase, controlPhases),
        exact: after.metadata?.name === sourceRoute.name && after.metadata?.atespace === sourceRoute.atespace });
      return after;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      const details = error && typeof error === "object" && "details" in error ? error.details : undefined;
      sourceSuspend.push({ outcome: "threw", grpcCode: typeof code === "number" && Number.isInteger(code) &&
        code >= 0 && code <= 16 ? code : undefined, failure: classifySuspendFailure(details) });
      throw error;
    }
  };
  const observeBeforeRemoval = async (ref: Parameters<typeof deleteTask>[0]) => {
    for (const { execution, processId } of cleanupExecutions) {
      if (!processId || !isDeepStrictEqual(ref, execution.task)) continue;
      try {
        const signal = AbortSignal.timeout(2_000);
        const [native, result] = await Promise.all([getProcess(execution.task, processId, signal),
          readAxExecutionReceipt(backend.worker.guest, execution, signal)]);
        if (result && native.processId === processId && native.state === "PROCESS_STATE_EXITED" && result.exitCode === native.exitCode) {
          sealedCleanupResults.add(execution.executionId);
        }
      } catch { /* Leave the proof missing without altering product cleanup. */ }
    }
    const bound = expectedExit;
    if (bound && isDeepStrictEqual(ref, bound.task)) {
      try {
        const process = await backend.worker.guest.getProcess(bound.task, bound.processId, AbortSignal.timeout(2_000));
        exitedBeforeDelete ||= process.processId === bound.processId && process.state === "PROCESS_STATE_EXITED";
      } catch { /* Leave the fixture proof missing without altering product cleanup. */ }
    }
    for (const [sessionId, owner] of credentialOwners) {
      if (!owner.processId || !isDeepStrictEqual(ref, owner.execution.task)) continue;
      try {
        const process = await backend.worker.guest.getProcess(owner.execution.task, owner.processId, AbortSignal.timeout(2_000));
        if (process.processId === owner.processId && process.state === "PROCESS_STATE_EXITED") credentialExits.add(sessionId);
      } catch { /* Require an independently observed exit before deletion. */ }
    }
  };
  backend.worker.client.deleteTask = async (...args: Parameters<typeof deleteTask>) => {
    const native = await backend.worker.client.getTask(args[0]);
    assert(!native?.spec.pinnedActorTemplateUid, "Paired WebTTY used legacy deletion");
    await observeBeforeRemoval(args[0]);
    return deleteTask(...args);
  };
  backend.worker.client.stopTaskBackend = async (...args: Parameters<typeof stopBackend>) => {
    const [ref, identity] = args;
    await observeBeforeRemoval(ref);
    const result = await stopBackend(...args);
    if (result) strictStops.set(ref.name, identity.actorUid);
    return result;
  };
  backend.worker.client.retireStoppedTask = async (...args: Parameters<typeof retireStopped>) => {
    const result = await retireStopped(...args);
    retiredActorNames.add(args[0].name);
    return result;
  };
  try {
    const gitOrigin = await gitReplica.listen({ host, port: 0 });
    const origin = await app.listen({ host, port: 0 });
    config.publicBaseUrl = origin;
    const registered = await fetch(`${input.hostGitLab}/fixture/session-backends`, { method: "POST",
      body: JSON.stringify({ git: Number(new URL(gitOrigin).port), model: Number(new URL(origin).port) }),
      signal: AbortSignal.timeout(5_000) });
    assert.equal(registered.status, 204);
    const headers = { Origin: origin };
    const get = (url: string, cookie?: string) => fetch(new URL(url, origin), {
      redirect: "manual", headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) }, signal: AbortSignal.timeout(10_000),
    });
    async function login(user: string) {
      const start = await get("/api/auth/gitlab/start");
      assert.equal(start.status, 302);
      const authorize = new URL(start.headers.get("location")!);
      assert.equal(authorize.origin, config.gitlabUrl);
      authorize.searchParams.set("fixture_user", user);
      const authorized = await get(authorize.href);
      assert.equal(authorized.status, 302);
      const callback = new URL(authorized.headers.get("location")!);
      assert.equal(callback.origin, origin);
      const state = start.headers.getSetCookie()[0]?.split(";")[0];
      assert(state);
      const verified = await get(callback.href, state);
      assert.equal(verified.status, 302);
      const cookies = verified.headers.getSetCookie().filter(value => !value.includes("Max-Age=0")).map(value => value.split(";")[0]).join("; ");
      assert(cookies);
      assert.equal((await get("/api/auth/gitlab/me", cookies)).status, 200);
      return cookies;
    }
    const owner = await login("owner");
    const other = await login("other");
    const endpoint = `/api/tasks/${taskId}`;
    const detail = await get(endpoint, owner);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).task.id, taskId);
    const post = (operation: string, body: object, cookie = owner, sourceEndpoint = endpoint) => fetch(new URL(`${sourceEndpoint}/session/${operation}`, origin), {
      method: "POST", headers: { ...headers, Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
    async function openFailure(response: Response) {
      const receipt = await response.json().catch(() => undefined) as { reason?: unknown } | undefined;
      switch (receipt?.reason) {
        case "task_not_resumable": case "task_retiring": case "merge_request_changed":
        case "session_busy": case "session_changed": case "session_cleanup_incomplete":
        case "oauth_ax_required": case "gitlab_unavailable": case "session_unavailable":
          return receipt.reason;
        default: return "unclassified";
      }
    }
    const source = await until("normal report finalized and source Worker returned", async () => {
      const task = await store.getTask(taskId);
      return task?.status === "COMPLETED" && task.reportStatus === "REPORTED" &&
        !task.runOwner && !task.runClaimUntil && input.workerFinished() ? task : undefined;
    });
    assertAxBusinessTaskSessionAllowed(source);
    sourceRoute = source.runnerExecution?.execution.task;
    const note = await get(`${input.hostGitLab}/fixture/review-note?iid=${source.mergeRequest?.iid}`);
    assert.equal(note.status, 200);
    assert.deepEqual(await note.json(), { count: 1, taskLink: taskId, completed: true });
    assert(source.statusNoteId && source.mergeRequest?.iid);
    assert.deepEqual(source.publishedReviewDiscussions, []);
    const [published, mergeRequest, bot] = await Promise.all([
      gitlab.getMergeRequestNote(source.project.id, source.mergeRequest.iid, Number(source.statusNoteId)),
      gitlab.getMergeRequest(source.project.id, source.mergeRequest.iid), gitlab.getCurrentUser(),
    ]);
    assert(mergeRequest.id && bot.id && isVerifiedEmptyReviewNote(published, source, {
      projectId: source.project.id, iid: source.mergeRequest.iid, mrId: mergeRequest.id, botId: bot.id,
    }), "The ordinary review report did not publish its canonical zero-findings receipt");
    console.log("WebTTY fixture: ordinary review status note carried the canonical zero-findings receipt");

    async function open(cookie = owner, gitlabUserId = 1) {
      const response = await post("open", {}, cookie);
      if (response.status !== 200) {
        throw new Error(`Authorized AX Session open returned ${response.status} (${await openFailure(response)})`);
      }
      const session = (await response.json()).session;
      assert.equal(session.status, "OPEN");
      const row = await db.agentSession.findUniqueOrThrow({ where: { id: session.id } });
      assert.equal(row.taskId, taskId);
      assert.equal(row.gitlabUserId, gitlabUserId);
      opened = row;
      return row;
    }
    let row = await open();
    const attach = (cookie: string) => {
      const connection = openSocket(origin, `${endpoint}/session`, cookie);
      sockets.push(connection);
      return connection;
    };
    async function checkpoint() {
      const runtime = await db.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: row.id } });
      const observed = readAxSessionCheckpoint(runtime.checkpointJson);
      assert(observed.processId && observed.terminalPty, "Native AX process has no pinned PTY binding");
      return { processId: observed.processId, execution: observed.execution, pty: observed.terminalPty,
        credential: observed.credentialGuest?.appServer, hasCredentialGuest: observed.credentialGuest !== undefined };
    }
    type NativeCheckpoint = Awaited<ReturnType<typeof checkpoint>>;
    async function resize(connection: ReturnType<typeof attach>, cols: number, rows: number):
      Promise<NativeCheckpoint & { credential: NonNullable<NativeCheckpoint["credential"]> }>;
    async function resize(connection: ReturnType<typeof attach>, cols: number, rows: number, scope: "single"): Promise<NativeCheckpoint>;
    async function resize(connection: ReturnType<typeof attach>, cols: number, rows: number, scope: "paired" | "single" = "paired") {
      const ready = await until("native terminal readiness", () => {
        const code = connection.closeCode();
        if (code !== undefined) throw new Error(`WebTTY closed before native readiness (${code})`);
        return connection.control("ready");
      }, 85_000);
      assert.equal(ready.resize, true, "Fixed/unsupported terminal mode cannot prove native PTY resize");
      connection.resize(cols, rows);
      connection.send({ type: "resize", sequence: 1, cols, rows });
      assert.deepEqual(await until("PTY resize ACK", () => connection.control("resized")),
        { type: "resized", sequence: 1, cols, rows });
      const result = await checkpoint();
      assert.equal(result.pty.resize?.phase, "confirmed");
      assert.deepEqual([result.pty.resize?.cols, result.pty.resize?.rows], [cols, rows]);
      const { credential } = result;
      if (scope === "single") {
        assert.equal(result.hasCredentialGuest, false, "This native Session must not create a separate credential Guest");
      } else {
        assert(credential?.phase === "running" && credential.processId, "Paired AX WebTTY did not launch a separate credential Guest");
        assert.notDeepEqual(credential.execution.task, result.execution.task);
        credentialOwners.set(row.id, credential);
      }
      return result;
    }

    slowCodeGraphOpening = row.id;
    const first = attach(owner);
    const workspaceActor = { atespace: config.ax!.atespace, name: axSessionSandboxName(row.id, row.gitlabUserId!) };
    const readProbe = async (file: string, expected: string) => {
      try {
        let result = "";
        for await (const chunk of backend.worker.guest.readFile(workspaceActor, `${slowCodeGraphProbe}.${file}`, AbortSignal.timeout(3_000))) {
          result += chunk.toString("utf8");
        }
        return result.trim() === expected || undefined;
      } catch (error) {
        if (isAxReadFileNotFoundError(error)) return;
        throw error;
      }
    };
    const graphStarted = until("the prepared Workspace reached slow CodeGraph init", () =>
      verifiedPreparationFences.has(row.id) ? readProbe("started", "started") : undefined, 60_000)
      .then(() => console.log("WebTTY fixture: cold CodeGraph init entered its 35-second delay"));
    const [before] = await Promise.all([resize(first, 112, 37), graphStarted]);
    assert(await readProbe("indexed", "indexed"), "Ordinary paired WebTTY skipped the delayed workspace index");
    console.log("WebTTY fixture: paired terminal became ready after real slow CodeGraph initialization");
    const initialGit = await gitEvidence();
    assert(ownedWorkspaceGit.has(row.id) && verifiedPreparationFences.has(row.id) && initialGit.reads > 1 && initialGit.writes === 0,
      "Original workspace preparation did not use the read-only owned Guest relay");
    const unauthorized = attach(other);
    assert.equal(await until("another developer refused", unauthorized.closeCode), 4403);
    first.close();
    assert.equal(await until("first socket disconnected", first.closeCode), 1000);
    const next = attach(owner);
    const after = await resize(next, 94, 31);
    assert.equal(after.processId, before.processId);
    assert.equal(after.credential.processId, before.credential.processId);
    assert.deepEqual(after.execution, before.execution);
    assert.deepEqual(after.pty.binding, before.pty.binding);
    assert.equal((await store.getSession(taskId))?.id, row.id);
    assert(!next.hasReply("WEBTTY_FIXTURE_RESPONSE"));
    const prompt = "WEBTTY_FIXTURE_REQUEST";
    terminalInput = { processId: after.processId, task: after.execution.task };
    async function writeTerminal(connection: ReturnType<typeof attach>, data: string, label: string) {
      const index = inputWrites.length;
      connection.send({ type: "input", data });
      await until(label, () => {
        const state = inputWrites[index]?.state;
        assert.notEqual(state, "failed", "Guest rejected the WebTTY input");
        return state === "confirmed" || undefined;
      });
    }
    async function trustSyntheticWorkspace(connection: ReturnType<typeof attach>) {
      await writeTerminal(connection, "1", "Guest confirmed the trust option selection");
      await writeTerminal(connection, "\r", "Guest confirmed the explicit trust choice");
    }
    const showsTrust = (connection: ReturnType<typeof attach>) =>
      connection.hasVisibleText(trustPrompt) && connection.hasVisibleText(trustOption);
    // Reconnect replays terminal output containing old prompts, so read the rendered screen.
    await until("visible synthetic workspace trust prompt", () =>
      showsTrust(next) || undefined, 45_000);
    await trustSyntheticWorkspace(next);
    await until("visible Codex composer after trust", () =>
      !next.hasVisibleText(trustPrompt) && next.hasVisibleText(composer) || undefined, 45_000);
    async function submitPrompt(text: string) {
      const previous = (await inspectModelWire()).webttyRequests;
      assert(typeof previous === "number");
      await writeTerminal(next, text, "Guest confirmed the complete WebTTY input");
      await until("Codex rendered the complete draft", () => next.hasVisibleText(text) || undefined);
      await sleep(pasteEnterWindowMs);
      await writeTerminal(next, "\r", "Guest confirmed the WebTTY prompt submission");
      await until("native model received the submitted WebTTY input", async () => {
        const { webttyRequests } = await inspectModelWire();
        assert(typeof webttyRequests === "number");
        return webttyRequests > previous || undefined;
      }, 45_000);
    }
    wireBeforeInput = await inspectModelWire();
    await submitPrompt(prompt);
    assert(await until("native synthetic answer", () => next.hasReply("WEBTTY_FIXTURE_RESPONSE") || undefined, 25_000));

    const descriptorPath = `${after.credential.execution.directory}/private/native-app-server.json`;
    let descriptorPresent = false;
    for await (const chunk of backend.worker.guest.readFile(after.credential.execution.task, descriptorPath)) {
      if (chunk.length) descriptorPresent = true;
    }
    assert(descriptorPresent, "Pinned AX WebTTY did not start the scoped native app-server");
    const credentialTask = await backend.worker.client.getTask(after.credential.execution.task);
    assert(credentialTask?.status?.pinnedActorUid && credentialTask.spec.pinnedActorTemplateUid);
    const original = source.runnerExecution?.execution.task;
    assert(original);
    const verifiedTemplate = observedTemplates.get(original.name);
    assert(verifiedTemplate, "Ordinary review template was not observed on its original route");
    const currentWorkspace = await backend.worker.client.getTask(after.execution.task);
    assert(currentWorkspace?.status?.pinnedActorUid);
    assert.notEqual(currentWorkspace.status.pinnedActorUid, credentialTask.status.pinnedActorUid);
    assert.equal(currentWorkspace.status.requireStrictStopWorker, true, "Workspace must use the checked Worker admission");
    assert.equal(credentialTask.status.requireStrictStopWorker, true, "Credential Guest must use the checked Worker admission");
    console.log("WebTTY fixture: strict Worker placement confirmed for both paired Guests");
    assert.equal(currentWorkspace.spec.pinnedActorTemplateUid, verifiedTemplate.uid);
    assert.equal(credentialTask.spec.pinnedActorTemplateUid, verifiedTemplate.uid);
    console.log("WebTTY fixture: AX Control proved the original ordinary review template for both paired Guests");
    const workspacePath = (await store.getSession(taskId))?.workspacePath;
    assert(workspacePath);
    await assert.rejects(async () => {
      for await (const _chunk of backend.worker.guest.readFile(after.credential.execution.task, `${workspacePath}/example.ts`)) {
        throw new Error("The pinned credential Guest inherited workspace files");
      }
    }, isAxReadFileNotFoundError);
    const credentialFile = `${after.credential.execution.directory}/private/.codex/auth.json`;
    await assert.rejects(async () => {
      for await (const _chunk of backend.worker.guest.readFile(after.execution.task, credentialFile)) {
        throw new Error("AX workspace Guest could read credential-side auth material");
      }
    }, isAxReadFileNotFoundError);
    const liveReceipt = await readLiveTurnReceipt(backend.worker.guest, after.credential.execution, prompt);
    assert.deepEqual(liveReceipt, { completed: true });
    const liveProcess = await backend.worker.guest.getProcess(after.execution.task, after.processId);
    assert.equal(liveProcess.state, "PROCESS_STATE_RUNNING");
    assert.equal(liveProcess.processId, before.processId);
    assert.equal((await store.getSession(taskId))?.status, "OPEN");
    await until("initial completed turn on the bound original thread", () => next.selectCompletedTurn(), 25_000);
    async function terminalTurn(text: string) {
      const previous = await next.selectCompletedTurn();
      await submitPrompt(text);
      return until("exact completed native turn receipt", async () => {
        const current = await next.selectCompletedTurn();
        return current && current !== previous ? current : undefined;
      }, 25_000);
    }
    const approvedTurn = await terminalTurn("WEBTTY_FIXTURE_REQUEST_EXPLICIT_APPROVAL");
    assert(await until("approved native turn with distinct answer", () => next.hasReply("WEBTTY_FIXTURE_APPROVED_RESULT") || undefined, 25_000));
    assert.notEqual(await terminalTurn("WEBTTY_FIXTURE_REQUEST_ADJACENT_PRIVATE"), approvedTurn);

    const text = `/ask approved-terminal-turn=${approvedTurn}\nWEBTTY_FIXTURE_CANONICAL_ASK`;
    const canonicalNote = async (gitlabUserId: number) => {
      const user = await userAuth.authenticateUserId(gitlabUserId);
      assert(user && user.id === gitlabUserId);
      const client = new GitLabClient({ baseUrl: config.gitlabUrl, token: user.accessToken, authType: "bearer" });
      const note = await client.createMergeRequestNote({ projectId: source.project.id, mergeRequestIid: source.mergeRequest!.iid, body: text });
      assert(note?.id);
      return { id: note.id, user: { id: user.id, username: user.username } };
    };
    async function deliver(note: Awaited<ReturnType<typeof canonicalNote>>, head = source.headSha, body = text) {
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: {
        object_kind: "note", event_type: "note", user: note.user,
        project: { id: source.project.id, path_with_namespace: source.project.pathWithNamespace, default_branch: "main" },
        merge_request: { iid: source.mergeRequest!.iid, title: source.mergeRequest!.title, source_branch: source.mergeRequest!.sourceBranch,
          target_branch: source.mergeRequest!.targetBranch, last_commit: { id: head } },
        object_attributes: { id: note.id, note: body, action: "create", noteable_type: "MergeRequest" },
      } });
      assert.equal(response.statusCode, 200);
      return response.json<{ status: string; taskId?: string; reason?: string }>();
    }
    const ownerNote = await canonicalNote(1);
    const otherNote = await canonicalNote(2);
    assert.equal((await deliver(otherNote)).reason, "published_review_required");
    assert.equal((await deliver(ownerNote, "af".repeat(20))).reason, "merge_request_changed");
    assert.equal((await deliver(ownerNote, source.headSha, `${text} changed`)).reason, "public_note_unverified");
    const askBefore = await inspectModelWire();
    verifiedRunningActors.clear();
    const [queued, redelivery] = await Promise.all([deliver(ownerNote), deliver(ownerNote)]);
    assert.equal(queued.status, "queued", `Canonical owner delivery: ${queued.reason ?? "unclassified"}`);
    assert(queued.taskId);
    assert.deepEqual(redelivery, queued);
    const report = await until("ordinary Worker reported the authorized terminal answer", async () => {
      const task = await store.getTask(queued.taskId!);
      assert.notEqual(task?.status, "FAILED", "The ordinary Worker refused the approved terminal turn");
      return task?.reportStatus === "REPORTED" ? task : undefined;
    }, 45_000);
    assert.equal(report.runnerExecution, undefined, "The Worker started a second AX execution for a live question");
    assert.equal((report.payload as Record<string, unknown>)?.axLiveQuestionDispatch, "answered");
    assert.deepEqual(await deliver(ownerNote), queued);
    const written = await get(`${input.hostGitLab}/fixture/ask-note`);
    assert.deepEqual(await written.json(), { created: 1, updated: 1, answer: "WEBTTY_FIXTURE_CANONICAL_ANSWER_FROM_APPROVED_TURN" });
    const askAfter = await inspectModelWire();
    assert((askBefore.oauthResponses ?? 0) > 0, "The original native terminal did not use the OAuth model wire");
    assert.equal(askAfter.oauthCanonicalAskRequests, (askBefore.oauthCanonicalAskRequests ?? 0) + 1);
    assert.equal(askAfter.canonicalAskRequests, (askBefore.canonicalAskRequests ?? 0) + 1);
    assert.equal(askAfter.canonicalAskApprovedOnly, (askBefore.canonicalAskApprovedOnly ?? 0) + 1);
    assert.equal(askAfter.canonicalAskExecutionTools, askBefore.canonicalAskExecutionTools);
    assert.equal(verifiedRunningActors.get(after.credential.execution.task.name), credentialTask.status.pinnedActorUid);
    console.log("WebTTY fixture: AX Control verified the exact running pinned credential Actor for the approved turn");
    assert.equal((await backend.worker.guest.getProcess(after.execution.task, after.processId)).processId, before.processId);
    console.log("WebTTY fixture: ordinary Worker reported one canonically approved native turn with read-only model context and one deduplicated GitLab answer");
    const gitPipeSignal = AbortSignal.timeout(40_000);
    const readsBeforeStockGit = (await gitEvidence()).reads;
    const proof = await backend.worker.guest.startProcess(after.execution.task, { cwd: workspacePath, timeoutMs: 30_000,
      command: ["sh", "-ec", 'git -c protocol.version=2 ls-remote origin HEAD && git -c protocol.version=2 fetch --no-tags origin HEAD'],
    }, gitPipeSignal);
    let listing = "";
    const followed = await backend.worker.guest.followProcess(after.execution.task, proof.processId, {
      signal: gitPipeSignal, timeoutMs: 30_000,
      onOutput(kind, bytes) {
        if (kind === "stdout") {
          listing += bytes.toString("utf8");
          assert(listing.length <= 4096);
        }
      },
    });
    assert(followed.process.processId === proof.processId && followed.process.exitCode === 0 &&
      source.headSha && listing.split("\n").some(line => line === source.headSha + "\tHEAD"));
    assert((await gitEvidence()).reads >= readsBeforeStockGit + 3, "Stock Git did not make multiple requests through the original owned Guest relay");
    await submitPrompt("WEBTTY_FIXTURE_REQUEST_AFTER_LIVE_READ");
    const gitBefore = await gitEvidence();
    await submitPrompt("WEBTTY_FIXTURE_REQUEST_GIT");
    await until("stock Codex completed Git inside the original workspace", () => next.hasReply("WEBTTY_FIXTURE_GIT_SUCCESS") || undefined, 45_000);
    const gitReceipt = await gitEvidence();
    assert(gitReceipt.reads > gitBefore.reads && gitReceipt.writes === gitBefore.writes + 1 && gitReceipt.published);
    console.log("WebTTY fixture: original paired Workspace used scoped Git for initial checkout, stock fetch and one push");
    console.log("WebTTY fixture: native rollout contained a completed synthetic turn while the same terminal remained writable");
    expectedExit = { task: after.execution.task, processId: after.processId };
    const close = await post("close", { sessionId: row.id });
    if (close.status === 409) {
      assert.equal((await close.json()).reason, "cleanup_pending");
      const pending = await store.getSession(taskId);
      assert.equal(pending?.id, row.id);
      assert.equal(pending?.status, "CLOSED");
    } else {
      assert.equal(close.status, 200);
    }
    async function requireCleanup(sessionId: string, scope: "paired" | "single" = "paired") {
      await until("native exit, sandbox deletion and release", async () => {
        const bound = expectedExit!;
        const credential = credentialOwners.get(sessionId);
        if (scope === "paired") assert(credential, "Owned credential process was never observed");
        else assert.equal(credential, undefined, "This native Session unexpectedly created a paired credential process");
        const [current, sandboxAbsent, credentialAbsent, runtimeCount, reservations] = await Promise.all([
          store.getSession(taskId),
          backend.worker.client.getTask(bound.task, AbortSignal.timeout(3_000)).then(task => !task),
          credential ? backend.worker.client.getTask(credential.execution.task, AbortSignal.timeout(3_000)).then(task => !task) : true,
          db.axSessionRuntime.count({ where: { sessionId } }),
          db.axCredentialReservation.count({ where: { taskId } }),
        ]);
        cleanupState = { nativeExited: exitedBeforeDelete, sessionClosed: current?.status === "CLOSED" && current.id === sessionId,
          sandboxAbsent, runtimeReleased: runtimeCount === 0, reservations };
        return (!credential || credentialExits.has(sessionId)) && credentialAbsent && cleanupState.nativeExited && cleanupState.sessionClosed && cleanupState.sandboxAbsent &&
          cleanupState.runtimeReleased && reservations === 0 || undefined;
      });
    }
    await requireCleanup(row.id);
    assert.equal(gitRelayExits.get(row.id), 1, "The original Guest relay did not produce one exact exit receipt");
    console.log("WebTTY fixture: original owned Guest relay served initial checkout, stock ls-remote and fetch, then exited exactly once");
    console.log("WebTTY fixture: separate signed-in workspace and credential Guests exited and retired");
    assert.equal(strictStops.get(after.execution.task.name), currentWorkspace.status.pinnedActorUid);
    assert.equal(strictStops.get(after.credential.execution.task.name), credentialTask.status.pinnedActorUid);
    assert(retiredActorNames.has(after.execution.task.name) && retiredActorNames.has(after.credential.execution.task.name));
    assert(await backend.worker.client.getTask(original), "Strict retirement removed the ordinary review source");
    console.log("WebTTY fixture: both strict retirement receipts preserved the ordinary review source");
    console.log("WebTTY fixture: authenticated task, pinned native PTY changed twice, same process on reconnect, native response and close verified");

    const firstSession = row.id;
    const archived = await db.axSessionHistoryArchive.findFirst({
      where: { taskId, sourceSessionId: firstSession, gitlabUserId: 1, executionId: after.credential.execution.executionId },
      select: { status: true, reason: true },
    });
    assert.deepEqual(archived, { status: "resumed", reason: null }, "The stopped native session must have an enabled history archive");

    async function waitForReleasedClaim(sessionId: string) {
      await until("Session runtime claim to settle", async () => {
        const [claim] = await db.$queryRaw<Array<{ active: boolean }>>`
          SELECT "runClaimUntil" > clock_timestamp() AS active
          FROM "AxSessionRuntime" WHERE "sessionId" = ${sessionId}
        `;
        return !claim?.active || undefined;
      }, 90_000);
    }

    const pristine = await open();
    const pristineName = axSessionSandboxName(pristine.id, pristine.gitlabUserId);
    const resumeBorrowed = backend.worker.client.resumeBorrowedSessionTask.bind(backend.worker.client);
    const retirePristine = backend.worker.client.retirePristineBorrowedTask.bind(backend.worker.client);
    const releaseStartup = Promise.withResolvers<void>();
    let originalResume = 0;
    const exactRetirement: boolean[] = [];
    backend.worker.client.resumeBorrowedSessionTask = async (...args: Parameters<typeof resumeBorrowed>) => {
      if (args[0].metadata.name !== pristineName) return resumeBorrowed(...args);
      assert.equal(++originalResume, 1, "Cleanup must not resume an Actor that never ran");
      await releaseStartup.promise;
      throw new Error("Synthetic owner cancellation before first Worker assignment");
    };
    backend.worker.client.retirePristineBorrowedTask = async (...args: Parameters<typeof retirePristine>) => {
      const accepted = await retirePristine(...args);
      if (args[0].name === pristineName && accepted) exactRetirement.push(args[4]);
      return accepted;
    };
    try {
      attach(owner);
      await until("ordinary Workspace bound before the first assignment", () => originalResume === 1 || undefined, 75_000);
      const runtimeRow = await db.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: pristine.id } });
      const checkpoint = readAxSessionCheckpoint(runtimeRow.checkpointJson);
      assert.equal(checkpoint.phase, "prepared");
      assert.equal(checkpoint.processId, undefined);
      assert(checkpoint.borrowedWorkspace?.actorUid && checkpoint.sandboxTaskGeneration);
      const closing = post("close", { sessionId: pristine.id });
      try {
        await until("owner closed the unassigned Session", async () => {
          const item = await store.getSession(taskId);
          return item?.id === pristine.id && item.status === "CLOSED" || undefined;
        });
      } finally {
        releaseStartup.resolve();
      }
      const closeResponse = await closing;
      assert([200, 409].includes(closeResponse.status));
      await waitForReleasedClaim(pristine.id);
      await runtime.reconcile();
      assert.deepEqual(exactRetirement, [false, true], "Expected both real exact retirement receipts");
      assert.equal(await db.axSessionRuntime.count({ where: { sessionId: pristine.id } }), 0);
      assert.equal(await db.axCredentialReservation.count({ where: { taskId, attemptId: checkpoint.execution.executionId } }), 0);
      assert.equal(await backend.worker.client.getTask(checkpoint.execution.task), undefined);
      assert(await backend.worker.client.getTask(original), "Pristine retirement removed the ordinary review source");
    } finally {
      releaseStartup.resolve();
      backend.worker.client.resumeBorrowedSessionTask = resumeBorrowed;
      backend.worker.client.retirePristineBorrowedTask = retirePristine;
    }
    console.log("WebTTY fixture: owner closed an unassigned paired Workspace with an exact pristine receipt and no resume");

    const interrupted = await open();
    const interruptedOwner = interrupted.gitlabUserId;
    assert.equal(interruptedOwner, 1);
    const sandboxName = axSessionSandboxName(interrupted.id, interruptedOwner);
    const proceed = Promise.withResolvers<void>();
    const waitForReady = backend.worker.client.waitForReady.bind(backend.worker.client);
    let workspaceReady = false;
    backend.worker.client.waitForReady = async (...args: Parameters<typeof waitForReady>) => {
      const ready = await waitForReady(...args);
      if (args[0].name === sandboxName) {
        workspaceReady = true;
        await proceed.promise;
      }
      return ready;
    };
    try {
      attach(owner);
      await until("AX workspace sandbox ready before preparation dispatch", () => workspaceReady || undefined, 75_000);
      const saved = await db.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: interrupted.id } });
      const checkpoint = readAxSessionCheckpoint(saved.checkpointJson);
      assert.equal(checkpoint.execution.task.name, sandboxName);
      assert.equal(checkpoint.execution.executionId, axSessionExecutionId(interrupted.id, interruptedOwner, "workspace"));
      assert.equal(checkpoint.phase, "prepared");
      assert.equal(checkpoint.processId, undefined);

      const closing = post("close", { sessionId: interrupted.id });
      try {
        await until("owner closed the preparing Session", async () => {
          const session = await store.getSession(taskId);
          return session?.id === interrupted.id && session.status === "CLOSED" || undefined;
        });
      } finally {
        proceed.resolve();
      }
      const response = await closing;
      assert.equal(response.status, 409);
      assert.equal((await response.json()).reason, "cleanup_pending");
      await waitForReleasedClaim(interrupted.id);
      const settled = await runtime.reconcile();
      if (settled.cleaned < 1) {
        const row = await db.axSessionRuntime.findUnique({ where: { sessionId: interrupted.id } });
        const saved = row ? readAxSessionCheckpoint(row.checkpointJson) : undefined;
        const observed = await backend.worker.client.getTask(checkpoint.execution.task, AbortSignal.timeout(3_000));
        const borrowed = saved?.borrowedWorkspace;
        const coordinates = observed && borrowed && await backend.worker.client.observeRunningPinnedActorStopCoordinates(
          observed, borrowed.template, AbortSignal.timeout(3_000),
        ).catch(() => undefined);
        const phase = pickPhase(observed?.status?.phase, controlPhases);
        console.log("WebTTY fixture prelaunch strict cleanup", JSON.stringify({
          result: settled.retained ? "retained" : "unclaimed", runtime: saved?.phase ?? "absent", actor: phase ?? "unavailable",
          exactActor: Boolean(observed && borrowed?.actorUid === observed.status?.pinnedActorUid), coordinates: Boolean(coordinates),
          journal: borrowed?.retirement?.phase ?? "absent", controlStop: observed?.status?.strictStop?.completed ? "completed"
            : observed?.status?.strictStop ? "pending" : "absent",
        }));
      }
      assert(settled.cleaned >= 1);
      assert.equal(await db.axSessionRuntime.count({ where: { sessionId: interrupted.id } }), 0);
      assert.equal(await backend.worker.client.getTask(checkpoint.execution.task), undefined);
    } finally {
      proceed.resolve();
      backend.worker.client.waitForReady = waitForReady;
    }

    row = await open();
    assert.notEqual(row.id, firstSession);
    assert.notEqual(row.id, interrupted.id);
    console.log("WebTTY fixture: close during workspace preparation removed the exact sandbox and allowed a fresh Session");
    // Shorten only this isolated PostgreSQL fixture row before it has a native process.
    // SessionManager still reads the row and schedules the production expiration itself.
    assert.equal(await db.$executeRaw`UPDATE "AgentSession"
      SET "expiresAt" = clock_timestamp() + interval '105 seconds'
      WHERE id = ${row.id} AND "taskId" = ${taskId} AND "createdAt" = ${row.createdAt}
        AND status = 'OPEN' AND "gitlabUserId" = 1`, 1);
    const expiring = attach(owner);
    const expiryProcess = await resize(expiring, 100, 33);
    assert.notEqual(expiryProcess.execution.executionId, after.execution.executionId);
    cleanupExecutions = [expiryProcess, expiryProcess.credential];
    const deadline = (await db.agentSession.findUniqueOrThrow({ where: { id: row.id } })).expiresAt.getTime();
    for (const { execution } of cleanupExecutions) {
      const parts: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of backend.worker.guest.readFile(execution.task, execution.requestPath, AbortSignal.timeout(3_000))) {
        bytes += chunk.length;
        assert(bytes <= 32 * 1024 * 1024, "Paired execution request exceeded its read limit");
        parts.push(chunk);
      }
      const sealed = Buffer.concat(parts);
      assert.equal(createHash("sha256").update(sealed).digest("hex"), execution.requestHash);
      const request = JSON.parse(sealed.toString());
      assert.equal(request.pairedSessionDeadline, deadline);
      if (execution.executionId === expiryProcess.credential.execution.executionId) {
        const overrides = JSON.parse(request.command[3]);
        assert(Array.isArray(overrides) && overrides.includes("model=gpt-5.4"), "The paired app-server lost the ordinary Session's model preference");
        console.log("WebTTY fixture: ordinary Session command configuration reached its sealed credential Guest");
      }
    }
    terminalInput = { processId: expiryProcess.processId, task: expiryProcess.execution.task };
    const resumedScreen = await until("resumed Codex screen", () => {
      if (showsTrust(expiring)) return "trust";
      if (expiring.hasVisibleText(composer) || expiring.hasReply("WEBTTY_FIXTURE_RESPONSE")) return "ready";
    });
    if (resumedScreen === "trust") await trustSyntheticWorkspace(expiring);
    await until("previous reply restored in the new native process", () => expiring.hasReply("WEBTTY_FIXTURE_RESPONSE") || undefined);
    console.log("WebTTY fixture: original reply restored from the archive in a distinct native process");
    exitedBeforeDelete = false;
    cleanupState = undefined;
    stopReceipts.length = 0;
    expectedExit = { task: expiryProcess.execution.task, processId: expiryProcess.processId };
    const beforeExpiryRequests = (await inspectModelWire()).webttyRequests;
    await until("production expiry audit", async () => {
      const events = await db.auditEvent.findMany({ where: { taskId, action: "session_close", source: "system", result: "expired" } });
      return events.some(event => {
        const detail = event.detail ? JSON.parse(event.detail) : undefined;
        return detail?.sessionId === row.id && ["timer", "ax_heartbeat"].includes(detail.via);
      }) || undefined;
    }, 120_000);
    const beforeExpiredInput = inputWrites.length;
    expiring.send({ type: "input", data: "WEBTTY_FIXTURE_REQUEST_AFTER_EXPIRY\r" });
    // This fixture embeds createServerApp without the production index.ts scheduler.
    // Reconcile once after the original owner finishes or its durable claim lapses.
    await waitForReleasedClaim(row.id);
    expirySweep = await runtime.reconcile();
    await requireCleanup(row.id);
    assert.equal(inputWrites.length, beforeExpiredInput, "Expired terminal submitted input to the original Guest");
    assert.equal((await inspectModelWire()).webttyRequests, beforeExpiryRequests, "Expired terminal submitted a model request");
    assert.equal(sealedCleanupResults.size, 2, "Both original Guests must publish their matching sealed result before retirement");
    assert(await db.axSessionHistoryArchive.findFirst({ where: { taskId, sourceSessionId: row.id,
      executionId: expiryProcess.credential.execution.executionId } }), "Credential Guest retirement must preserve its history archive");
    const reconnect = attach(owner);
    assert.equal(await until("expired Session refuses reconnect", reconnect.closeCode), 4404);
    console.log("WebTTY fixture: distinct native Session expired without manual close; original Guest exit, sandbox deletion and reservation release verified");

    const expiredSessionId = row.id;
    const beforeAgent = await open();
    const credentialName = axSessionCredentialGuestName(beforeAgent.id, 1);
    const finishStartupRead = Promise.withResolvers<void>();
    const readFile = backend.worker.guest.readFile.bind(backend.worker.guest);
    let observedBeforeAgent: ReturnType<typeof readAxSessionCheckpoint> | undefined;
    backend.worker.guest.readFile = async function* (...args: Parameters<typeof readFile>) {
      if (!observedBeforeAgent && args[0].name === credentialName && args[1].endsWith("/request.json")) {
        const saved = await db.axSessionRuntime.findUnique({ where: { sessionId: beforeAgent.id } });
        const checkpoint = saved && readAxSessionCheckpoint(saved.checkpointJson);
        const server = checkpoint?.credentialGuest?.appServer;
        if (checkpoint?.phase === "prepared" && server?.phase === "running" &&
            isDeepStrictEqual(args[0], server.execution.task) && args[1] === server.execution.requestPath) {
          observedBeforeAgent = checkpoint;
          await finishStartupRead.promise;
        }
      }
      yield* readFile(...args);
    };
    try {
      const starting = attach(owner);
      const checkpoint = await until("credential Guest running before Workspace agent launch", () => observedBeforeAgent, 75_000);
      const server = checkpoint.credentialGuest?.appServer;
      const workspaceActorUid = checkpoint.borrowedWorkspace?.actorUid;
      const credentialActorUid = checkpoint.credentialGuest?.actorUid;
      assert(server?.processId && workspaceActorUid && credentialActorUid);
      assert.equal(checkpoint.execution.executionId, axSessionExecutionId(beforeAgent.id, 1, "agent"));
      assert.equal(checkpoint.processId, undefined);
      assert.equal(starting.control("ready"), undefined);
      credentialOwners.set(beforeAgent.id, server);
      cleanupExecutions = [server];
      sealedCleanupResults.clear();
      const closing = post("close", { sessionId: beforeAgent.id });
      try {
        await until("owner closed before Workspace agent launch", async () => {
          const session = await store.getSession(taskId);
          return session?.id === beforeAgent.id && session.status === "CLOSED" || undefined;
        });
      } finally {
        finishStartupRead.resolve();
      }
      const response = await closing;
      if (response.status === 409) assert.equal((await response.json()).reason, "cleanup_pending");
      else assert.equal(response.status, 200);
      await waitForReleasedClaim(beforeAgent.id);
      await runtime.reconcile();
      assert.equal(await db.axSessionRuntime.count({ where: { sessionId: beforeAgent.id } }), 0);
      assert.equal(await db.axCredentialReservation.count({ where: { taskId,
        attemptId: { in: [checkpoint.execution.executionId, server.execution.executionId] },
      } }), 0);
      assert(credentialExits.has(beforeAgent.id) && sealedCleanupResults.has(server.execution.executionId));
      assert.equal(strictStops.get(server.execution.task.name), credentialActorUid);
      assert.equal(strictStops.get(checkpoint.execution.task.name), workspaceActorUid);
      assert.equal(await backend.worker.client.getTask(server.execution.task), undefined);
      assert.equal(await backend.worker.client.getTask(checkpoint.execution.task), undefined);
      assert(await backend.worker.client.getTask(original), "Closing before agent startup retired the ordinary review source");
      assert.equal(starting.control("ready"), undefined);
      console.log("WebTTY fixture: close after credential start and before Workspace agent launch retired both exact Guests");
    } finally {
      finishStartupRead.resolve();
      backend.worker.guest.readFile = readFile;
    }

    row = await open(other, 2);
    assert.notEqual(row.id, expiredSessionId);
    assert.notEqual(row.id, beforeAgent.id);
    const replacement = attach(other);
    const replacementProcess = await resize(replacement, 100, 33, "single");
    assert.notEqual(replacementProcess.execution.task.name, expiryProcess.execution.task.name);
    const previousOwner = attach(owner);
    assert.equal(await until("previous owner refused by the replacement Session", previousOwner.closeCode), 4403);
    terminalInput = { processId: replacementProcess.processId, task: replacementProcess.execution.task };
    const replacementScreen = await until("replacement native screen", () => {
      if (showsTrust(replacement)) return "trust";
      if (replacement.hasVisibleText(composer)) return "ready";
    }, 45_000);
    if (replacementScreen === "trust") await trustSyntheticWorkspace(replacement);
    await until("replacement Codex composer", () => replacement.hasVisibleText(composer) || undefined, 45_000);
    assert(!replacement.hasReply("WEBTTY_FIXTURE_RESPONSE"), "Replacement exposed the previous user's native reply");
    exitedBeforeDelete = false;
    expectedExit = { task: replacementProcess.execution.task, processId: replacementProcess.processId };
    assert.equal((await post("close", { sessionId: row.id }, other)).status, 200);
    await requireCleanup(row.id, "single");
    console.log("WebTTY fixture: replacement owner reached the native composer without the previous owner's history, and cleanup completed");

    const claudeSource = await input.prepareClaudeSource();
    try {
      const source = await until("resumable ordinary AX Claude task", async () => {
        const task = await store.getTask(claudeSource);
        return task?.runOwner || task?.runClaimUntil ? undefined : task;
      });
      assertAxBusinessTaskSessionAllowed(source);
      assert.equal(source.agent, "claude");
      const claudeEndpoint = `/api/tasks/${claudeSource}`;
      const response = await post("open", {}, owner, claudeEndpoint);
      assert.equal(response.status, 200);
      const { session: missingSession } = await response.json();
      const missing = openSocket(origin, `${claudeEndpoint}/session`, owner);
      sockets.push(missing);
      assert.equal(await until("missing Claude executable close", missing.closeCode, 85_000), 4410);
      assert.equal(missing.closeReason(), "agent_executable_unavailable");
      assert.equal(missing.control("ready"), undefined);
      const ref = { atespace: config.ax!.atespace, name: axSessionSandboxName(missingSession.id, 1) };
      await until("missing executable workspace and reservation cleanup", async () => {
        const current = await store.getSession(claudeSource);
        return current?.id === missingSession.id && current.status === "CLOSED" &&
          await db.axSessionRuntime.count({ where: { sessionId: current.id } }) === 0 &&
          await db.axCredentialReservation.count({ where: { taskId: claudeSource } }) === 0 &&
          !await backend.worker.client.getTask(ref) || undefined;
      });
      const revoked = await db.proxyTaskToken.findMany({ where: { taskId: claudeSource, sessionId: missingSession.id } });
      assert.equal(revoked.length, 1);
      assert(revoked[0]?.revokedAt, "Missing executable left the scoped Claude token active");
      console.log("WebTTY fixture: AX reported the missing Claude executable before readiness and removed the Session sandbox");
    } finally {
      if ((await store.getSession(claudeSource))?.status === "OPEN") await sessions.close(claudeSource);
    }

    // This synthetic project has completed its stock-provider checks.
    // Bind the existing scoped Copilot delivery for the refresh regression.
    input.scopedCopilotStarted();
    const previousBindings = (await store.listCredentialBindingsByTarget("project", String(source.project.id)))
      .filter(binding => binding.runnerAgent === "codex");
    for (const binding of previousBindings) assert(await store.deleteCredentialBinding(binding.id));
    const scoped = await store.createCredential({ method: "copilot", label: "Synthetic WebTTY scoped model",
      ownerGitlabUserId: 1, ownerUsername: "fixture",
      encryptedMaterial: Buffer.from(encrypt(syntheticGithubIdentity, key)) });
    await store.createCredentialBinding({ credentialId: scoped.id, runnerAgent: "codex", targetKind: "project",
      targetRef: String(source.project.id), boundByUserId: 1 });
    row = await open(owner);
    const originalToken = await store.getGitLabUserCredential(1);
    assert(originalToken);
    const originalDeadline = Date.now() + 135_000;
    const shortened = await store.replaceGitLabUserTokens(1, originalToken.selectorHash, {
      ...originalToken, accessTokenExpiresAt: new Date(originalDeadline).toISOString(),
    });
    assert(shortened && row.expiresAt.getTime() > originalDeadline + 120_000);
    const nativeExecutionId = axSessionExecutionId(row.id, 1, "agent");
    const startProcess = backend.worker.guest.startProcess.bind(backend.worker.guest);
    let nativeDeadline: number | undefined;
    backend.worker.guest.startProcess = async (...args: Parameters<typeof startProcess>) => {
      const [route, launch] = args;
      if (route.name === axSessionSandboxName(row.id, 1) && launch.command[1] === "/opt/ci-agent/ax-execute.mjs" &&
          launch.command[3]?.endsWith(`/${nativeExecutionId}`) && typeof launch.timeoutMs === "number") {
        nativeDeadline = Date.now() + launch.timeoutMs;
      }
      return startProcess(...args);
    };
    const oldAccess = attach(owner);
    let originalProcess;
    try { originalProcess = await resize(oldAccess, 112, 37, "single"); }
    finally { backend.worker.guest.startProcess = startProcess; }
    const savedOwner = await db.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: row.id } });
    const templateProof = { db, client: backend.worker.client, owner: {
      taskId, sessionId: row.id, gitlabUserId: row.gitlabUserId, runOwner: savedOwner.runOwner,
    } };
    assert(readAxSessionCheckpoint(savedOwner.checkpointJson).sandboxTaskGeneration);
    const native = await backend.worker.client.getTask(originalProcess.execution.task);
    assert(native?.status?.id);
    const projected = await backend.worker.client.observeGeneratedWorkspaceTemplate(native);
    const descriptor = await observeOwnedAxSessionWorkspaceTemplate(templateProof);
    assert(descriptor && descriptor.atespace === native.metadata.atespace && descriptor.name !== native.metadata.name);
    assert.deepEqual(descriptor, projected);
    await assert.rejects(observeOwnedAxSessionWorkspaceTemplate({ ...templateProof, owner: { ...templateProof.owner, gitlabUserId: 2 } }));
    assert.equal(await observeOwnedAxSessionWorkspaceTemplate({ ...templateProof, client: {
      getTask: async () => ({ ...native, status: { ...native.status, id: "same-name-replacement" } }),
      observeGeneratedWorkspaceTemplate: async () => { throw new Error("A replacement Workspace reached Control projection"); },
    } }), undefined);
    assert.equal(await backend.worker.client.observeGeneratedWorkspaceTemplate({
      ...native, metadata: { ...native.metadata, creationTimestamp: { seconds: "1", nanos: 0 } },
    }), undefined);
    assert.equal(native.status.conditions?.some(condition => condition.type === "GeneratedWorkspaceTemplate") ?? false, false);
    console.log("WebTTY fixture: AX Control returned the ordinary Workspace template only for its exact owned Session and Task generation");
    const control = backend.worker.client;
    const companion = { name: `stop-proof-${randomUUID().replaceAll("-", "")}`, atespace: descriptor.atespace };
    const provisioned = await control.ensureTask({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: companion,
      spec: { image: native.spec.image, command: ["sleep", "infinity"], debug: true,
        pinnedActorTemplateName: descriptor.name, pinnedActorTemplateUid: descriptor.uid,
        ...(native.spec.workerOptIn ? { workerOptIn: native.spec.workerOptIn } : {}) } });
    const companionUid = provisioned.status?.pinnedActorUid;
    assert(companionUid && companionUid !== native.status.pinnedActorUid);
    await control.resumePinnedTask(provisioned, companionUid, { timeoutMs: 45_000 });
    const running = await control.waitForReady(companion, { timeoutMs: 45_000 });
    const coordinates = await control.observeRunningPinnedActorStopCoordinates(running, descriptor);
    assert(coordinates && coordinates.actorUid === companionUid && coordinates.actorTemplateUid === descriptor.uid);
    assert.equal(await control.observeRunningPinnedActorStopCoordinates(running, { ...descriptor, uid: randomUUID() }), undefined);
    assert.equal(await control.observeRunningPinnedActorStopCoordinates({ ...running, status: { ...running.status, pinnedActorUid: randomUUID() } }, descriptor), undefined);
    assert.equal(await control.observeRunningPinnedActorStopCoordinates({
      ...running, metadata: { ...running.metadata, creationTimestamp: { seconds: "1", nanos: 0 } },
    }, descriptor), undefined);
    const stopIdentity = { ...coordinates, operationId: randomUUID() };
    const stopped = await control.stopTaskBackend(companion, stopIdentity);
    assert.deepEqual(await control.readBackendStopReceipt(companion, stopIdentity), stopped);
    assert.equal(await control.observeRunningPinnedActorStopCoordinates(running, descriptor), undefined);
    assert.deepEqual(await observeOwnedAxSessionWorkspaceTemplate(templateProof), descriptor);
    console.log("WebTTY fixture: AX Control bound the pinned companion and its observed Worker to an exact strict stop");
    await assert.rejects(control.retireStoppedTask(companion, { ...stopIdentity, operationId: randomUUID() }));
    assert.deepEqual(await control.readBackendStopReceipt(companion, stopIdentity), stopped);
    assert.deepEqual(await control.retireStoppedTask(companion, stopIdentity), stopped);
    assert.equal(await control.getTask(companion), undefined);
    assert.deepEqual(await observeOwnedAxSessionWorkspaceTemplate(templateProof), descriptor);
    console.log("WebTTY fixture: strict retirement removed only the stopped companion and preserved the original Workspace template");
    assert(nativeDeadline && Math.abs(nativeDeadline - row.expiresAt.getTime()) < 10_000,
      "The scoped native Guest did not receive the displayed Session deadline");
    const requestChunks: Buffer[] = [];
    let requestBytes = 0;
    for await (const chunk of backend.worker.guest.readFile(originalProcess.execution.task, originalProcess.execution.requestPath)) {
      requestBytes += chunk.length;
      assert(requestBytes <= 32 * 1024 * 1024, "Synthetic Session request exceeds its limit");
      requestChunks.push(chunk);
    }
    const sealed = JSON.parse(Buffer.concat(requestChunks).toString("utf8")) as { env: Record<string, string> };
    const modelToken = sealed.env.OPENAI_API_KEY;
    const gitGrant = sealed.env.CI_AGENT_GIT_CREDENTIAL_GRANT;
    assert(modelToken?.startsWith("ci-agent-session-model-") && gitGrant?.startsWith("ci-agent-session-git-"));
    assert(sealed.env.CI_AGENT_GIT_CREDENTIAL_URL === `${runtimeConfig.publicBaseUrl}/proxy/git-credential`);
    assert(sealed.env.GITLAB_TOKEN === decrypt(originalToken.encryptedAccessToken, key),
      "The scoped Git exchange still uses the distinct existing launch environment for glab");
    const gitLookup = () => gitReplica.inject({ method: "GET", url: "/proxy/git-credential",
      headers: { authorization: `Bearer ${gitGrant}`, "x-ci-agent-git-repository": source.project.pathWithNamespace } });
    const fresh = await until("real OAuth refresh for the attached user", async () => {
      const current = await store.getGitLabUserCredential(1);
      if (current?.encryptedAccessToken === originalToken.encryptedAccessToken && Date.now() < originalDeadline - 55_000) return;
      assert.equal((await get("/api/auth/gitlab/me", owner)).status, 200);
      const updated = await store.getGitLabUserCredential(1);
      return updated && updated.encryptedAccessToken !== originalToken.encryptedAccessToken ? updated : undefined;
    }, 100_000);
    assert.equal(fresh.selectorHash, originalToken.selectorHash);
    assert.equal(fresh.gitlabUserId, originalToken.gitlabUserId);
    assert(Date.parse(fresh.accessTokenExpiresAt) > originalDeadline + 120_000);
    assert(Date.now() < originalDeadline);
    const firstRedeemed = await gitLookup();
    assert(firstRedeemed.statusCode === 200 && firstRedeemed.body === decrypt(fresh.encryptedAccessToken, key),
      "The separate Git replica did not serve the first refreshed credential");
    assert(await store.replaceGitLabUserTokens(1, fresh.selectorHash, {
      ...fresh, accessTokenExpiresAt: new Date(Date.now() + 1_000).toISOString(),
    }));
    assert.equal((await get("/api/auth/gitlab/me", owner)).status, 200);
    const latest = await store.getGitLabUserCredential(1);
    assert(latest && latest.selectorHash === originalToken.selectorHash &&
      latest.encryptedAccessToken !== fresh.encryptedAccessToken && latest.encryptedAccessToken !== originalToken.encryptedAccessToken);
    oldAccess.close();
    await until("pre-refresh terminal socket disconnected", oldAccess.closeCode);
    const refreshedAccess = attach(owner);
    const refreshedProcess = await resize(refreshedAccess, 100, 33, "single");
    assert.equal(refreshedProcess.processId, originalProcess.processId);
    assert.deepEqual(refreshedProcess.execution, originalProcess.execution);
    terminalInput = { processId: refreshedProcess.processId, task: refreshedProcess.execution.task };
    const attachedScreen = await until("same scoped Codex composer after refresh", () => {
      if (showsTrust(refreshedAccess)) return "trust";
      if (refreshedAccess.hasVisibleText(composer)) return "ready";
    }, 45_000);
    if (attachedScreen === "trust") await trustSyntheticWorkspace(refreshedAccess);
    await until("original OAuth deadline passed with the Session still open", async () => {
      if (refreshedAccess.closeCode() !== undefined) throw new Error("Scoped WebTTY closed before the original OAuth deadline elapsed");
      if (Date.now() <= originalDeadline) return;
      const live = await store.getSession(taskId);
      return live?.id === row.id && live.status === "OPEN" || undefined;
    }, 145_000);
    await writeTerminal(refreshedAccess, rotatedModelRequest, "Guest accepted the post-refresh model input");
    await until("Codex rendered the post-refresh model draft", () => refreshedAccess.hasVisibleText(rotatedModelRequest) || undefined);
    await sleep(pasteEnterWindowMs);
    await writeTerminal(refreshedAccess, "\r", "Guest submitted the post-refresh model request");
    await until("real scoped model call and authorized Git tool returned", () =>
      (model.counts().completed >= 1 && refreshedAccess.hasReply(rotatedModelReply)) || undefined, 60_000);
    const gitProof = await (await get(`${input.hostGitLab}/fixture/rotation-git`)).json() as { fetched: number; pushed: number; published: boolean };
    assert(gitProof.fetched > 0 && gitProof.pushed === 1 && gitProof.published,
      "The exact refreshed OAuth credential did not fetch and publish the fixed synthetic ref");
    const checkpointAfterRefresh = await db.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: row.id } });
    const fingerprintProof = axSessionGitFingerprints(checkpointAfterRefresh.checkpointJson);
    assert.equal(fingerprintProof.length, 2);
    assert.equal(readAxSessionCheckpoint(checkpointAfterRefresh.checkpointJson).processId, refreshedProcess.processId);
    const secretText = JSON.stringify([checkpointAfterRefresh.checkpointJson, await store.getLogs(taskId)]);
    assert(!secretText.includes(firstRedeemed.body) && !secretText.includes(decrypt(latest.encryptedAccessToken, key)),
      "Git credentials entered the saved startup or terminal evidence");

    exitedBeforeDelete = false;
    stopReceipts.length = 0;
    expectedExit = { task: refreshedProcess.execution.task, processId: refreshedProcess.processId };
    const revoked = await fetch(`${input.hostGitLab}/fixture/rotation-revoke`, { method: "POST", signal: AbortSignal.timeout(5_000) });
    assert.equal(revoked.status, 204);
    assert.equal((await get("/api/auth/gitlab/me", owner)).status, 200);
    assert.equal((await gitLookup()).statusCode, 403);
    const calls = model.counts().requests;
    const refusedModel = await app.inject({ method: "POST", url: "/proxy/copilot/responses",
      headers: { authorization: `Bearer ${modelToken}`, "content-type": "application/json" }, payload: "{}" });
    assert.equal(refusedModel.statusCode, 401);
    assert.equal(model.counts().requests, calls);
    await sessions.revalidateAuthorizations();
    await waitForReleasedClaim(row.id);
    await runtime.reconcile();
    await requireCleanup(row.id, "single");
    const exited = stopReceipts.filter(receipt => receipt.state === "exited");
    assert.deepEqual(exited.map(receipt => receipt.role), ["workspace"]);
    const revokedModelToken = await db.proxyTaskToken.findFirst({ where: { sessionId: row.id, credentialId: scoped.id } });
    assert(revokedModelToken?.revokedAt);
    console.log("WebTTY fixture: same native process sent model and Git requests after OAuth refresh, then revoked and cleaned up");
  } catch (error) {
    if (opened) {
      const sessionId = opened.id;
      try {
        const runtime = await db.axSessionRuntime.findUnique({ where: { sessionId } });
        const checkpoint = runtime ? readAxSessionCheckpoint(runtime.checkpointJson) : undefined;
        const observeExecution = async (saved: RunnerExecutionCheckpoint | undefined) => {
          if (!saved) return;
          const signal = AbortSignal.timeout(3_000);
          const { execution, processId } = saved;
          const [native, result, task] = await Promise.all([
            processId ? getProcess(execution.task, processId, signal).then(value => ({
              state: pickPhase(value.state, processStates), exact: value.processId === processId,
              exitCode: value.state === "PROCESS_STATE_EXITED" ? value.exitCode : undefined,
            }), () => ({ state: "unavailable" })) : undefined,
            readAxExecutionReceipt(backend.worker.guest, execution, signal).then(value => value ?
              { state: "present", exitCode: value.exitCode } : { state: "absent" }, () => ({ state: "unavailable" })),
            backend.worker.client.getTask(execution.task, signal).then(value => Boolean(value), () => "unavailable"),
          ]);
          return { phase: saved.phase, native, result, task };
        };
        const credential = checkpoint?.credentialGuest;
        const pairedCleanup = credential && await Promise.all([
          observeExecution(checkpoint), observeExecution(credential.appServer),
          credential.appServer ? db.axSessionHistoryArchive.count({ where: { taskId, sourceSessionId: sessionId,
            executionId: credential.appServer.execution.executionId } }).then(count => count > 0) : false,
        ]).then(([workspace, appServer, archived]) => ({ guestPhase: credential.phase, workspace, appServer, archived }));
        const evidence = await db.agentLog.findMany({
          where: { taskId, stream: "system", OR: [
            { message: { startsWith: "AX Session startup timings " } },
            { message: { startsWith: "AX Session terminal preparation failed " } },
            { message: { startsWith: "AX source sandbox " } },
          ] },
          orderBy: { sequence: "desc" }, take: 8,
        });
        const supervisor = await db.agentLog.findFirst({
          where: { taskId, stream: "stderr", timestamp: { gte: opened.createdAt },
            message: { startsWith: "AX Codex session supervisor failed phase=" } },
          orderBy: { sequence: "desc" },
        });
        const supervisorPhase = supervisor
          ? pickPhase(supervisor.message.split("=")[1]?.trim(), supervisorPhases)
          : undefined;
        const projected = evidence.flatMap(record => {
          if (record.message.length > 8192) return [];
          const prefix = `AX source sandbox of task ${taskId} `;
          if (record.message.startsWith(prefix)) {
            const message = record.message.slice(prefix.length);
            const category = message.startsWith("left running:") ? "lease-or-use-unconfirmed"
              : message.startsWith("not suspended again now:") ? "source-phase-not-suspendable"
              : message.startsWith("was not suspended again:") ? "suspend-unconfirmed" : undefined;
            return category ? [{ kind: "source-cleanup", category }] : [];
          }
          if (record.message.startsWith(`AX source sandbox read of task ${taskId}: its lease had already lapsed`)) {
            return [{ kind: "source-cleanup", category: "source-lease-release-rejected" }];
          }
          const begin = record.message.indexOf("{");
          if (begin < 0) return [];
          try {
            const data = JSON.parse(record.message.slice(begin));
            if (data?.sessionId !== sessionId) return [];
            if (record.message.startsWith("AX Session startup timings ") && Array.isArray(data.phases)) {
              return [{ kind: "startup", phases: data.phases.slice(0, 24).map((item: { phase: unknown; outcome: unknown; grpcCode?: number; durationMs?: number }) => ({
                phase: pickPhase(item.phase, startupPhases),
                outcome: item.outcome === "completed" || item.outcome === "failed" ? item.outcome : "unclassified",
                grpcCode: typeof item.grpcCode === "number" && Number.isInteger(item.grpcCode) && item.grpcCode >= 0 && item.grpcCode <= 16
                  ? item.grpcCode : undefined,
                durationMs: typeof item.durationMs === "number" && Number.isInteger(item.durationMs) &&
                  item.durationMs >= 0 && item.durationMs <= 120_000 ? item.durationMs : undefined,
              })) }];
            }
            const helperCode = typeof data.helperCode === "string" ? pickPhase(data.helperCode, terminalHelperCodes) : undefined;
            return [{ kind: "terminal", phase: pickPhase(data.stage, terminalPhases), helperCode,
              probeFailure: typeof data.probeFailure === "string" ? pickPhase(data.probeFailure, terminalProbeFailures) : undefined,
              chain: helperCode === "pty_native_chain_ambiguous" ? projectTerminalChain(data.chain) : undefined,
              grpcCode: Number.isInteger(data.grpcCode) && data.grpcCode >= 0 && data.grpcCode <= 16 ? data.grpcCode : undefined }];
          } catch { return []; }
        });
        const sourceAfter = await store.getTask(taskId);
        const confirmedSuspend = sourceSuspend.some(event => event.outcome === "returned" && event.phase === "Suspended" && event.exact);
        const wireAfterInput = await inspectModelWire().catch(() => undefined);
        const wireDelta = Object.fromEntries(wireCounters.flatMap(key => {
          const before = wireBeforeInput?.[key], after = wireAfterInput?.[key];
          return before !== undefined && after !== undefined && after >= before ? [[key, after - before]] : [];
        }));
        console.log("WebTTY fixture failure projection", JSON.stringify({
          pairedPlan: { descriptorRequested: templateRequests > 0, descriptorVerified: observedTemplates.size > 0,
            workspacePinned: Boolean(checkpoint?.borrowedWorkspace?.actorUid), gitOpened: ownedWorkspaceGit.has(sessionId) },
          socketCloseCodes: sockets.map(socket => socket.closeCode() ?? "not-closed"),
          screenHints: sockets.map(socket => socket.screenHints()),
          inputWrites,
          wireDelta,
          stopReceipts,
          cleanupState,
          expirySweep,
          pairedCleanup,
          phase: checkpoint?.phase ?? "none",
          sourceReadPending: checkpoint?.sourceReadPending === true,
          sourceCleanupPending: Boolean(checkpoint?.sourceCleanupHash),
          exactSourceSuspend: sourceSuspend,
          cleanupLedger: !checkpoint ? "absent" : checkpoint.sourceCleanupHash ?
            (confirmedSuspend ? "retained-after-confirmed-suspend" : "retained") : "cleared",
          sourceReadLeaseStillHeld: sourceAfter?.runOwner?.startsWith("ax-history-read-") === true,
          sourceReservations: await db.axCredentialReservation.count({ where: { taskId } }),
          processBound: Boolean(checkpoint?.processId),
          nativePidBound: Boolean(checkpoint?.terminalPty?.binding.native.pid),
          geometryConfirmed: checkpoint?.terminalPty?.resize?.phase === "confirmed",
          supervisorPhase,
          wrapperExit,
          projected,
        }));
      } catch {
        console.log("WebTTY fixture failure projection unavailable");
      }
    }
    throw error;
  } finally {
    backend.worker.client.ensureTask = ensureTask;
    backend.worker.client.observeGeneratedWorkspaceTemplate = readTemplate;
    backend.worker.client.verifyRunningPinnedActor = verifyRunningActor;
    backend.worker.guest.followProcess = followProcess;
    backend.worker.client.deleteTask = deleteTask;
    backend.worker.client.stopTaskBackend = stopBackend;
    backend.worker.client.retireStoppedTask = retireStopped;
    backend.worker.guest.getProcess = getProcess;
    backend.worker.guest.stopProcess = stopProcess;
    backend.worker.guest.writeProcessInput = writeProcessInput;
    backend.worker.guest.writeFile = writeFile;
    backend.worker.guest.startProcess = startProcess;
    backend.worker.client.suspendTask = suspendTask;
    for (const socket of sockets) socket.terminate();
    try {
      if (opened && (await store.getSession(taskId))?.status === "OPEN") await sessions.close(taskId);
    } finally {
      globalAgent.createConnection = openConnection;
      globalThis.fetch = fetchNetwork;
      await Promise.all([app.close(), gitReplica.close()]);
    }
  }
}
