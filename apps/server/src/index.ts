import { CodexGatewayHistory } from "./runtime/docker/codex-gateway-history.ts";
import { createDockerMrWorkspaceFence } from "./runtime/docker/mr-workspace-fence.ts";
import { GitLabClient } from "@ci-agent/gitlab";
import { createServerApp } from "./app.ts";
import { createDockerLiveQuestionWorker } from "./runtime/docker/live-question-worker.ts";
import { startDockerLiveQuestionOwnerRecovery } from "./runtime/docker/live-question-recovery.ts";
import { createCredentialResolverCache, resolveCredential } from "./credential-resolver.ts";
import { createTaskLaunchGate } from "./task-launch-request.ts";
import { createLaunchRunnerSupport, launchRouteConfig } from "./launch-runner-support.ts";
import { createRunnerMergeRequestAutoFixDecider } from "./auto-fix-decider.ts";
import { axGuestAuthWarning } from "./runtime/ax/client-options.ts";
import { DEFAULT_RETENTION_CONFIG, deprecatedReviewViewEnv, effectiveReviewViewTtlDays, gitlabUserAuthConfigured, loadConfig } from "./config.ts";
import { reapClosedAxBrowserSessions } from "./runtime/ax/browser-session-binding.ts";
import { assertCredentialScopeConfig } from "./credential-injection.ts";
import {
  createCopilotRouteProbe,
  createCredentialAttributionResolver,
  createCredentialScopeGateRunner,
} from "./credential-gate.ts";
import { CopilotAuthManager } from "./provider-auth.ts";
import { startCredentialOwnerSweep } from "./credential-owner-sweep.ts";
import { createCredentialContainerInvalidator } from "./credential-container-invalidation.ts";
import { cancelActiveMergeRequestTasks } from "./http/task-enqueue.ts";
import { createProxyTaskTokenService } from "./proxy-task-token.ts";
import { createCodexApiKeyCredentialDelivery, createCodexNativeOAuthCredentialDelivery, createCopilotCredentialDelivery, createCredentialDeliveryRegistry, createCustomCredentialDelivery } from "./credential-delivery.ts";
import { DefaultAgentSelection, bindDefaultAgent } from "./default-agent.ts";
import { GitLabReporter } from "./reporter.ts";
import { resolveSystemDefaultAgent } from "./run-preference.ts";
import { GitLabContextProvider } from "./gitlab-context.ts";
import { LocalPlannotatorProxy } from "./local-plannotator.ts";
import { startProcessTaskReclaim } from "./reconciliation.ts";
import { buildReconcileSteps, loadAxBackend, workerCredentialHooks } from "./startup-steps.ts";
import { startStoredStateRetentionSweep } from "./retention.ts";
import { createRateLimiter } from "./gitlab-rate-limit.ts";
import { createModuleOutputFilter, interruptModuleBackfills, moduleLifecycleHooks, modulePrivateReviewQuestions, moduleNativeHoverProtocol, moduleRetentionRules, moduleReviewContext, moduleReviewLifecycleHooks, moduleReviewViewHoverDiffStore, moduleTaskHandlers, profileWorkerDeps, startModuleSchedulers, startModuleStartupCleanup } from "./modules/index.ts";
import { createTaskHandlerRegistry } from "./task-handlers.ts";
import { sweepProxyTokenDirs } from "./proxy-token-file.ts";
import { parseEncryptionKey } from "./token-cipher.ts";
import { createActorTokenFeed, taskGitCredentialEnv } from "./git-credential-grant.ts";
import { SessionManager } from "./session.ts";
import { drainAxStatusNoteWork, enableAxStatusNoteDrain, stopAxStatusNoteRetries } from "./status-note.ts";
import { createTaskPersistence } from "./store-factory.ts";
import { createModelUpstream } from "./outbound-http.ts";
import { createAgentRunner } from "./runner-backend.ts";
import { prepareDockerRetainedExecAssembly } from "./runtime/docker/retained-exec-assembly.ts";
import { startServer } from "./startup.ts";
import { createLanedTaskQueue, createTaskQueue } from "./task-queue.ts";
import { createWorkerForQueue } from "./worker.ts";
import { createDockerCredentialProbeOwner, createDockerDisposableCredentialOwner, createDockerSessionCredentialOwner, reconcileDockerCredentialReservations } from "./runtime/docker/credential-reservation.ts";
import { WorkspaceProvider } from "./workspace.ts";
import { GitLabUserAuth, hasWriteScope } from "./http/gitlab-user-auth.ts";
import { authorizeAxSessionModel } from "./http/route-access.ts";
import { createModulePorts } from "./module-ports.ts";
import { SkillRegistry } from "./skills/registry.ts";
import { SkillResolver } from "./skills/resolver.ts";
import { SkillStore, skillSourceGitHosts } from "./skills/store.ts";
import { skillSourceScope } from "./skills/types.ts";

const config = loadConfig();
// AX Guest channel without a client certificate: allowed only as an explicit,
// loudly reported reliance on network isolation (docs/operations/ax-guest-channel.md).
const axGuestWarning = axGuestAuthWarning(config.ax);
if (axGuestWarning) console.warn(`\n${"!".repeat(80)}\n${axGuestWarning}\n${"!".repeat(80)}`);
// 未配置 CREDENTIALS_ROOT_HOST 是纯配置错误：不在启动期拒绝，就要等
// 每一个 native 任务逐个 FAILED 才暴露。
assertCredentialScopeConfig(config);
// Bind before anything captures config.defaultAgent: the selection persists
// console changes and must be readable by every later task-creation path.
const defaultAgentSelection = new DefaultAgentSelection({
  envValue: process.env.DEFAULT_AGENT,
  providerAuthDir: config.providerAuthDir,
});
await defaultAgentSelection.load();
bindDefaultAgent(config, defaultAgentSelection);
const { store, prisma } = await createTaskPersistence(config);
const hoverDiffPostgres = moduleReviewViewHoverDiffStore(prisma);
const codexGatewayHistory = config.credentialsRoot && config.credentialsRootHost
  ? new CodexGatewayHistory(prisma, config.credentialsRoot, config.credentialsRootHost) : undefined;
// 2.9 R3: whenever AX is configured (main backend, or the rollout projects under docker): AX tasks' status notes drain at shutdown.
if (config.ax) enableAxStatusNoteDrain(store);
// The system run-preference row is the newer home for the console's default
// agent. Adopted only when it differs from the deployment baseline, so a
// migrated snapshot of DEFAULT_AGENT cannot pin that environment channel shut.
const systemDefaultAgent = await resolveSystemDefaultAgent(
  { store },
  defaultAgentSelection.current,
  defaultAgentSelection.snapshot().deploymentDefault,
);
if (systemDefaultAgent.adopt) {
  defaultAgentSelection.adoptSystemRow(systemDefaultAgent.agent);
}
// One instance for the worker (issues), the sessions (issue/revoke) and the HTTP
// app (resolves, revokes). Built before the AX backend: its OAuth Sessions revoke
// through the credential delivery (consolidation-plan-2026-11 1.6 C3).
const userAuth = new GitLabUserAuth(config, store);
const proxyTaskTokens = createProxyTaskTokenService(store, { authorizeAxSession: authorizeAxSessionModel(store, userAuth) });
// The Copilot credential delivery over that one token service: the AX backend and the sessions (1.6 C3),
// the HTTP app (C4) and the worker (C2, C2b) all issue, revoke and check tokens through it.
const credentialDelivery = createCopilotCredentialDelivery({ tokens: proxyTaskTokens, config });
// phase2 2.8 N7a: issuance picks its delivery by the credential's method (Copilot, custom gateway). Both share the one token
// service above, so revocation and the proxies' checks keep going through `credentialDelivery`. Sessions issue through it now;
// the worker's business tasks too (N7b).
const credentialDeliveries = createCredentialDeliveryRegistry([
  credentialDelivery,
  createCustomCredentialDelivery({ tokens: proxyTaskTokens, config }),
  createCodexApiKeyCredentialDelivery({ tokens: proxyTaskTokens, config }),
  createCodexNativeOAuthCredentialDelivery({ tokens: proxyTaskTokens, config }),
]);
// The AX module graph is imported only inside loadAxBackend (startup-steps.ts):
// a Docker deployment without RUNNER_AX_PROJECTS never loads it, opens its
// clients or queries its tables. createAgentRunner still refuses "ax" on its own.
// 2.9 R1: with RUNNER_AX_PROJECTS under docker it is loaded too: startup checks the AX
// variables and migrations and builds the (lazily connecting) clients, without checking
// connectivity to AX. `axBackend` below means
// "the main backend is AX" (runner, the worker's `ax`, logins, local
// retention); the process-wide AX duties read `loadedAxBackend` (2.9 R3): the 30s
// AX sweep, the startup reconciliation, sandbox retirement and the drain at shutdown.
// The worker takes a rollout backend as `axRollout` (2.9 R4a, below) and runs on it only
// the tasks routed to AX at their claim (2.9 R2b); the SessionManager takes its Session
// adapter and runs on it only the Sessions of tasks routed to AX (2.9 R5).
const loadedAxBackend = await loadAxBackend(config, store, { credentialDelivery, userAuth });
const { ax: axDeployment, axWorkerOperatorConfigFile } = config;
const axWorkerOperator = axWorkerOperatorConfigFile && loadedAxBackend && axDeployment
  ? await import("./runtime/ax/worker-pool-operator.ts").then(({ loadAxWorkerPoolOperator }) => loadAxWorkerPoolOperator(
    axWorkerOperatorConfigFile, { atespace: axDeployment.atespace, db: loadedAxBackend.worker.db, client: loadedAxBackend.worker.client },
    axDeployment.substrateTokenFile, console.warn,
  )).catch(() => { console.warn("AX WorkerPool operator configuration could not be loaded"); return undefined; })
  : undefined;
const axBackend = config.runnerBackend === "ax" ? loadedAxBackend : undefined;
const retainedDockerReceipts = config.runnerBackend === "docker"
  ? await prepareDockerRetainedExecAssembly({ workspaceRoot: config.workspaceRoot, db: prisma })
  : undefined;
const runner = axBackend?.runner ?? retainedDockerReceipts?.runner ?? createAgentRunner(config.runnerBackend);
if (config.runnerBackend === "docker" && !retainedDockerReceipts) {
  console.warn("Docker review receipt recovery is unavailable: check the local Docker Engine and private workspace root");
}
const plannotatorProxy = new LocalPlannotatorProxy();
const gitlabClient = new GitLabClient({ baseUrl: config.gitlabUrl, token: config.gitlabToken });
const reporter = new GitLabReporter(gitlabClient, config.publicBaseUrl);
// The gate is built unconditionally; `legacy` is handled inside `preflight`
// (first line, no store or GitLab access) rather than by omitting the gate, so
// there is exactly one place that reads the mode. `createServerApp` refuses to
// start if a non-legacy deployment ever reaches it without one.
const credentialResolverCache = createCredentialResolverCache();
// Phase 2 2.0 E2a / E2b-2: refuse, before a task exists, what its routed runner environment does not support. One instance
// for the launch gate and the module task port, so one switch. The registry is built further down and read at request
// time. With a Docker primary only the RUNNER_AX_PROJECTS projects route to AX (2.9 R4b, see launchRouteConfig); no list,
// no change.
const launchRunnerSupport = createLaunchRunnerSupport({
  store,
  routeConfig: () => launchRouteConfig(config),
  handlers: () => taskHandlerRegistry,
  consoleSessions: () => gitlabUserAuthConfigured(config),
  log: (message) => deferredLogger.info(message),
});
const launchGate = createTaskLaunchGate({
  config,
  store,
  gitlab: gitlabClient,
  cache: credentialResolverCache,
  statusReporter: reporter,
  runnerSupport: launchRunnerSupport,
});
const gitlabContextProvider = new GitLabContextProvider(gitlabClient, {
  botUsername: config.botUsername,
  integrationParamPrefixes: config.integrationParamPrefixes ?? [],
});
const gitlabHost = new URL(config.gitlabUrl).hostname.toLowerCase();
const skillStore = config.skillStoreRoot
  ? new SkillStore({
      root: config.skillStoreRoot,
      gitlabHost,
      allowedGitHosts: skillSourceGitHosts(gitlabHost, config.skillSourceAllowedHosts),
      ...(config.skillNpmRegistry ? { npmRegistry: config.skillNpmRegistry } : {}),
    })
  : undefined;
const skillResolver = skillStore ? new SkillResolver({ store, skillStore }) : undefined;
const skillRegistry = skillStore
  ? new SkillRegistry({
      store,
      skillStore,
      allowDirSources: config.skillDirSourcesEnabled ?? false,
      // Credential isolation (D10): global and group packages belong to no
      // single person and may clone with the bot token; a personal package
      // only with its owner's own OAuth token, so a user can never read a
      // repository through someone else's access.
      gitAuthFor: async (source) => {
        if (skillSourceScope(source) !== "personal") {
          return config.gitlabToken ? { token: config.gitlabToken } : undefined;
        }
        if (source.ownerUserId === undefined || !userAuth.enabled) return undefined;
        const owner = await userAuth.authenticateUserId(source.ownerUserId);
        return owner ? { token: owner.accessToken } : undefined;
      },
    })
  : undefined;
const gitCredentialGrantKey = parseEncryptionKey(config.gitlabUserTokenEncryptionKey);
const actorTokenFeed = createActorTokenFeed();
const workerUserAuth = userAuth.enabled
  ? {
      authenticateUserId: (gitlabUserId: number) => userAuth.authenticateUserId(gitlabUserId),
      hasWriteScope,
      gitCredentialEnv: gitCredentialGrantKey ? taskGitCredentialEnv(config, gitCredentialGrantKey) : undefined,
      storedAccessToken: (gitlabUserId: number) => userAuth.storedAccessToken(gitlabUserId),
      subscribeActorTokens: (gitlabUserId: number, onToken: (token: string) => void) => actorTokenFeed.subscribe(gitlabUserId, onToken),
    }
  : undefined;
const workspaceProvider = new WorkspaceProvider({
  gitlabUrl: config.gitlabUrl,
  gitlabToken: config.gitlabToken,
  gitlabUsername: config.botUsername,
  gitUserName: config.agentGitUserName,
  gitUserEmail: config.agentGitUserEmail,
  gitCoAuthorPolicy: config.agentGitCoAuthorPolicy,
  workspaceRoot: config.workspaceRoot,
  defaultBranch: config.defaultBranch,
});
const { substrateActorCleanupConfigFile } = config;
const substrateRuntime = substrateActorCleanupConfigFile
  ? await import("./runtime/substrate/review-runtime.ts").then(({ loadSubstrateRuntime }) => loadSubstrateRuntime({
    configFile: substrateActorCleanupConfigFile, db: prisma, store, gitlab: gitlabClient, gitlabBaseUrl: config.gitlabUrl,
    issuer: config.substrateActorJwtIssuer,
    hoverProtocol: moduleNativeHoverProtocol,
    onCleanupError: runId => deferredLogger.warn({ runId }, "Substrate Actor cleanup remains pending"),
  })) : undefined;
// Task handlers by trigger (consolidation-plan-2026-11「1.3 的 MR 拆分」H1): the capability modules' handlers through the
// composition root; every other trigger stays with the worker's own paths. Throws at startup on a conflict.
// Phase-1 exit X2: one set of platform dependencies; the composition root (modules/index.ts moduleTaskHandlers) builds each
// handler's own from it. The getters are read when a task runs: reviewContext, the harvest's GitLab reads and the output
// filter are built below, and the queue right after.
const taskHandlerRegistry = createTaskHandlerRegistry(
  moduleTaskHandlers({
    store,
    hoverDiffPostgres,
    config,
    axProjectReferences: Boolean(loadedAxBackend?.worker.prepareProjectInputs),
    ...(substrateRuntime?.dependencyGoScan ? { projectGoScan: substrateRuntime.dependencyGoScan } : {}),
    ...(substrateRuntime?.nativeViewDiff ? { nativeViewDiff: substrateRuntime.nativeViewDiff } : {}),
    ...(substrateRuntime?.nativeViewHover ? { nativeViewHover: substrateRuntime.nativeViewHover } : {}),
    // project-profile-design §2.5.3: symbol scans check out the consumer's default branch (P2 待定 4: not a port).
    prepareDefaultBranchCheckout: (project, dir) =>
      workspaceProvider.prepareDefaultBranchSnapshot({ id: project.id, pathWithNamespace: project.pathWithNamespace, defaultBranch: project.defaultBranch }, dir),
    log: (message) => app.log.warn(message),
    gitlabClient: () => gitlabClient,
    enqueueTask: () => (taskId) => queue.enqueue(taskId),
    tasks: () => modulePorts.tasks,
    interfaceChangeImpact: () => reviewContext.interfaceChangeImpact,
    harvestGitLab: () => profileWorker.harvestGitLab,
    profileOutputFilter: () => profileOutputFilter,
  }),
);
// §18.8.5: hover-type tasks get a lane of their own, so they never hold up reviews. Which triggers ride it is
// the registry's laneOf: today the hover tasks and the dependency scans (project-profile-design §2.5.2).
const queue = createLanedTaskQueue(
  createTaskQueue(config.redisUrl, { concurrency: config.taskQueueConcurrency }),
  createTaskQueue(config.redisUrl, { concurrency: config.reviewViewHover?.concurrency ?? 2, name: "ci-agent-hover-tasks" }),
  async (taskId) => {
    const trigger = (await store.getTask(taskId))?.trigger;
    return trigger !== undefined && taskHandlerRegistry.laneOf(trigger) === "background";
  },
);
/**
 * Copilot 链路的唯一 manager：`createServerApp` 的代理路由与下面的闸门探测共用它。
 * per-credential 的 bearer 缓存与失效都挂在实例上，两份实例会让探测换来的 bearer
 * 暖不了代理的缓存，disconnect 也只清得掉一侧。
 *
 * 解析 key 会在值畸形时抛错，但 GitLabUserAuth 的构造更早已经解析过同一个设置，
 * 所以这里不新增失败模式。
 */
const copilotEncryptionKey = parseEncryptionKey(config.gitlabUserTokenEncryptionKey);
// 2.8 N1: the model-upstream fetch (outbound-http.ts). Without SERVER_EGRESS_PROXY it is the global fetch itself; with it, a
// missing or malformed auth file fails startup here. The same instance goes to this manager and to the Copilot proxy route.
const modelUpstream = await createModelUpstream(config);
const copilotAuth = new CopilotAuthManager({
  dir: config.providerAuthDir,
  store,
  fetcher: modelUpstream.fetch,
  ...(copilotEncryptionKey ? { encryptionKey: copilotEncryptionKey } : {}),
});
/**
 * project-profile-design §2.2.8 / §2.2.10：输出侧过滤。worker（reporter 发布前过滤、
 * 收集任务维护样本）与控制台路由共用这一个实例。embedding 调用经模型凭证端口（1.6 C5b），
 * 上面的 Copilot manager 与加密密钥交给下面的 createModulePorts，不再交给模块。
 * pgvector 就绪检查在启动时跑一次，失败只记日志、不阻塞启动。
 */
const profileOutputFilter = createModuleOutputFilter({
  store,
  gitlabUrl: config.gitlabUrl,
  publicBaseUrl: config.publicBaseUrl,
  // The module ports built further down (createModulePorts); read only when a credential is chosen, after startup.
  ports: () => modulePorts,
});
void profileOutputFilter.ensureReady().then((state) => {
  const message = `ProfileEmbedding readiness: ${state.status}${state.detail ? ` (${state.detail})` : ""}`;
  if (state.status === "ready" || state.status === "unavailable") console.info(message);
  else console.warn(message);
}, () => undefined);
// Shares the launch gate's cache: P2-6 / P2-12 must reuse this instance too, or
// an invalidation hook would only clear one of several copies.
const credentialGateDeps = {
  store,
  gitlab: gitlabClient,
  cache: credentialResolverCache,
  config,
  copilotRoute: createCopilotRouteProbe(copilotAuth),
};
const sessions = new SessionManager(
  store,
  config,
  runner,
  workspaceProvider,
  createCredentialAttributionResolver(credentialGateDeps),
  createCredentialScopeGateRunner(credentialGateDeps),
  credentialDelivery,
  // Whenever AX is loaded: on an AX main backend every durable OAuth Session runs in an AX sandbox; under the
  // RUNNER_AX_PROJECTS rollout only the console Sessions of tasks routed to AX do (2.9 R5, SessionManager.axSession).
  // A Docker deployment without the list loads no AX and hands none: its Sessions are unchanged.
  loadedAxBackend?.sessions,
  credentialDeliveries,
  codexGatewayHistory,
  config.runnerBackend === "docker" ? createDockerSessionCredentialOwner(prisma) : undefined,
);
// `app` (and with it `app.log`) is only built further down, but the decider has
// to exist before createServerApp receives it. The holder keeps one logger
// identity rather than making the dependency optional at the call site.
// Anything logged before createServerApp returns has no pino instance to go to
// and falls back to console.warn on stdout — visible, but not in the structured
// log format. That window should carry no logs at all today; the fallback is
// what makes it noticeable if it ever does.
let appLogger: { info(msg: string): void; warn(obj: unknown, msg: string): void } | undefined;
const deferredLogger = {
  info: (msg: string) => {
    if (appLogger) appLogger.info(msg);
    else console.warn(msg);
  },
  warn: (obj: unknown, msg: string) => {
    if (appLogger) appLogger.warn(obj, msg);
    else console.warn(obj, msg);
  },
};
const autoFixDecider = createRunnerMergeRequestAutoFixDecider({
  config,
  runner,
  store,
  // 无触发者：actorless 由这里固定，调用点无从关闭，system 层之外一律不可见。
  resolveCredential: ({ agent, projectId, projectPath }) => resolveCredential({
    agent,
    projectId,
    projectPath,
    actorless: true,
    ...(config.agentAuthManagerUsers ? { agentAuthManagerUsers: config.agentAuthManagerUsers } : {}),
    store,
    gitlab: gitlabClient,
    cache: credentialResolverCache,
    logger: deferredLogger,
  }),
  logger: deferredLogger,
});
// One set of platform ports for capability modules (module-ports.ts, consolidation-plan-2026-11 「1.2 的 MR 拆分」 M8-pre):
// the HTTP modules get it through createServerApp, the worker's review hooks and task handlers the same one (M8a and 1.3 H1, below). Built here and not in
// app.ts so both share it; the values are the ones app.ts built before (same queue, user auth and bot client).
// Its log goes through deferredLogger: app.log once createServerApp returns, console.warn before (see above).
const modulePorts = createModulePorts({
  store,
  config,
  ...(loadedAxBackend ? { scopedAxToolRun: loadedAxBackend.runScopedTool } : {}),
  substrateChangeNoticeProject: substrateRuntime?.changeNoticeProject,
  userAuth,
  enqueue: (taskId) => queue.enqueue(taskId),
  runnerSupport: launchRunnerSupport,
  gitlabBot: gitlabClient,
  // project-profile-design §2.5.2: one rate-limited bot client per rate, shared by every dependency scan and the
  // review's API change detection (P2-4; was the dependencyScanGitLab built here).
  gitlabBotRateLimited: (requestsPerSecond) =>
    new GitLabClient({ baseUrl: config.gitlabUrl, token: config.gitlabToken, beforeRequest: createRateLimiter(requestsPerSecond) }),
  // The material of the output filter's embedding calls, held by the model credential port only (1.6 C5b; was handed
  // to createModuleOutputFilter above): the same Copilot manager and the same key.
  copilot: copilotAuth,
  ...(copilotEncryptionKey ? { encryptionKey: copilotEncryptionKey } : {}),
  log: (message) => deferredLogger.info(message),
});
// Incremental re-reviews read the code impact through the review context port (consolidation-plan-2026-11 §2.3);
// the review view's API-change risk entries read the profile's change sets through it too (1.2 M5b). The modules
// give both providers through the composition root (P2-3). Since 1.2 P3-3 the same port carries the profile's prompt
// context (rules, upstream impact block, upstream notices): it reads MR diffs with the worker's client below and runs
// the API change detection over the ports, as the worker used to.
const reviewContext = moduleReviewContext({
  store,
  config,
  gitlab: () => gitlabClient,
  log: (message) => app.log.warn(message),
}, modulePorts);
// The profile's harvest client (P2-4; the harvest handler reads it, 1.3 H5b): assembled over the ports.
const profileWorker = profileWorkerDeps(modulePorts);
// The capability modules' review result input hooks (ports/review-lifecycle.ts, 1.2 M8a): the review view's
// hover pre-warm at review start and its row / view task around the writeback, then the profile's output filter and
// upstream impact line before the writeback (1.2 P3-1) and its count of the cited rules after it (1.2 P3-2).
// tests/startup.test.ts guards this hand-over.
const reviewLifecycle = {
  hooks: moduleReviewLifecycleHooks({ store, config, mergeRequestClient: () => gitlabClient, profileOutputFilter: () => profileOutputFilter }),
  ports: modulePorts,
};
const privateReviewQuestions = await modulePrivateReviewQuestions({
  db: prisma,
  axAvailable: Boolean(loadedAxBackend),
  docker: { store, config, credentialGitLab: gitlabClient, modelUpstream },
  userAuth,
  gitlab: modulePorts.gitlab,
});
const dockerLiveQuestion = config.runnerBackend === "docker" && !config.serverEgressProxy && reporter && userAuth.enabled
  ? createDockerLiveQuestionWorker({ db: prisma, store, config, sessions, userAuth,
    resolveCredentialAttribution: createCredentialAttributionResolver(credentialGateDeps) }) : undefined;
if (substrateRuntime?.interactive) {
  if (!userAuth.enabled) throw new Error("Substrate Session requires GitLab OAuth");
  sessions.installSubstrateSessions(substrateRuntime.interactive.sessions);
}
const worker = createWorkerForQueue({
  substrateReview: substrateRuntime?.dispatcher,
  dockerLiveQuestion,
  ownDockerMrWorkspace: createDockerMrWorkspaceFence(prisma),
  liveQuestionChannel: sessions.liveQuestionChannel.bind(sessions),
  ownDockerDisposableCredential: createDockerDisposableCredentialOwner(prisma),
  ...(privateReviewQuestions.worker ? { privateQuestions: privateReviewQuestions.worker } : {}),
  retainedDockerReceipts,
  store,
  config,
  runner,
  ax: axBackend?.worker,
  // 2.9 R4a: under the rollout (docker main backend) the loaded AX backend runs the tasks routed to AX.
  ...(axBackend || !loadedAxBackend ? {} : { axRollout: loadedAxBackend.worker }),
  reporter,
  workspaceProvider,
  skillResolver,
  contextProvider: gitlabContextProvider,
  gitlabClient,
  queue,
  plannotatorProxy,
  userAuth: workerUserAuth,
  ...workerCredentialHooks(credentialGateDeps),
  // The same credential delivery the AX backend, the sessions and the app got: a business task's issuance and revocations (1.6 C2).
  credentialDelivery,
  // phase2 2.8 N7b: issuance picks its delivery by the credential's method (Copilot, custom gateway), as the sessions' does.
  credentialDeliveries,
  codexGatewayHistory,
  reviewContext,
  reviewLifecycle,
  // consolidation-plan-2026-11「1.2 的 MR 拆分」M8c-1: a review or fix starting, or a bot push, tells the modules the head moved.
  // Only the review view hears of a moved head; the profile's merge hook is the webhook's (it needs config and the queue all the same).
  moduleLifecycleHooks: moduleLifecycleHooks({ store, config, tasks: () => modulePorts.tasks }),
  taskHandlers: { registry: taskHandlerRegistry, ports: modulePorts },
});
if (userAuth.enabled) {
  // When a user completes OAuth, re-enqueue any write tasks suspended waiting on
  // their authorization. The worker re-validates auth/freshness on re-run.
  userAuth.setOnCredentialUpserted(async (gitlabUserId) => {
    const awaiting = await store.listTasksAwaitingActorOAuth(gitlabUserId);
    for (const task of awaiting) {
      await store.updateTask(task.id, {
        awaitingActorOauthSince: undefined,
        awaitingActorOauthUserId: undefined,
      });
      await queue.enqueue(task.id, { delayMs: 1_000 });
    }
  });
}
const axPlaywrightPreview = loadedAxBackend
  ? (await import("./runtime/ax/browser-publisher.ts")).createBoundAxBrowserPreviewFrames(
    store, loadedAxBackend.worker.client, loadedAxBackend.worker.guest)
  : undefined;
const app = await createServerApp({
  dockerLiveQuestionWorker: Boolean(dockerLiveQuestion),
  axPlaywrightPreview,
  ...(privateReviewQuestions.privateTasks ? { privateReviewQuestions: {
    questions: privateReviewQuestions.questions,
    privateTasks: privateReviewQuestions.privateTasks,
    axAvailable: privateReviewQuestions.axAvailable,
    docker: privateReviewQuestions.docker,
    axApiKey: privateReviewQuestions.axApiKey,
    handlers: taskHandlerRegistry,
    expiresAt: () => new Date(Date.now() + effectiveReviewViewTtlDays(config.retention ?? DEFAULT_RETENTION_CONFIG) * 86_400_000),
  } } : {}),
  hoverDiffPostgres,
  config,
  codexGatewayHistory,
  actorTokenFeed,
  store,
  queue,
  // AX controlled tasks only: CLI takeover of a controlled Codex turn. Without
  // a controlled AX backend the routes answer 503, exactly as before.
  ...(loadedAxBackend?.worker.controlled ? { cliControl: {
    store: loadedAxBackend.worker.controlled.store,
    available: (await import("./runtime/ax/task/task-control-availability.ts")).createAxTaskControlAvailability(
      loadedAxBackend.worker.guest, axBackend ? undefined : config.axProjects ?? [],
    ),
  } } : {}),
  runner,
  axCredentialDb: axBackend?.worker.db,
  nativeWorkers: substrateRuntime?.workers,
  axWorkerPoolOperator: axWorkerOperator?.operator,
  ...(config.runnerBackend === "docker" ? { dockerCredentialProbeOwner: createDockerCredentialProbeOwner(prisma) } : {}),
  // 2.9 R4a: console credential writes take the AX credential lock whenever AX is loaded (the rollout too).
  axCredentialLockDb: loadedAxBackend?.worker.db,
  axConfirmLoginStopped: axBackend?.confirmLoginStopped,
  axNativeCredentialAgents: axBackend?.nativeCredentialAgents,
  axConfirmProbeStopped: axBackend?.confirmProbeStopped,
  ...(skillRegistry ? { skillRegistry } : {}),
  ...(skillStore ? { skillStore } : {}),
  ...(skillResolver ? { skillResolver } : {}),
  gitlabClient,
  statusReporter: reporter,
  sessions,
  plannotatorProxy,
  autoFixDecider,
  userAuth,
  defaultAgentSelection,
  launchGate,
  credentialCache: credentialResolverCache,
  proxyTaskTokens,
  // The same credential delivery the AX backend and the sessions got (C3): the proxy and the app's revocations (C4).
  credentialDelivery,
  copilotAuth,
  modelUpstream,
  nativeCodexRefreshDb: prisma,
  ...(substrateRuntime?.dispatcher && !Object.keys(config.integrationParams ?? {}).length
    ? { nativeReviewScope: substrateRuntime.dispatcher.supportsScope.bind(substrateRuntime.dispatcher) } : {}),
  ...(config.substrateActorJwtIssuer && substrateRuntime?.modelGatewayProject
    ? { substrateCodexModel: { issuer: config.substrateActorJwtIssuer, project: substrateRuntime.modelGatewayProject } } : {}),
  substrateSessionIssuer: substrateRuntime?.interactive?.issuer,
  profileOutputFilter,
  restoredFindingReporter: reporter,
  modulePorts,
  // The bot client modulePorts was built with; app.ts only builds its own ports (and reads this) when none is passed (P2-0).
  gitlabBot: gitlabClient,
});
substrateRuntime?.interactive?.register(app);
if (config.substrateActorJwtIssuer) {
  const { registerConfiguredSubstrateReviewIntake, substrateActorVerifier } = await import("./runtime/substrate/review-intake.ts");
  registerConfiguredSubstrateReviewIntake(app, prisma, config.substrateActorJwtIssuer);
  if (substrateRuntime?.scanReceipts) {
    const { registerSubstrateDependencyScanIntake } = await import("./runtime/substrate/dependency-scan-intake.ts");
    registerSubstrateDependencyScanIntake(app, substrateRuntime.scanReceipts, config.substrateActorJwtIssuer);
  }
  if (substrateRuntime?.viewDiffReceipts) {
    const { registerSubstrateViewDiffIntake } = await import("./runtime/substrate/view-diff-intake.ts");
    registerSubstrateViewDiffIntake(app, substrateRuntime.viewDiffReceipts, config.substrateActorJwtIssuer);
  }
  if (substrateRuntime?.reviewIndexReceipts) {
    const { registerSubstrateReviewIndexIntake } = await import("./runtime/substrate/review-index-intake.ts");
    registerSubstrateReviewIndexIntake(app, substrateRuntime.reviewIndexReceipts, config.substrateActorJwtIssuer);
  }
  if (substrateRuntime?.claudeGatewayProject) {
    const { registerSubstrateClaudeGateway } = await import("./http/gateway-proxy.ts");
    const { SubstrateReviewReceipts } = await import("./runtime/substrate/review-receipt.ts");
    const { authorizeSubstrateClaudeReview } = await import("./runtime/substrate/review-claude-binding.ts");
    await registerSubstrateClaudeGateway(app, {
      modelUpstream,
      authorize: authorizeSubstrateClaudeReview({ config, store, project: substrateRuntime.claudeGatewayProject,
        receipts: new SubstrateReviewReceipts(prisma), verify: substrateActorVerifier(config.substrateActorJwtIssuer) }),
    });
  }
  if (substrateRuntime?.viewHoverReceipts) {
    const { registerSubstrateViewHoverIntake } = await import("./runtime/substrate/view-hover-intake.ts");
    registerSubstrateViewHoverIntake(app, substrateRuntime.viewHoverReceipts, config.substrateActorJwtIssuer);
  }
}
// AX only, every 30s: reconcile closed/expired AX Sessions (stop, archive
// history, release credentials, delete the sandbox), then suspend the sandboxes
// of recently finished AX Tasks, after reclaiming interactive-login
// reservations no live login of this process holds (a restart drops the
// in-memory login, not its durable reservation).
let stopAxBackgroundSweep: (() => Promise<void>) | undefined;
if (loadedAxBackend) {
  let pending: Promise<void> | undefined;
  let pendingToolRetirement: Promise<void> | undefined;
  const toolRetirement = new AbortController();
  let readyForToolRetirement = false;
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    if (readyForToolRetirement && !pendingToolRetirement) {
      pendingToolRetirement = loadedAxBackend.retireToolSandboxes(toolRetirement.signal, (ref, error) => {
        app.log.warn({ ref, err: error }, "AX tool sandbox retirement remains unconfirmed");
      }).then((result) => {
        if (result.retired) app.log.info(result, "Retired AX tool sandboxes");
      }).catch((error) => {
        if (!toolRetirement.signal.aborted) app.log.warn({ err: error }, "AX tool sandbox retirement sweep failed");
      }).finally(() => { pendingToolRetirement = undefined; });
    }
    if (pending) return;
    pending = loadedAxBackend.sessions.reconcile().then((result) => {
      if (result.cleaned || result.retained) app.log.info(result, "AX Session cleanup reconciliation");
    }).catch((error) => app.log.warn({ err: error }, "AX Session cleanup reconciliation failed; runtimes retained"))
      .then(() => app.interactiveLogin.reclaimOrphanedAxLogins()).then((count) => {
        if (count) app.log.info({ count }, "Reclaimed orphaned AX interactive logins");
      }).catch((error) => app.log.warn({ err: error }, "Orphaned AX interactive login reclaim failed; reservations retained"))
      .then(() => loadedAxBackend.suspendIdleSandboxes((error) => app.log.warn({ err: error }, "AX idle Task sandbox suspend failed; sandbox kept running")))
      .then((count) => { if (count) app.log.info({ count }, "Suspended idle AX Task sandboxes"); })
      .catch((error) => app.log.warn({ err: error }, "AX idle Task sandbox sweep failed"))
      // D-72 MR-1 (R10b): terminal tasks' reservations no run cleaned (cancelled between two recovery attempts, or a
      // cleanup that failed) are settled here too, not only at the next startup.
      .then(() => worker.reconcileAxTerminalCredentials({ periodic: true }))
      .then((settled) => {
        if (settled.released) app.log.info({ released: settled.released }, "AX terminal cleanup released reservations");
        // Each task once per process at warn (D-72 MR-2); repeats stay at debug, retried every 30 s.
        if (settled.newlyUnconfirmed.length) app.log.warn({ taskIds: settled.newlyUnconfirmed, errors: settled.errors }, "AX terminal cleanup remains unconfirmed; reservations retained");
        else if (settled.unconfirmed) app.log.debug({ unconfirmed: settled.unconfirmed }, "AX terminal cleanup remains unconfirmed; reservations retained");
      })
      .catch((error) => app.log.warn({ err: error }, "AX terminal cleanup sweep failed; reservations retained"))
      .finally(() => { pending = undefined; });
  };
  const timer = setInterval(tick, 30_000);
  timer.unref();
  app.addHook("onReady", async () => {
    readyForToolRetirement = true;
    tick();
  });
  stopAxBackgroundSweep = () => {
    stopped = true;
    clearInterval(timer);
    toolRetirement.abort();
    return Promise.all([pending, pendingToolRetirement]).then(() => undefined);
  };
}
appLogger = app.log;
for (const name of deprecatedReviewViewEnv()) {
  app.log.warn(
    { variable: name },
    `${name} is deprecated and ignored: review views no longer skip large merge requests; ` +
      "use REVIEW_VIEW_BATCH_MAX_CHANGED_LINES / REVIEW_VIEW_BATCH_MAX_FILES to size organizing batches",
  );
}
if (skillRegistry && (config.agentAuthManagerUsers?.length ?? 0) === 0) {
  app.log.info(
    "Skill registry is on without admins: AGENT_AUTH_MANAGER_USERS is empty, so nobody can register global packages, change system skill bindings, or delist packages; personal packages and project/group bindings work as usual",
  );
}
let stopRetentionSweep: (() => Promise<void>) | undefined;
let stopModuleSchedulers: (() => void) | undefined;
let stopCredentialOwnerSweep: (() => Promise<void>) | undefined;
let stopSessionExpirySweep: (() => Promise<void>) | undefined;
let stopProcessReclaim: (() => Promise<void>) | undefined;
let stopDockerLiveQuestionRecovery: (() => Promise<void>) | undefined;
if (substrateRuntime) {
  if (substrateRuntime.requiresWorkerShutdown && !loadedAxBackend) {
    app.addHook("preClose", async () => { await worker.shutdown(); });
  }
  app.addHook("onClose", async () => {
    await Promise.allSettled([substrateRuntime.close(), stopProcessReclaim?.()]);
  });
}
if (dockerLiveQuestion && !loadedAxBackend) {
  app.addHook("onClose", async () => { await stopDockerLiveQuestionRecovery?.(); });
}

// AX only (RUNNER_BACKEND=ax, or RUNNER_AX_PROJECTS under docker since 2.9 R3):
// graceful shutdown. Docker without a rollout list keeps today's behaviour — no
// signal handler, no drain. Every await below is capped, so a
// stuck sweep, queue or RPC cannot hold the process past its grace period.
// Budgets add up below the hard deadline: drain 15s, then status-note drain
// 4s and client close 4s (23s < 28s), so the deadline only fires on HTTP.
const AX_SHUTDOWN_STEP_TIMEOUT_MS = 15_000;
const AX_SHUTDOWN_CLOSE_TIMEOUT_MS = 4_000;
const AX_SHUTDOWN_DEADLINE_MS = 28_000;
// Set by any shutdown step that failed or timed out; decides the exit code.
let axShutdownFailed = false;
let pendingStartupReconcile: Promise<unknown> | undefined;
let axDrain: Promise<void> | undefined;
let substrateClosing = false;
function withinAxShutdownBudget(label: string, work: Promise<unknown> | undefined, ms = AX_SHUTDOWN_STEP_TIMEOUT_MS): Promise<unknown> {
  if (!work) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`AX shutdown: ${label} did not finish within ${ms}ms`)), ms);
    timer.unref();
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
const drainAxWork = () => axDrain ??= (async () => {
  stopAxStatusNoteRetries(store);
  // Each stop clears admission synchronously, then drains its already issued work.
  stopModuleSchedulers?.();
  const results = await Promise.allSettled([
    // Stops admission at once; resolves when an in-flight expiry round ends.
    withinAxShutdownBudget("session expiry sweep", stopSessionExpirySweep?.()),
    // Detach this server from its AX Sessions, retaining their native state.
    withinAxShutdownBudget("AX Sessions", sessions.shutdownAxSessions()),
    withinAxShutdownBudget("retention sweep", stopRetentionSweep?.()),
    withinAxShutdownBudget("credential owner sweep", stopCredentialOwnerSweep?.()),
    withinAxShutdownBudget("process reclaim", stopProcessReclaim?.()),
    withinAxShutdownBudget("Docker terminal reply recovery", stopDockerLiveQuestionRecovery?.()),
    withinAxShutdownBudget("AX Session and sandbox sweeps", stopAxBackgroundSweep?.()),
    withinAxShutdownBudget("startup reconciliation", pendingStartupReconcile),
    // Bull close waits for active jobs; an unfinished job is recovered by the
    // next boot's reconcileProcessTasks. Start it before the Worker aborts its
    // local AX observers, whose own drain is capped at the same 15s budget.
    withinAxShutdownBudget("task queue", queue.close()),
    withinAxShutdownBudget("worker", worker.shutdown()),
  ]);
  plannotatorProxy.close();
  const failed = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed.length) throw new Error("AX shutdown drain failed; unfinished runtimes retained", { cause: failed.map((result) => result.reason) });
})();
const closeAxBackend = async () => {
  axWorkerOperator?.close();
  await withinAxShutdownBudget("status note drain", drainAxStatusNoteWork(store), AX_SHUTDOWN_CLOSE_TIMEOUT_MS)
    .catch((error) => { axShutdownFailed = true; app.log.error({ err: error }, "AX status note drain incomplete at shutdown"); });
  await withinAxShutdownBudget("AX client close", loadedAxBackend?.close(), AX_SHUTDOWN_CLOSE_TIMEOUT_MS)
    .catch((error) => { axShutdownFailed = true; app.log.error({ err: error }, "AX clients did not close cleanly"); });
};
if (loadedAxBackend) {
  // Fastify marks HTTP closing before preClose; existing requests finish before onClose.
  // Fastify does not surface a preClose hook's error, so the hook records and
  // logs it itself; shutdown() turns it into exit code 1.
  app.addHook("preClose", async () => {
    await drainAxWork().catch((error) => {
      axShutdownFailed = true;
      app.log.error({ err: error }, "AX shutdown drain failed; unfinished runtimes retained");
    });
  });
  app.addHook("onClose", async () => {
    await drainAxWork().catch(() => undefined); // same memoized failure, recorded and logged in preClose
    await closeAxBackend();
  });
  let closing: Promise<void> | undefined;
  const shutdown = () => {
    if (closing) return;
    // Hard ceiling over app.close(): in-flight HTTP requests are not ours to cap.
    setTimeout(() => {
      app.log.error("AX shutdown exceeded its deadline; exiting with unfinished runtimes retained");
      process.exit(1);
    }, AX_SHUTDOWN_DEADLINE_MS);
    closing = app.close().then(() => { process.exit(axShutdownFailed ? 1 : 0); }, (error) => {
      app.log.error({ err: error }, "AX shutdown failed; unfinished runtimes retained");
      process.exit(1);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (substrateRuntime) {
  const shutdown = () => {
    if (substrateClosing) return;
    substrateClosing = true;
    const deadline = setTimeout(() => process.exit(1), AX_SHUTDOWN_DEADLINE_MS);
    deadline.unref();
    void app.close().then(() => {
      clearTimeout(deadline);
      process.exit(0);
    }, () => { process.exit(1); });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

const reapDockerCredentials = config.runnerBackend === "docker" ? () => reconcileDockerCredentialReservations(prisma) : undefined;
let reconcileStep = "";
const reconcileSteps = buildReconcileSteps({
  store, runner, config, workspaceProvider, queue, app,
  axPrimary: Boolean(axBackend), hasAxBackend: Boolean(loadedAxBackend), worker,
  containersPendingDockerRecovery: retainedDockerReceipts?.containersPendingRecovery,
  reapDockerCredentialReservations: reapDockerCredentials,
  reapSubstrateActorRuns: substrateRuntime?.reap,
  interruptProfileBackfills: interruptModuleBackfills,
});

await startServer({
  reconcile: async () => {
    for (const [name, run] of reconcileSteps) {
      if (axDrain || substrateClosing) return;
      reconcileStep = name;
      pendingStartupReconcile = run();
      try { await pendingStartupReconcile; }
      finally { pendingStartupReconcile = undefined; }
    }
    reconcileStep = "";
  },
  onSlowReconcile: (elapsedMs) => {
    app.log.warn(
      { step: reconcileStep, elapsedMs },
      "startup reconciliation is still running; HTTP listener is not up yet",
    );
  },
  startQueue: () => {
    if (substrateClosing) return;
    queue.start({ processTask: (taskId) => worker.processTask(taskId),
      processReportRetry: (taskId, now) => worker.processReportRetry(taskId, now) });
  },
  listen: async () => { if (!substrateClosing) await app.listen({ host: "0.0.0.0", port: config.port }); },
  onError: async (error) => {
    await app.webhookInbox.stop().catch(() => undefined);
    await substrateRuntime?.close().catch(() => undefined);
    stopSessionExpirySweep?.();
    stopRetentionSweep?.();
    stopModuleSchedulers?.();
    stopCredentialOwnerSweep?.();
    stopProcessReclaim?.();
    plannotatorProxy.close();
    // Login containers hold a RW mount of a plaintext credential directory and
    // outlive the process that started them, so the fatal path stops them here
    // rather than leaving them to the next boot's sweep.
    // AX: closeAll confirms each remote login stopped before releasing its
    // reservation; bounded like the close steps so the fatal path keeps its
    // 28s ceiling (an unconfirmed login keeps its reservation for the reclaim).
    const closingLogins = app.interactiveLogin.closeAll().catch(() => undefined);
    await (loadedAxBackend
      ? withinAxShutdownBudget("interactive logins", closingLogins, AX_SHUTDOWN_CLOSE_TIMEOUT_MS).catch(() => undefined)
      : closingLogins);
    app.log.error(error);
    if (loadedAxBackend) {
      await drainAxWork().catch((drainError) => app.log.error(drainError));
      await closeAxBackend();
    } else await queue.close();
    process.exit(1);
  },
});
if (!axDrain) sessions.startExpirySweep(app.log);
stopSessionExpirySweep = () => sessions.stopExpirySweep();
// Replays webhooks parked after Serializable conflicts outlasted the retry
// policy (docs/operations/webhook-inbox.md). Only after listen: a replay runs
// the same dispatcher as a live delivery, GitLab writes included.
app.webhookInbox.start();
// 崩溃残留的任务级代理令牌目录：启动期清一次即可，运行期由 processTask 的 finally
// 负责。不新建定时器。
void sweepProxyTokenDirs(config)
  .then((removed) => {
    if (removed > 0) app.log.info({ removed }, "Swept orphaned proxy token dirs");
  })
  .catch((error: unknown) => app.log.error(error, "Proxy token dir sweep failed"));
// §18.8.3 / §18.8.5 (review-view-design): the review view's start-up cleanup — historical hover
// indexes, then pending rows whose run the restart lost. Unawaited, after listen, same place as before.
startModuleStartupCleanup({
  reviewView: { store, config, logger: app.log },
  ports: modulePorts,
});
// Retention runs only after the listener is up. Deleting expired workspaces
// is unbounded disk work (each carries a node_modules tree); done inside
// reconcile() it kept the HTTP port closed for the whole cleanup on a slow
// disk, so every deploy that had expired workspaces waiting surfaced as 502.
const retentionSweepError = (error: unknown) => app.log.error(error, "Stored-state retention sweep failed");
stopRetentionSweep = axDrain ? undefined : startStoredStateRetentionSweep({
  store,
  config,
  codexGatewayHistory,
  // AX runs no local containers (its runner refuses the inspection); its
  // remote sandboxes are retired first by the hook, then rows age out.
  workspaceMountInspector: axBackend ? undefined : runner,
  // Module retention rules; each decides from hasLocalRunner whether it applies (the review view's orphan snapshots need the local runner).
  moduleRules: [
    ...moduleRetentionRules({ store, config, onError: retentionSweepError, hasLocalRunner: !axBackend, hoverDiffPostgres }),
    privateReviewQuestions.questions.retention,
    {
      key: "axBrowserSessions.closedBindings",
      owner: "kernel.runner",
      async sweep(now) {
        const days = (config.retention ?? DEFAULT_RETENTION_CONFIG).terminalTaskTtlDays;
        return { removed: await reapClosedAxBrowserSessions(prisma, new Date(now.getTime() - days * 86_400_000)) };
      },
    },
  ],
  // 2.9 R3: remote sandboxes are retired whenever AX is loaded; the local checks above follow the main backend.
  ...(loadedAxBackend ? { retireRemoteSandboxes: (input) => loadedAxBackend.retireRemoteSandboxes({ ...input,
    onError: (error) => app.log.error(error, "AX sandbox retirement failed") }) } : {}),
  runImmediately: true,
  onError: retentionSweepError,
});
// project-profile-design §2.2.2 / §2.5.2: the profile's harvest scheduler and daily manifest sweep, after listen like the
// retention sweep and not while draining to AX; they only enqueue (P2-4: started through the composition root, same place).
stopModuleSchedulers = axDrain ? undefined : startModuleSchedulers({
  store,
  config,
  log: (message) => app.log.warn(message),
  onHarvestError: (error) => app.log.error(error, "Profile harvest scheduler round failed"),
}, modulePorts);
// 巡检侧自己的失效器：置位后容器仍带着这份凭证，不停就会跑到下一次重建。
const sweepCredentialContainers = createCredentialContainerInvalidator({
  store,
  runner,
  // 巡检是后台路径，沿用默认 writeback 超时；app.ts 侧那份传 REQUEST_PATH_WRITEBACK
  // 是因为它在 HTTP 请求路径上要压缩备注回写耗时。末参的差异是有意的。
  cancelActiveTasks: (projectId, mergeRequestIid, generation) =>
    cancelActiveMergeRequestTasks(projectId, mergeRequestIid, generation, store, queue, reporter, runner, config),
  logger: app.log,
});
// 同样在监听拉起之后：巡检要打 GitLab /users/:id，启动期与凭证迁移抢同一批请求。
// 默认关闭且只在非 legacy 下注册，判定在 startCredentialOwnerSweep 内部。
stopCredentialOwnerSweep = axDrain ? undefined : startCredentialOwnerSweep({
  store,
  gitlab: gitlabClient,
  // 置位只改列；retained 容器与进行中的交互登录容器仍 RW 挂着该凭证目录，必须一并停掉。
  // 先作废令牌再动容器：反过来会留下一个「容器已停但令牌仍有效」的窗口。
  onCredentialDisabled: async (credentialId) => {
    await credentialDelivery.revoke({ credentialId }).catch(() => undefined);
    await Promise.all([
      sweepCredentialContainers.invalidate({ credentialId, trigger: "disabled" }),
      app.interactiveLogin.abort(credentialId),
    ]);
  },
  // 必须是 launchGate / worker 闸门用的同一个 cache 实例，否则置位后只清掉其中一份。
  cache: credentialResolverCache,
  config,
  logger: app.log,
  onError: (error) => app.log.error(error, "Credential owner sweep failed"),
});
// Runs for the process lifetime, not just at boot: a worker that dies mid-run
// otherwise leaves its task RUNNING with a lapsed claim, and same-MR mutual
// exclusion then blocks every later task for that merge request.
stopProcessReclaim = axDrain || substrateClosing ? undefined : startProcessTaskReclaim({
  store,
  queue,
  retainedDockerReports: { db: prisma, queue },
  reapDockerReceipts: retainedDockerReceipts?.reapTerminalReceipts,
  reapDockerCredentialReservations: reapDockerCredentials,
  reapSubstrateActorRuns: substrateRuntime?.reap,
  onError: (error) => app.log.error(error, "Task recovery sweep failed"),
});
if (dockerLiveQuestion && !axDrain) {
  stopDockerLiveQuestionRecovery = startDockerLiveQuestionOwnerRecovery({
    db: prisma, sessions, processTask: (taskId) => worker.processTask(taskId),
    onError: () => app.log.warn("Docker terminal reply recovery failed"),
  });
}
