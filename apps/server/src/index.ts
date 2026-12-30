import { CodexGatewayHistory } from "./runtime/docker/codex-gateway-history.ts";
import { createDockerMrWorkspaceFence } from "./runtime/docker/mr-workspace-fence.ts";
import { createDockerProjectTools } from "@ci-agent/runner/src/docker-project-tools.ts";
import { createProjectTools } from "./project-tools.ts";
import { createProjectToolCache } from "./runtime/project-tool-cache.ts";
import { createProjectToolRuntime } from "./runtime/project-tool-runtime.ts";
import type { Task } from "@ci-agent/shared";
import { GitLabClient } from "@ci-agent/gitlab";
import { registerStatusNoteDrain } from "./status-note.ts";
import { createServerApp } from "./app.ts";
import { createCredentialResolverCache, resolveCredential } from "./credential-resolver.ts";
import { createTaskCredentialQuotaRefresher, quotaObserver } from "./credential-quota.ts";
import { createCredentialVerification } from "./http/credential-verification.ts";
import { createTaskLaunchGate } from "./task-launch-request.ts";
import { createAddonRunnerSupport } from "./launch-runner-support.ts";
import { createRunnerMergeRequestAutoFixDecider } from "./auto-fix-decider.ts";
import { DEFAULT_RETENTION_CONFIG, deprecatedReviewViewEnv, effectiveReviewViewTtlDays, loadConfig, reviewViewHoverConfig } from "./config.ts";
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
import { buildReconcileSteps, workerCredentialHooks } from "./startup-steps.ts";
import { startStoredStateRetentionSweep } from "./retention.ts";
import { createRateLimiter } from "./gitlab-rate-limit.ts";
import { createModuleOutputFilter, interruptModuleBackfills, moduleLifecycleHooks, modulePrivateReviewQuestions, moduleNativeHoverProtocol, moduleRetryReviewStore, moduleRetentionRules, moduleReviewContext, moduleReviewLifecycleHooks, moduleReviewViewHoverDiffStore, moduleTaskHandlers, profileWorkerDeps, startModuleSchedulers, startModuleStartupCleanup } from "./modules/index.ts";
import { createTaskHandlerRegistry } from "./task-handlers.ts";
import { sweepProxyTokenDirs } from "./proxy-token-file.ts";
import { parseEncryptionKey } from "./token-cipher.ts";
import { createActorTokenFeed, taskGitCredentialEnv } from "./git-credential-grant.ts";
import { deriveGlabProxyKey, glabClientConfigForOrigin, issueGlabProxyGrant } from "./glab-proxy-grant.ts";
import { triggerTraits } from "./trigger-traits.ts";
import { SessionManager } from "./session.ts";
import { createTaskPersistence } from "./store-factory.ts";
import { createModelUpstream } from "./outbound-http.ts";
import { createAgentRunner } from "./runner-backend.ts";
import { prepareDockerRetainedExecAssembly } from "./runtime/docker/retained-exec-assembly.ts";
import { registerServerDrain, startServer } from "./startup.ts";
import { createLanedTaskQueue, createTaskQueue } from "./task-queue.ts";
import { enqueueProjectSlot } from "./project-capacity.ts";
import { createWorkerForQueue, WORKER_DRAIN_TIMEOUT_MS } from "./worker.ts";
import { createDockerCredentialProbeOwner, createDockerDisposableCredentialOwner, createDockerSessionCredentialOwner, reconcileDockerCredentialReservations } from "./runtime/docker/credential-reservation.ts";
import { WorkspaceProvider } from "./workspace.ts";
import { GitLabUserAuth, hasWriteScope } from "./http/gitlab-user-auth.ts";
import { developerOAuthExpiry } from "./http/route-access.ts";
import { createProjectEnvironment } from "./project-environment.ts";
import { createModulePorts } from "./module-ports.ts";
import { SkillRegistry } from "./skills/registry.ts";
import { SkillResolver } from "./skills/resolver.ts";
import { SkillStore, skillSourceGitHosts } from "./skills/store.ts";
import { skillSourceScope } from "./skills/types.ts";

const config = loadConfig();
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
const projectEnvironment = createProjectEnvironment(prisma, parseEncryptionKey(config.gitlabUserTokenEncryptionKey));
const hoverDiffPostgres = moduleReviewViewHoverDiffStore(prisma);
const codexGatewayHistory = config.credentialsRoot && config.credentialsRootHost
  ? new CodexGatewayHistory(prisma, config.credentialsRoot, config.credentialsRootHost) : undefined;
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
const userAuth = new GitLabUserAuth(config, store);
const proxyTaskTokens = createProxyTaskTokenService(store);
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
const retainedDockerReceipts = config.runnerBackend === "docker"
  ? await prepareDockerRetainedExecAssembly({ workspaceRoot: config.workspaceRoot, db: prisma })
  : undefined;
const runner = retainedDockerReceipts?.runner ?? createAgentRunner(config.runnerBackend);
if (config.runnerBackend === "docker" && !retainedDockerReceipts) {
  console.warn("Docker review receipt recovery is unavailable: check the local Docker Engine and private workspace root");
}
const plannotatorProxy = new LocalPlannotatorProxy();
const gitlabClient = new GitLabClient({ baseUrl: config.gitlabUrl, token: config.gitlabToken });
const projectTools = createProjectTools({ db: prisma, gitlab: gitlabClient });
const reporter = new GitLabReporter(gitlabClient, config.publicBaseUrl);
const credentialResolverCache = createCredentialResolverCache();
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
const glabProxyKey = deriveGlabProxyKey(config, gitCredentialGrantKey);
const actorTokenFeed = createActorTokenFeed();
const workerUserAuth = userAuth.enabled
  ? {
      authenticateUserId: (gitlabUserId: number) => userAuth.authenticateUserId(gitlabUserId),
      hasWriteScope,
      developerOAuthExpiry: (userId: number, projectId: number) => developerOAuthExpiry(userAuth, userId, projectId),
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
const goHoverNetwork = reviewViewHoverConfig(config);
const substrateRuntime = substrateActorCleanupConfigFile
  ? await import("./runtime/substrate/review-runtime.ts").then(({ loadSubstrateRuntime }) => loadSubstrateRuntime({
    codingAgentAddons: config.codingAgentAddons,
    configFile: substrateActorCleanupConfigFile, db: prisma, store, gitlab: gitlabClient, gitlabBaseUrl: config.gitlabUrl,
    issuer: config.substrateActorJwtIssuer,
    glabProxyKey,
    ...(config.substrateEgressAllowedHosts?.length ? { globalEgressAllowedHosts: config.substrateEgressAllowedHosts } : {}),
    projectEnvironmentRevision: projectEnvironment.revision,
    hoverProtocol: moduleNativeHoverProtocol,
    retryReviewStore: (task, refs, predecessor, signal): Promise<void> =>
      moduleRetryReviewStore({ config, store }, modulePorts.tasks, task, refs, predecessor, signal),
    ...(goHoverNetwork ? { goHoverNetwork } : {}),
    onCancelledActorReleased: async (taskId, runId): Promise<void> => {
      if (!config.taskQueueProjectConcurrency) return;
      try {
        const next = await store.releaseActorProjectSlot(taskId, runId, new Date());
        await enqueueProjectSlot(next, (id, options) => queue.enqueue(id, options));
      } catch {
        deferredLogger.warn({ taskId, runId }, "Project capacity handoff deferred to reconciliation");
      }
    },
    onCleanupError: runId => deferredLogger.warn({ runId }, "Substrate Actor cleanup remains pending"),
  })) : undefined;
const runnerSupport = createAddonRunnerSupport(config, substrateRuntime?.dispatcher);
const launchGate = createTaskLaunchGate({
  config,
  store,
  gitlab: gitlabClient,
  cache: credentialResolverCache,
  statusReporter: reporter,
  runnerSupport,
});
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
    codingAgentAddons: config.codingAgentAddons,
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
  runnerSupport,
  substrateChangeNoticeProject: substrateRuntime?.changeNoticeProject,
  userAuth,
  enqueue: (taskId) => queue.enqueue(taskId),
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
  substrate: substrateRuntime?.privateQuestion,
  db: prisma,
  docker: { store, config, credentialGitLab: gitlabClient, modelUpstream },
  userAuth,
  gitlab: modulePorts.gitlab,
});
const workerCredentials = workerCredentialHooks(credentialGateDeps);
if (substrateRuntime?.interactive) {
  if (!userAuth.enabled) throw new Error("Substrate Session requires GitLab OAuth");
  sessions.installSubstrateSessions(substrateRuntime.interactive.sessions);
}
const observeQuota = quotaObserver(store, config);
const dockerCredentialProbeOwner = config.runnerBackend === "docker" ? createDockerCredentialProbeOwner(prisma) : undefined;
const credentialVerification = createCredentialVerification({
  config,
  store,
  runner,
  copilotAuth,
  credentialEncryptionKey: parseEncryptionKey(config.gitlabUserTokenEncryptionKey),
  dockerCredentialProbeOwner,
});
const refreshCredentialQuota = createTaskCredentialQuotaRefresher({
  store,
  observeQuota,
  verifyCredential: (credential) => credentialVerification.verifyCredentialById(credential, undefined),
});
const dockerTools = config.runnerBackend === "docker" ? createDockerProjectTools() : undefined;
const projectToolRuntime = createProjectToolRuntime({
  settings: projectTools, store, toolCache: createProjectToolCache(prisma, parseEncryptionKey(config.gitlabUserTokenEncryptionKey)),
  backend: (kind, id) => kind === "docker" ? dockerTools : substrateRuntime?.projectToolBackend(id),
  warn: () => deferredLogger.warn({}, "Project tool cleanup will retry"),
});
const worker = createWorkerForQueue({
  projectToolRuntime,
  substrateReview: substrateRuntime?.dispatcher,
  ownDockerMrWorkspace: createDockerMrWorkspaceFence(prisma),
  ownDockerDisposableCredential: createDockerDisposableCredentialOwner(prisma),
  ...(privateReviewQuestions.worker ? { privateQuestions: privateReviewQuestions.worker } : {}),
  retainedDockerReceipts,
  store,
  config,
  runner,
  reporter,
  workspaceProvider,
  skillResolver,
  contextProvider: gitlabContextProvider,
  gitlabClient,
  queue,
  plannotatorProxy,
  userAuth: workerUserAuth,
  ...workerCredentials,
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
  refreshCredentialQuota,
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
const dispatcher = substrateRuntime?.dispatcher;
const previewOriginFor = dispatcher && ((task: Task) => dispatcher.forTask(task).previewOriginFor?.(task));
const reviewIntake = config.substrateActorJwtIssuer
  ? (await import("./runtime/substrate/review-intake.ts")).createConfiguredSubstrateReviewIntake(
    prisma, config.substrateActorJwtIssuer, config.browserArtifactRoot, Boolean(userAuth.enabled && previewOriginFor), projectEnvironment.read,
    [config.gitlabToken, config.providerProxyToken, config.gitlabUserTokenEncryptionKey], substrateRuntime?.previewReviews,
    substrateRuntime?.testEgressProject ? {
      project: substrateRuntime.testEgressProject, cidrs: substrateRuntime.testEgressCidrs,
      reserved: [...substrateRuntime.testEgressReservedHosts, new URL(config.publicBaseUrl).hostname,
        ...[config.databaseUrl, config.redisUrl].flatMap(url => url && URL.parse(url)?.hostname ? [new URL(url).hostname] : [])],
    } : undefined,
    async (runId, actor) => {
      const actorRun = await prisma.substrateActorRun.findUnique({ where: { runId } });
      if (!actorRun?.taskId) return undefined;
      const task = await store.getTask(actorRun.taskId);
      if (!task || task.trigger === "PROFILE_CHANGE_NOTICE") return undefined;
      const origin = substrateRuntime?.reviewOriginForProject(task.project.id);
      if (!origin) return undefined;
      const actorUserId = (task.approvalActor ?? task.triggerActor)?.gitlabUserId;
      const token = issueGlabProxyGrant({
        kind: "task",
        taskId: task.id,
        projectId: task.project.id,
        projectPath: task.project.pathWithNamespace,
        ...(task.mergeRequest?.sourceProject ? {
          sourceProjectId: task.mergeRequest.sourceProject.id,
          sourceProjectPath: task.mergeRequest.sourceProject.pathWithNamespace,
        } : {}),
        allowCurrentProjectWrite: triggerTraits(task.trigger).writesToRepo,
        ...(actorUserId !== undefined ? { gitlabUserId: actorUserId } : {}),
        ...(task.runOwner ? { runOwner: task.runOwner } : {}),
        actorUid: actor.uid,
      }, glabProxyKey);
      return glabClientConfigForOrigin(config.gitlabUrl, origin, token);
    }, projectToolRuntime)
  : undefined;
const app = await createServerApp({
  projectTools,
  planQuestion: privateReviewQuestions.planQuestion,
  ...(reviewIntake?.frames && { nativePreviewFrames: (task: Task) =>
    previewOriginFor?.(task) === "http://127.0.0.1:4173" ? reviewIntake.frames : undefined }),
  ...(privateReviewQuestions.worker ? { privateReviewQuestions: {
    questions: privateReviewQuestions.questions,
    docker: privateReviewQuestions.docker,
    native: privateReviewQuestions.native,
    expiresAt: () => new Date(Date.now() + effectiveReviewViewTtlDays(config.retention ?? DEFAULT_RETENTION_CONFIG) * 86_400_000),
  } } : {}),
  hoverDiffPostgres,
  config,
  codexGatewayHistory,
  projectEnvironment,
  projectTestEgressDb: prisma,
  testEgressRequests: reviewIntake?.testEgressRequests,
  isGlabActorLive: async (taskId: string, actorUid: string) => {
    const active = await prisma.substrateActorRun.findFirst({
      where: { taskId, actorUid, state: { in: ["starting", "running"] } },
      select: { runId: true },
    });
    return Boolean(active);
  },
  testEgressReservedHosts: substrateRuntime?.testEgressReservedHosts,
  testEgressCidrs: substrateRuntime?.testEgressCidrs,
  testEgressProjectId: reviewIntake?.frames ? substrateRuntime?.testEgressProject?.id : undefined,
  actorTokenFeed,
  store,
  queue,
  runner,
  nativeWorkers: substrateRuntime?.workers,
  nativeCapacity: substrateRuntime?.capacity,
  planActors: substrateRuntime?.planActors,
  ...(dockerCredentialProbeOwner ? { dockerCredentialProbeOwner } : {}),
  observeQuota,
  credentialVerification,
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
  credentialDelivery,
  copilotAuth,
  modelUpstream,
  nativeCodexRefreshDb: prisma,
  nativeSymbolProjects: substrateRuntime?.nativeSymbolProjects,
  addonReviewBackend: project => {
    // Initial review routing is shared by all addon IDs, including those without a compatible image.
    const agent = config.codingAgentAddons?.[0]?.id;
    if (!dispatcher || !agent) return "docker";
    const scope = { project, agent, trigger: "MR_ASSIGNED_REVIEW" as const, payload: {} };
    return dispatcher.forTask(scope).requiresInitialReview(scope) ? "substrate" : "docker";
  },
  ...(dispatcher && !Object.keys(config.integrationParams ?? {}).length
    ? { nativeReviewScope: task => dispatcher.forTask(task).supportsScope(task) } : {}),
  ...(config.substrateActorJwtIssuer && substrateRuntime?.modelGatewayProject
    ? { substrateCodexModel: { issuer: config.substrateActorJwtIssuer, project: substrateRuntime.modelGatewayProject,
      additional: substrateRuntime.additionalGatewayProjects, scopedMrImplementation: substrateRuntime.scopedMrImplementation } } : {}),
  substrateSessionIssuer: substrateRuntime?.interactive?.issuer,
  profileOutputFilter,
  restoredFindingReporter: reporter,
  modulePorts,
  // The bot client modulePorts was built with; app.ts only builds its own ports (and reads this) when none is passed (P2-0).
  gitlabBot: gitlabClient,
});
substrateRuntime?.interactive?.register(app);
if (substrateRuntime?.interactive?.packLease) {
  const { registerSessionPackIntake } = await import("./runtime/substrate/session-pack-intake.ts");
  const { authorizeTerminalModelOwner } = await import("./http/route-access.ts");
  const codexOwner = authorizeTerminalModelOwner(store, userAuth, "substrate");
  const agyOwner = authorizeTerminalModelOwner(store, userAuth, "substrate-agy");
  registerSessionPackIntake(app, { issuer: substrateRuntime.interactive.issuer, lease: substrateRuntime.interactive.packLease,
    store, gitlab: gitlabClient, workspace: workspaceProvider,
    authorizeOwner: lease => lease.agentAddon === "addon-agy" ? agyOwner(lease) : codexOwner(lease) });
}
privateReviewQuestions.register?.(app);
if (config.substrateActorJwtIssuer && reviewIntake) {
  const { substrateActorVerifier } = await import("./runtime/substrate/review-intake.ts");
  reviewIntake.register(app);
  if (substrateRuntime?.checkoutProjects.length) {
    const { registerReviewCheckoutIntake } = await import("./runtime/substrate/review-checkout-intake.ts");
    const { SubstrateReviewReceipts } = await import("./runtime/substrate/review-receipt.ts");
    registerReviewCheckoutIntake(app, { projects: substrateRuntime.checkoutProjects,
      verify: substrateActorVerifier(config.substrateActorJwtIssuer),
      receipts: new SubstrateReviewReceipts(prisma, undefined, substrateRuntime.scopedMrImplementation),
      gitlab: gitlabClient, gitlabOrigin: new URL(config.gitlabUrl).origin, tasks: store, workspace: workspaceProvider });
  }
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
    const { authorizeSubstrateAgySession } = await import("./runtime/substrate/session-model-gateway.ts");
    const { registerSubstrateAgyOAuth } = await import("./runtime/substrate/agy-oauth-intake.ts");
    const { authorizeTerminalModelOwner } = await import("./http/route-access.ts");
    const { SUBSTRATE_SESSION_AUDIENCE } = await import("./runtime/substrate/session-boot-intake.ts");
    const review = {
      config, store, project: substrateRuntime.claudeGatewayProject, additional: substrateRuntime.additionalGatewayProjects,
      receipts: new SubstrateReviewReceipts(prisma), verify: substrateActorVerifier(config.substrateActorJwtIssuer),
    };
    const session = substrateRuntime.interactive?.agyBinding && {
      active: substrateRuntime.interactive.agyBinding,
      verify: substrateActorVerifier(config.substrateActorJwtIssuer, undefined, SUBSTRATE_SESSION_AUDIENCE),
      authorizeOwner: authorizeTerminalModelOwner(store, userAuth, "substrate-agy"),
    };
    const agySession = session && authorizeSubstrateAgySession({ config, credentials: store, ...session });
    registerSubstrateAgyOAuth(app, { ...review, session });
    await registerSubstrateClaudeGateway(app, {
      observeQuota,
      modelUpstream,
      authorize: authorizeSubstrateClaudeReview({ ...review, agySession }),
    });
  }
  if (substrateRuntime?.viewHoverReceipts) {
    const { registerSubstrateViewHoverIntake } = await import("./runtime/substrate/view-hover-intake.ts");
    registerSubstrateViewHoverIntake(app, substrateRuntime.viewHoverReceipts, config.substrateActorJwtIssuer, undefined, substrateRuntime.viewPrewarmReceipts);
  }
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
registerStatusNoteDrain(app, store);
app.addHook("onClose", async () => {
  plannotatorProxy.close();
  await projectToolRuntime.stop();
  await Promise.all([substrateRuntime?.close(), app.interactiveLogin.closeAll()]);
});
const drain = registerServerDrain(app, {
  queue, worker,
  stopBackground: () => {
    stopModuleSchedulers?.();
    return [app.webhookInbox.stop(), stopSessionExpirySweep?.(), stopRetentionSweep?.(),
      stopCredentialOwnerSweep?.(), stopProcessReclaim?.()];
  },
});

const SERVER_SHUTDOWN_DEADLINE_MS = WORKER_DRAIN_TIMEOUT_MS + 15_000;
const shutdown = () => {
  if (drain.isClosing()) return;
  const deadline = setTimeout(() => {
    app.log.error("Server shutdown timed out with unfinished claims retained for recovery");
    process.exit(1);
  }, SERVER_SHUTDOWN_DEADLINE_MS);
  deadline.unref();
  const stopped = drain.close();
  app.log.info("Server draining with new tasks and terminal connections paused");
  void stopped.then(() => {
    clearTimeout(deadline);
    app.log.info("Server drain complete");
    process.exit(0);
  }, (error: unknown) => {
    const message = error instanceof Error ? error.message : "";
    const stage = message.startsWith("Worker drain") ? "worker"
      : message.startsWith("GitLab status note drain") ? "status-note" : "server";
    const code = error instanceof Error && "code" in error && typeof error.code === "string" && /^(?:ERR_|FST_ERR_|AVV_ERR_)[A-Z_]{1,50}$/.test(error.code) ? error.code : undefined;
    app.log.error({ stage, code }, "Server shutdown failed");
    process.exit(1);
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

const reapDockerCredentials = config.runnerBackend === "docker"
  ? () => reconcileDockerCredentialReservations(prisma, retainedDockerReceipts?.workspaceWriterStopped)
  : undefined;
let reconcileStep = "";
const reconcileSteps = buildReconcileSteps({
  store, runner, config, workspaceProvider, queue, app,
  containersPendingDockerRecovery: retainedDockerReceipts?.containersPendingRecovery,
  reapDockerCredentialReservations: reapDockerCredentials,
  reapSubstrateActorRuns: substrateRuntime?.reap,
  interruptProfileBackfills: interruptModuleBackfills,
});

await startServer({
  reconcile: async () => {
    for (const [name, run] of reconcileSteps) {
      if (drain.isClosing()) return;
      reconcileStep = name;
      await run();
    }
    reconcileStep = "";
  },
  onSlowReconcile: (elapsedMs) => {
    app.log.warn(
      { step: reconcileStep, elapsedMs },
      "startup reconciliation is still running; HTTP listener is not up yet",
    );
  },
  isClosing: drain.isClosing,
  startQueue: () => {
    queue.start({ processTask: (taskId) => worker.processTask(taskId),
      processReportRetry: (taskId, now) => worker.processReportRetry(taskId, now) });
  },
  listen: async () => { await app.listen({ host: "0.0.0.0", port: config.port }); },
  afterListen: () => {
    projectToolRuntime.collect();
    sessions.startExpirySweep(app.log);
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
    // docs/design/review-view-design.md §18.8.3 / §18.8.5: the review view's start-up cleanup — historical hover
    // indexes, then pending rows whose run the restart lost. Unawaited, after listen, same place as before.
    startModuleStartupCleanup({
      reviewView: { store, config, logger: app.log },
      ports: modulePorts,
    });
  },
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
    await app.interactiveLogin.closeAll().catch(() => undefined);
    app.log.error(error);
    await queue.close();
    process.exit(1);
  },
});
// Retention runs only after the listener is up. Deleting expired workspaces
// is unbounded disk work (each carries a node_modules tree); done inside
// reconcile() it kept the HTTP port closed for the whole cleanup on a slow
// disk, so every deploy that had expired workspaces waiting surfaced as 502.
const retentionSweepError = (error: unknown) => app.log.error(error, "Stored-state retention sweep failed");
stopRetentionSweep = drain.isClosing() ? undefined : startStoredStateRetentionSweep({
  store,
  config,
  codexGatewayHistory,
  workspaceMountInspector: runner,
  // Module retention rules; each decides from hasLocalRunner whether it applies (the review view's orphan snapshots need the local runner).
  moduleRules: [
    ...moduleRetentionRules({ store, config, onError: retentionSweepError, hasLocalRunner: true, hoverDiffPostgres }),
    privateReviewQuestions.questions.retention,
  ],
  runImmediately: true,
  onError: retentionSweepError,
});
// project-profile-design §2.2.2 / §2.5.2: the profile's harvest scheduler and daily manifest sweep, after listen like the
// retention sweep. These only enqueue work.
stopModuleSchedulers = drain.isClosing() ? undefined : startModuleSchedulers({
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
    cancelActiveMergeRequestTasks(projectId, mergeRequestIid, generation, store, queue, reporter, runner),
  logger: app.log,
});
// 同样在监听拉起之后：巡检要打 GitLab /users/:id，启动期与凭证迁移抢同一批请求。
// 默认关闭且只在非 legacy 下注册，判定在 startCredentialOwnerSweep 内部。
stopCredentialOwnerSweep = drain.isClosing() ? undefined : startCredentialOwnerSweep({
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
stopProcessReclaim = drain.isClosing() ? undefined : startProcessTaskReclaim({
  store,
  queue,
  retainedDockerReports: { db: prisma, queue },
  reapDockerReceipts: retainedDockerReceipts?.reapTerminalReceipts,
  reapDockerCredentialReservations: reapDockerCredentials,
  reapSubstrateActorRuns: substrateRuntime?.reap,
  onError: (error) => app.log.error(error, "Task recovery sweep failed"),
});
