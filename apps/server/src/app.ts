import type { CodexGatewayHistory } from "./runtime/docker/codex-gateway-history.ts";
import { codexHistoryDirForTask } from "./runtime/docker/codex-history-dir.ts";
import type { PrismaClient } from "@prisma/client";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { type CreateNoteRequest, type CreateIssueNoteRequest, type GitLabProject, type GitLabMergeRequestDetails, type GitLabMergeRequestDiff, type GitLabMergeRequestDiffVersion, type GitLabTokenScopes, type GitLabMergeRequestDiscussion, type GitLabMergeRequestNote, type GitLabNote, type GitLabPipelineJob, type GitLabUserDetails } from "@ci-agent/gitlab";
import type { AgentRunner } from "@ci-agent/runner";
import type { Task } from "@ci-agent/shared";
import { isPinnedSubstrateReview } from "./runner-route.ts";
import type { AppConfig } from "./config.ts";
import { permissiveMergeRequestAutoFixDecider, type MergeRequestAutoFixDecider } from "./auto-fix-decider.ts";
import type { LocalPlannotatorProxy } from "./local-plannotator.ts";
import type { PlanQuestion } from "./ports/plan-question.ts";
import type { NativePlanActors } from "./runtime/substrate/plannotator-runtime.ts";
import { SessionManager } from "./session.ts";
import type { TaskStore } from "./store.ts";
import { REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS, type StatusReporter } from "./status-note.ts";
import { watchPersonalTasks, type PersonalTaskDelivery } from "./personal-task-status.ts";

/**
 * Every GitLab webhook arm below answers a delivery that GitLab abandons at
 * ~10s. Cap the status-note writeback there; background retries keep 45s.
 */
const REQUEST_PATH_WRITEBACK = { writebackTimeoutMs: REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS } as const;
import type { TaskQueueAdapter } from "./task-queue.ts";
import { cancelActiveMergeRequestTasks, cancelTaskIfActive, type CancelTaskOptions } from "./http/task-enqueue.ts";
import type { TaskApiOptions } from "./http/operator-api.ts";
import { GitLabUserAuth, hasWriteScope } from "./http/gitlab-user-auth.ts";
import type { ProjectConnectGitLab } from "./http/gitlab-project-connect.ts";
import { GitLabClient } from "@ci-agent/gitlab";
import type { TaskLaunchGate } from "./task-launch-request.ts";
import { createProxyTaskTokenService, type ProxyTaskTokenService } from "./proxy-task-token.ts";
import { createCopilotCredentialDelivery, revokeConsoleTaskTokens, type CredentialDelivery } from "./credential-delivery.ts";
import type { DefaultAgentSelection } from "./default-agent.ts";
import { InteractiveLoginManager } from "./interactive-login.ts";
import { WebhookInboxReplayer } from "./webhook-inbox.ts";
import type { CopilotAuthManager } from "./provider-auth.ts";
import { providerConfigInput, providerResolvedFromTask } from "./provider-config.ts";
import { createCodexTaskSubagentReader } from "./agents/codex/subagent-history.ts";
import { systemRowPreferred } from "./run-preference.ts";
import { registerGitCredentialRoute } from "./http/git-credential.ts";
import { registerGlabProxyRoutes } from "./http/glab-proxy.ts";
import { deriveGlabProxyKey } from "./glab-proxy-grant.ts";
import type { ActorTokenFeed } from "./git-credential-grant.ts";
import { createProviderAssembly, type ProviderAssemblyDeps } from "./http/provider-assembly.ts";
import type { ModelUpstream } from "./outbound-http.ts";
import { registerCredentialBindingRoutes } from "./http/credential-bindings.ts";
import { createModuleOutputFilter, moduleEffectiveSettings, moduleLifecycleHooks, moduleRequestHooks, moduleTaskConsoleHooks, registerCapabilityModules } from "./modules/index.ts";
import type { CapabilityModuleAssemblyDeps } from "./modules/index.ts";
import { headMovedDispatcher, lifecycleClosedDispatcher, mergedDispatcher, readerPostClassifier } from "./module-request-hooks.ts";
import { createTaskConsoleRegistry } from "./task-handlers.ts";
import type { ModulePorts } from "./ports/capability-module.ts";
import type { ModuleGitLabClient } from "./ports/gitlab-access.ts";
import { createCliPairing } from "./http/cli-pairing.ts";
import type { CliControlDependencies } from "./http/cli-control.ts";
import { createCredentialContainerInvalidator } from "./credential-container-invalidation.ts";
import type { OwnerCacheInvalidator } from "./credential-owner-sweep.ts";
import { registerCredentialRoutes } from "./http/credentials.ts";
import { createSystemCredentialRouting } from "./http/system-credential-routing.ts";
import { developerOAuthExpiry, DEVELOPER_ACCESS, createRouteAccess } from "./http/route-access.ts";
import type { SubstrateReviewScope } from "./runtime/substrate/review-dispatch.ts";
import { registerGitLabWebhookRoute } from "./http/gitlab-webhook.ts";
import { registerTaskListRoutes } from "./http/task-list.ts";
import { createModuleConsole } from "./http/module-console.ts";
import { registerHealthRoute } from "./http/health.ts";
import { registerTaskDetailRoutes, visualReviewSnapshot } from "./http/task-detail.ts";
import { isPlaywrightPreviewPath, registerPlaywrightPreviewRoutes } from "./http/playwright-preview.ts";
import { createDockerPlaywrightPreviewFrames, isDockerPreviewTask, usesDockerPlaywright } from "./docker-playwright-preview.ts";
import type { PlaywrightPreviewFrameSource } from "./ports/playwright-preview.ts";
import { registerTaskActionRoutes } from "./http/task-actions.ts";
import { registerTaskSessionRoutes } from "./http/task-session.ts";
import { registerCliRoutes } from "./http/cli-routes.ts";
import { registerProjectEnvironmentRoutes } from "./http/project-environment.ts";
import { registerProjectToolRoutes } from "./http/project-tools.ts";
import type { ProjectTools } from "./project-tools.ts";
import type { ProjectTestEgressDb } from "./project-test-egress.ts";
import { registerProjectTestEgressRoutes } from "./http/project-test-egress.ts";
import type { ProjectEnvironment } from "./project-environment.ts";
import { registerGitLabLoginRoutes } from "./http/gitlab-login.ts";
import { registerApprovalRoutes, registerPlanArchiveRoutes } from "./http/plan-archive-routes.ts";
import { registerGitLabProjectConnectRoutes } from "./http/gitlab-project-connect-routes.ts";
import { registerRunnerRoutes } from "./http/runners.ts";
import { createCredentialVerification, registerCredentialVerifyRoutes, type CredentialVerification } from "./http/credential-verification.ts";
import { registerAuthSourceRoutes } from "./http/auth-source-routes.ts";
import { registerTokenUsageRoute } from "./http/token-usage.ts";
import { registerRequestGuards } from "./http/request-guards.ts";
import { registerCopilotCredentialRoutes } from "./http/copilot-credentials.ts";
import { discoverCustomProviderModels, isCustomProviderMethod, loadCustomProvider } from "./custom-provider.ts";
import { registerPreferenceRoutes } from "./http/preferences.ts";
import { registerProjectPromptRoutes } from "./http/project-prompt.ts";
import { registerSettingsEffectiveRoutes } from "./http/settings-effective.ts";
import { registerSystemVersionRoutes } from "./http/system-version.ts";
import { registerSubstrateWorkers } from "./http/substrate-workers.ts";
import { createSystemVersionReader } from "./system-version.ts";
import { outputFilterResultOf } from "./review-task-payload.ts";
import type { ReviewViewProfileFiltered } from "@ci-agent/shared";
import type { GitLabReporter } from "./reporter.ts";
import { registerSkillRoutes } from "./http/skills-api.ts";
import type { SkillRegistry } from "./skills/registry.ts";
import type { SkillStore } from "./skills/store.ts";
import type { SkillResolver } from "./skills/resolver.ts";
import { registerCredentialTargetRoutes, type CredentialTargetsGitLab } from "./http/credential-targets.ts";

export interface ServerAppDependencies {
  config: AppConfig;
  store: TaskStore;
  queue: TaskQueueAdapter;
  runner: AgentRunner;
  nativeWorkers?: import("./runtime/substrate/worker-pool.ts").NativeWorkers;
  nativeCapacity?: import("./http/substrate-workers.ts").SubstrateCapacityControl;
  /** Trusted read-only publisher port. Omit until the backend supplies task-bound frames. */
  playwrightPreviewFrames?: PlaywrightPreviewFrameSource;
  nativePreviewFrames?(task: Task): PlaywrightPreviewFrameSource | undefined;
  hoverDiffPostgres?: Parameters<typeof moduleTaskConsoleHooks>[0]["hoverDiffPostgres"];
  dockerCredentialProbeOwner?: ReturnType<typeof import("./runtime/docker/credential-reservation.ts").createDockerCredentialProbeOwner>;
  /** Skill package registry; absent only when SKILL_REGISTRY_ENABLED=0. */
  skillRegistry?: SkillRegistry;
  /** Published skill versions; binding saves read pinned manifests from it, and the binding preview checks versions in it. */
  skillStore?: Pick<SkillStore, "readVersionManifest" | "versionPath" | "hasVersion">;
  /** Resolves bound skill packages for tasks; absent with the registry. */
  skillResolver?: Pick<SkillResolver, "resolve">;
  gitlabClient?: Partial<Pick<GitLabClient, "compareRefs" | "listPipelineJobsWithArtifacts" | "getPipelineTestReport">> & {
    getMergeRequest(projectId: number | string, mergeRequestIid: number): Promise<GitLabMergeRequestDetails>;
    getBranchHeadSha?(projectId: number | string, branch: string): Promise<string>;
    getMergeRequestNote?(...args: Parameters<GitLabClient["getMergeRequestNote"]>): Promise<GitLabMergeRequestNote>;
    listMergeRequestDiffVersions?(projectId: number, mergeRequestIid: number): Promise<GitLabMergeRequestDiffVersion[]>;
    listMergeRequestNotes?(projectId: number | string, mergeRequestIid: number): Promise<GitLabMergeRequestNote[]>;
    listMergeRequestDiscussions?(
      projectId: number | string,
      mergeRequestIid: number,
    ): Promise<GitLabMergeRequestDiscussion[]>;
    deleteMergeRequestNote?(request: {
      projectId: number | string;
      mergeRequestIid: number;
      noteId: number | string;
    }): Promise<void>;
    listPipelineJobs?(
      projectId: number | string,
      pipelineId: number | string,
      scope: "failed",
    ): Promise<GitLabPipelineJob[]>;
    getJobTrace?(projectId: number | string, jobId: number | string): Promise<string>;
    retryPipeline?(projectId: number | string, pipelineId: number | string): Promise<void>;
    createMergeRequestNote?(request: CreateNoteRequest): Promise<GitLabNote | void>;
    createIssueNote?(request: CreateIssueNoteRequest): Promise<GitLabNote | void>;
    getCurrentUser?(): Promise<GitLabUserDetails>;
    getCurrentTokenScopes?(): Promise<GitLabTokenScopes>;
    getUserByUsername?(username: string): Promise<GitLabUserDetails | undefined>;
    getProjectMemberAccessLevel?(projectId: number | string, userId: number): Promise<number>;
    getVersion?(): Promise<{ version: string; revision?: string }>;
    listRecentMergeRequests?(projectId: number | string, limit?: number): Promise<GitLabMergeRequestDetails[]>;
    /** project-profile-design §2.2.9: 「立即收集」 names the harvest task's project from it. */
    getProject?(projectId: number | string): Promise<GitLabProject>;
    listMergeRequestDiffs?(
      projectId: number | string,
      mergeRequestIid: number,
      options?: { maxPages?: number },
    ): Promise<{ items: GitLabMergeRequestDiff[]; truncated: boolean }>;
    updateMergeRequestReviewers?(request: {
      projectId: number | string;
      mergeRequestIid: number;
      reviewerIds: number[];
    }): Promise<GitLabMergeRequestDetails | undefined>;
  };
  statusReporter?: StatusReporter;
  personalTaskDelivery?: PersonalTaskDelivery;
  sessions?: SessionManager;
  plannotatorProxy?: LocalPlannotatorProxy;
  planQuestion?: PlanQuestion;
  planActors?: NativePlanActors;
  autoFixDecider?: MergeRequestAutoFixDecider;
  userAuth?: GitLabUserAuth;
  projectEnvironment?: ProjectEnvironment;
  projectTools?: ProjectTools;
  projectTestEgressDb?: ProjectTestEgressDb;
  testEgressReservedHosts?: readonly string[];
  testEgressCidrs?: readonly string[];
  testEgressProjectId?: number;
  /** Builds a GitLab client acting as the signed-in operator; overridable for tests. */
  gitlabUserClientFactory?: (accessToken: string) => ProjectConnectGitLab & Pick<CredentialTargetsGitLab, "listMemberGroups" | "getGroupMemberAll"> & Partial<Pick<GitLabClient, "getMergeRequest">>;
  /** Live default-agent selection; when absent the runner overview is read-only. */
  defaultAgentSelection?: DefaultAgentSelection;
  /**
   * Creation-time credential gate (#82 P2-2). Required: `createServerApp`
   * throws when it is absent, so a deployment can never silently degrade
   * into zero interception. Optional in the type only for that error path.
   */
  launchGate?: TaskLaunchGate;
  /**
   * Resolver cache shared with the launch gate, the worker gate and the owner
   * sweep. Handed to the credential routes so re-enabling a credential drops
   * the owner's cached verdicts immediately (#82 P2-11).
   */
  credentialCache?: OwnerCacheInvalidator;
  /**
   * Per-task proxy tokens (#82 P3-2). Shared with the worker so a token issued
   * at launch is resolvable by the proxy in the same process; when absent, one
   * is built from `store`.
   */
  proxyTaskTokens?: ProxyTaskTokenService;
  /**
   * The credential delivery (credential-delivery.ts, consolidation-plan-2026-11「1.6 的 MR 拆分」C4): the proxy's
   * token check and every revocation in the app go through it. index.ts hands in the one it built over the same
   * `proxyTaskTokens` (also used by sessions, C3); when absent, one is built over `proxyTaskTokens`.
   */
  credentialDelivery?: CredentialDelivery;
  codexGatewayHistory?: Pick<CodexGatewayHistory, "homeForTask" | "removeCredential">;
  /** Shared with the worker so tokens the git credential route serves are redacted before they leave. */
  actorTokenFeed?: ActorTokenFeed;
  /**
   * Copilot 链路的唯一 manager。`index.ts` 把同一个实例也交给闸门的路由探测：
   * per-credential 的 bearer 缓存与失效都挂在实例上，两份实例意味着探测换来的
   * bearer 暖不了代理的缓存，disconnect 也只清得掉一侧。省略则自建（测试与
   * 不接探测的装配路径）。
   */
  copilotAuth?: CopilotAuthManager;
  /**
   * consolidation-plan-2026-11 2.8 N1: the model-upstream fetch index.ts built (outbound-http.ts) for the Copilot proxy route and
   * a self-built Copilot manager, plus the proxy password the operator log redactor hides. Omitted: the global fetch, as before.
   */
  modelUpstream?: ModelUpstream;
  nativeCodexRefreshDb?: PrismaClient;
  substrateCodexModel?: ProviderAssemblyDeps["substrateCodexModel"];
  nativeSymbolProjects?: ReadonlySet<number> | undefined;
  nativeReviewScope?(task: SubstrateReviewScope): boolean;
  addonReviewBackend?(project: Task["project"]): "docker" | "substrate";
  isGlabActorLive?(taskId: string, actorUid: string): Promise<boolean>;
  substrateSessionIssuer?: string;
  observeQuota?: ProviderAssemblyDeps["observeQuota"];
  credentialVerification?: CredentialVerification;
  /** Explicit controlled-runtime assembly. Omitted by ordinary Compose and
   * legacy executions (the control routes are then not registered); watching
   * remains available independently. */
  cliControl?: Pick<CliControlDependencies, "store" | "available">;
  /** project-profile-design §2.2.8: shared with the worker; absent = built here from the app's own Copilot manager. */
  profileOutputFilter?: ReturnType<typeof createModuleOutputFilter>;
  /** Publishes 「这条不该被过滤」 restores; the GitLab reporter in production. */
  /** Supplied only when the queue worker owns the same private question runtime. */
  privateReviewQuestions?: CapabilityModuleAssemblyDeps["privateReviewQuestions"];
  restoredFindingReporter?: Pick<GitLabReporter, "publishRestoredFinding">;
  /**
   * The platform's ports for capability modules (module-ports.ts). index.ts builds one set for the whole
   * process and hands the same one to the worker's review hooks (M8a); without it (tests) the composition root's
   * registerCapabilityModules builds its own (modules/index.ts, consolidation-plan-2026-11「阶段一零散退出项」S4).
   */
  modulePorts?: ModulePorts;
  /**
   * The bot-identity GitLab client for the module ports registerCapabilityModules builds when `modulePorts` is not passed
   * (consolidation-plan-2026-11「P2 的 MR 拆分」P2-0). index.ts passes the production client (the same one its own
   * `modulePorts` was built with); tests pass a complete fake when a module calls `asBot`. Absent: `asBot` refuses.
   */
  gitlabBot?: ModuleGitLabClient;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Live interactive-login sessions (#82 P2-9); read by the fatal-error teardown. */
    interactiveLogin: InteractiveLoginManager;
    /** Replays parked webhooks (docs/operations/webhook-inbox.md); `index.ts` starts it once the listener is up. */
    webhookInbox: WebhookInboxReplayer;
  }
}

const SESSION_TERMINAL_PROTOCOLS: ReadonlySet<string> = new Set(["ci-agent-terminal.v1", "ci-agent-terminal.v2"]);

export async function createServerApp({
  config,
  store,
  queue,
  runner,
  dockerCredentialProbeOwner,
  nativeWorkers,
  nativeCapacity,
  playwrightPreviewFrames: suppliedPlaywrightPreviewFrames,
  nativePreviewFrames,
  hoverDiffPostgres,
  skillRegistry,
  skillStore,
  skillResolver,
  gitlabClient,
  statusReporter,
  personalTaskDelivery,
  sessions = new SessionManager(store, config, runner),
  plannotatorProxy,
  planQuestion,
  planActors,
  autoFixDecider = permissiveMergeRequestAutoFixDecider,
  userAuth = new GitLabUserAuth(config, store),
  projectEnvironment, projectTools, projectTestEgressDb, testEgressReservedHosts, testEgressCidrs, testEgressProjectId,
  gitlabUserClientFactory = (accessToken) => new GitLabClient({ baseUrl: config.gitlabUrl, token: accessToken, authType: "bearer" }),
  defaultAgentSelection,
  launchGate,
  credentialCache,
  proxyTaskTokens = createProxyTaskTokenService(store),
  credentialDelivery = createCopilotCredentialDelivery({ tokens: proxyTaskTokens, config }),
  codexGatewayHistory,
  copilotAuth: injectedCopilotAuth,
  modelUpstream,
  nativeCodexRefreshDb,
  substrateCodexModel,
  nativeSymbolProjects,
  nativeReviewScope,
  addonReviewBackend,
  isGlabActorLive,
  substrateSessionIssuer,
  observeQuota,
  credentialVerification: injectedCredentialVerification,
  actorTokenFeed,
  cliControl,
  profileOutputFilter: injectedOutputFilter,
  restoredFindingReporter,
  privateReviewQuestions,
  modulePorts: injectedModulePorts,
  gitlabBot,
}: ServerAppDependencies): Promise<FastifyInstance> {
  if (!launchGate) {
    // `preflightLaunch(undefined, ...)` admits unconditionally, so an assembly
    // path that forgets the gate turns a scoped deployment into one
    // that intercepts nothing while still reporting scoped credentials. That
    // is the single failure this rollout cannot tolerate, and it is only
    // detectable here — where the dependency is actually consumed.
    throw new Error(
      "Credential scope requires a credential launch gate, but none was provided to createServerApp",
    );
  }
  if (planActors && !userAuth.enabled) {
    throw new Error("Native Plannotator requires GitLab user OAuth");
  }
  const fastify = Fastify({ logger: true });
  if (personalTaskDelivery) {
    const stop = watchPersonalTasks(store, personalTaskDelivery);
    fastify.addHook("onClose", async () => { stop(); });
  }
  if (dockerCredentialProbeOwner) {
    const defaultErrorHandler = fastify.errorHandler;
    fastify.setErrorHandler((error, request, reply) => {
      if (error.code === "credential_in_use" || error.code === "probe_completion_unconfirmed") {
        return reply.code(error.code === "credential_in_use" ? 409 : 503).send({ error: error.message, code: error.code });
      }
      return defaultErrorHandler.call(fastify, error, request, reply);
    });
  }
  // The console must read the model choice through the same confluence a
  // launch uses, or it shows a value the next task will not get.
  const systemPreference = { store, logger: fastify.log };
  /**
   * Deployment facts every task response carries. `preferenceDisabled` answers
   * "would a configured project/group model have been injected at all": the
   * same gate a launch applies (`systemRowPreferred` for reading the rows).
   * Evaluated per request rather than once at
   * boot because the mirror can degrade mid-process, which flips the answer.
   */
  const taskApiOptions = (): TaskApiOptions => ({
    preferenceDisabled: !systemRowPreferred(systemPreference),
  });
  // Upstream provider plumbing, operator log redaction and the provider / gateway proxies
  // (http/provider-assembly.ts, consolidation-plan-2026-11「阶段一零散退出项」S3): before cors and every other route, as before.
  const { operatorLogRedactor, credentialEncryptionKey, copilotAuth } = await createProviderAssembly({
    fastify, config, store, userAuth, credentialDelivery, injectedCopilotAuth, modelUpstream, nativeCodexRefreshDb, substrateCodexModel, substrateSessionIssuer,
    ...(observeQuota ? { observeQuota } : {}),
  });
  // Automatic cancellations. The console also attributes the revocation to the operator in task-actions.ts.
  const REVOKE_PROXY_TASK_TOKENS: CancelTaskOptions = {
    revokeProxyTaskTokens: (id) => credentialDelivery.revoke({ taskId: id }).then(() => undefined),
  };
  if (userAuth.enabled && typeof sessions.setAuthorizationValidator === "function") {
    sessions.setAuthorizationValidator(async (gitlabUserId, projectId) =>
      await developerOAuthExpiry(userAuth, gitlabUserId, projectId) ?? false);
  }
  const dockerPlaywrightFrames = suppliedPlaywrightPreviewFrames ??
    (userAuth.enabled && config.playwrightBrowser ? createDockerPlaywrightPreviewFrames(config) : undefined);
  const nativeFrames = userAuth.enabled && nativePreviewFrames ? (task: Task) => {
    if (!isPinnedSubstrateReview(task) || task.agent !== "codex" || task.privateReviewQuestion) return;
    if (task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" && task.issue) return nativePreviewFrames(task);
    if (!task.mergeRequest || task.issue) return;
    const visual: Readonly<Record<string, unknown>> = visualReviewSnapshot(task);
    const model = providerResolvedFromTask(task);
    if (visual.substrateVisualVerification === "enabled" && visual.substrateVisualVerificationTrigger &&
        model?.actual === "custom" && model.gateway === "codex-native-oauth" && model.credentialId && model.model) {
      return nativePreviewFrames(task);
    }
  } : undefined;
  const hasPlaywrightPreview = Boolean(dockerPlaywrightFrames || nativeFrames);
  const framesForTask = (task: Task) => {
    if (!isDockerPreviewTask(task)) return undefined;
    return suppliedPlaywrightPreviewFrames ??
      (usesDockerPlaywright(config, task) ? dockerPlaywrightFrames : undefined);
  };
  const { hasProjectAccess, isSystemManager, taskForUser, filterByProjectAccess } = createRouteAccess({ userAuth, store, config });
  const taskProfileFiltered = async (request: FastifyRequest, task: Task): Promise<{ profileFiltered?: ReviewViewProfileFiltered }> => {
    const findings = outputFilterResultOf(task.payload)?.filteredFindings ?? [];
    if (findings.length === 0) return {};
    return { profileFiltered: { taskId: task.id, projectId: task.project.id, findings, canRestore: await hasProjectAccess(request, task.project.id, 40) } };
  };
  // CLI watch / control pairing (http/cli-pairing.ts, consolidation-plan-2026-11「阶段一零散退出项」S4). Called here on purpose:
  // its two onClose hooks (the pairing stores) must still be registered before cors and before the capability modules' hooks.
  const { cliAction, requireCliPairing, requireCliControlPairing } = createCliPairing(fastify, { config, store, userAuth, cliControl });
  await fastify.register(cors, {
    delegator: (request, callback) => callback(null, {
      origin: !hasPlaywrightPreview || !isPlaywrightPreviewPath(request.url),
    }),
  });
  // Confirm only subprotocols the server speaks, in the client's order. ws's
  // default echoes the client's first entry, which would let a client believe
  // an unknown protocol was accepted while it receives the legacy raw stream.
  await fastify.register(websocket, {
    options: {
      handleProtocols: (protocols: Set<string>) => [...protocols].find((protocol) => SESSION_TERMINAL_PROTOCOLS.has(protocol)) ?? false,
    },
  });
  // CLI pairing grants, poll secrets and watched logs must not be cached or
  // leak through a Referer, on every deployment.
  // 只读身份可发的 POST 由各模块的请求分类钩子决定（ports/module-hooks.ts，1.3 H6b-1）。
  registerRequestGuards(fastify, { userAuth, config, cliControl, isReaderPost: readerPostClassifier(moduleRequestHooks(Boolean(privateReviewQuestions)), fastify.log) });

  registerHealthRoute(fastify);
  registerProjectTestEgressRoutes(fastify, {
    db: projectTestEgressDb, userAuth, config, isSystemManager, reservedHosts: testEgressReservedHosts,
    cidrs: testEgressCidrs, ipProjectId: testEgressProjectId,
  });
  registerProjectEnvironmentRoutes(fastify, { environment: projectEnvironment, userAuth, store, gitlabUrl: config.gitlabUrl });
  if (projectTools) registerProjectToolRoutes(fastify, { projectTools, userAuth, gitlabUrl: config.gitlabUrl });
  if (userAuth.enabled) {
    registerGitCredentialRoute(fastify, {
      key: credentialEncryptionKey,
      getTask: (id) => store.getTask(id),
      authenticateUserId: (gitlabUserId) => userAuth.authenticateUserId(gitlabUserId),
      hasDeveloperAccess: (user, projectId) => userAuth.hasProjectAccess(user, projectId, DEVELOPER_ACCESS),
      hasWriteScope,
      ...(actorTokenFeed ? { onTokenServed: (gitlabUserId: number, token: string) => actorTokenFeed.publish(gitlabUserId, token) } : {}),
    });
  }
  registerGlabProxyRoutes(fastify, {
    gitlabUrl: config.gitlabUrl,
    gitlabToken: config.gitlabToken,
    key: deriveGlabProxyKey(config, credentialEncryptionKey),
    getTask: (id) => store.getTask(id),
    ...(userAuth.enabled ? { authenticateUserId: (gitlabUserId: number) => userAuth.authenticateUserId(gitlabUserId) } : {}),
    isSessionLive: async (taskId, sessionId) => {
      const current = await store.getSession(taskId);
      return current?.id === sessionId && current.status === "OPEN";
    },
    ...(isGlabActorLive ? { isActorLive: isGlabActorLive } : {}),
  });

  const nativeReviewEnabled = Boolean(nativeReviewScope && substrateCodexModel);
  registerGitLabLoginRoutes(fastify, { config, userAuth, sessions, skillRegistry, nativeReviewEnabled });

  registerPlanArchiveRoutes(fastify, {
    config, store, queue, gitlabClient, statusReporter, launchGate, userAuth, plannotatorProxy, planActors, planQuestion, hasProjectAccess,
  });

  // The capability modules' MR lifecycle hooks (ports/module-hooks.ts): close, head move and, since P2-6, merge
  // (the profile's change notice draft, created and queued through the module ports since phase 2 2.0 E2b-1; read when an MR merges).
  const lifecycleHooks = moduleLifecycleHooks({ store, config, tasks: () => modulePorts.tasks });
  registerGitLabWebhookRoute(fastify, {
    config, store, queue, runner, gitlabClient, statusReporter, skillResolver, sessions, autoFixDecider, launchGate,
    userAuth, gitlabUserClientFactory, nativeReviewScope,
    revokeProxyTaskTokens: REVOKE_PROXY_TASK_TOKENS, onLifecycleClosed: lifecycleClosedDispatcher(lifecycleHooks),
    onHeadMoved: headMovedDispatcher(lifecycleHooks), onMerged: mergedDispatcher(lifecycleHooks),
  });

  // 模块任务在控制台的展示与单独取消（ports/task-handler.ts 的 TaskConsoleHooks，consolidation-plan-2026-11「1.3 的 MR 拆分」H6）。
  // 平台侧接线在 http/module-console.ts，取消时由 task-actions.ts 传入当前操作员的撤销上下文。
  const {
    describeModuleChildTask, moduleParentTaskId, moduleParentRowFields, moduleRerunnable, moduleCancelRequiresSystemManager, cancelModuleTaskOnly,
  } = createModuleConsole({
    taskConsole: createTaskConsoleRegistry(moduleTaskConsoleHooks({ store, config, hoverDiffPostgres })),
    ports: () => modulePorts,
  });

  registerTaskListRoutes(fastify, {
    browserArtifactRoot: config.browserArtifactRoot,
    store, userAuth, hasProjectAccess, isSystemManager, taskForUser, taskApiOptions,
    moduleParentTaskId, moduleParentRowFields, describeModuleChildTask,
  });

  registerTokenUsageRoute(fastify, { store, userAuth, filterByProjectAccess });

  registerGitLabProjectConnectRoutes(fastify, { config, store, userAuth, gitlabClient, gitlabUserClientFactory });

  // ---- Unified auth sources (D1) ----------------------------------------
  //
  // One resource over the native credential store + the provider selection.
  // The legacy write routes it replaced (agent-auth, providers/selection,
  // auth-sources/:agent/model, runners/default) were removed in the
  // consolidation phase; the default agent and models are written through
  // PUT /api/preferences/system.

  // Agent auth managers and the system layer's credential routes (http/system-credential-routing.ts, consolidation-plan-2026-11「阶段一零散退出项」S2):
  // shared by the runner and version routes, the auth source routes and the settings-effective route.
  const { isAgentAuthManager, resolveSystemCredentialRoute, systemCredentialRoutes } = createSystemCredentialRouting({ config, store, userAuth, launchGate });

  registerRunnerRoutes(fastify, { config, store, defaultAgentSelection, filterByProjectAccess, isAgentAuthManager, nativeReviewEnabled });
  // 系统设置 · 版本信息 (consolidation-plan-2026-11 exception, 内核 · 设置): same managers as above.
  registerSystemVersionRoutes(fastify, {
    isManager: isAgentAuthManager,
    read: createSystemVersionReader({ config, store, runner, ...(gitlabClient ? { gitlab: gitlabClient } : {}), log: (message) => fastify.log.warn(message) }),
  });
  registerSubstrateWorkers(fastify, { isSystemManager, hasProjectAccess }, nativeWorkers, {
    store, gitlabUrl: config.gitlabUrl,
    cancel: (id, owner) => cancelTaskIfActive(id, store, "Stopped by Substrate administrator",
      queue, statusReporter, undefined, REVOKE_PROXY_TASK_TOKENS, owner),
    ...(nativeCapacity ? { capacity: nativeCapacity } : {}),
  });

  const { interactiveLogin, verifyCredentialById, runNativeProbe } = injectedCredentialVerification ?? createCredentialVerification({
    config, store, runner, copilotAuth, credentialEncryptionKey, dockerCredentialProbeOwner,
  });
  registerCredentialVerifyRoutes(fastify, { store, userAuth, interactiveLogin, verifyCredentialById });

  registerAuthSourceRoutes(fastify, {
    config, store, userAuth, copilotAuth, systemPreference, isAgentAuthManager,
    resolveSystemCredentialRoute, systemCredentialRoutes, verifyCredentialById, runNativeProbe,
  });

  registerApprovalRoutes(fastify, { config, store, plannotatorProxy, hasProjectAccess, filterByProjectAccess, taskApiOptions });

  registerTaskDetailRoutes(fastify, {
    config, store, sessions,
    moduleCancelPermission: (task, request) =>
      userAuth.enabled && moduleCancelRequiresSystemManager(task) ? isSystemManager(request) : undefined,
    playwrightPreviewEnabled: Boolean(dockerPlaywrightFrames), nativeFrames, taskForUser, hasProjectAccess, taskApiOptions, operatorLogRedactor, taskProfileFiltered,
    readSubagentThreads: createCodexTaskSubagentReader(async task => {
      const route = providerResolvedFromTask(task);
      return route?.gateway && route.credentialId
        ? codexGatewayHistory?.homeForTask(route.credentialId, task.id).catch(() => undefined)
        : codexHistoryDirForTask(config, task);
    }),
  });
  if (hasPlaywrightPreview) {
    registerPlaywrightPreviewRoutes(fastify, { config, store, framesForTask, reviewTaskForUser: taskForUser,
      ...(nativeFrames && { native: { framesForTask: nativeFrames, taskForUser } }) });
  }

  registerCliRoutes(fastify, {
    store, userAuth, cliControl, operatorLogRedactor, taskForUser, cliAction, requireCliPairing, requireCliControlPairing,
  });

  registerTaskActionRoutes(fastify, {
    nativeReviewScope, config, store, queue, runner, gitlabClient, statusReporter, sessions, launchGate, userAuth, taskForUser,
    credentialDelivery, cancelModuleTaskOnly, moduleRerunnable, moduleCancelRequiresSystemManager,
  });

  registerTaskSessionRoutes(fastify, { store, userAuth, sessions, gitlabUserClientFactory, taskForUser });

  if (skillRegistry) {
    registerSkillRoutes(fastify, {
      registry: skillRegistry,
      store,
      config,
      userAuth,
      projectPath: async (user, projectId) => (await gitlabUserClientFactory(user.accessToken).getProject(projectId)).path_with_namespace,
      ...(skillStore ? { skillStore } : {}),
    });
  }
  // 解绑 / 删除后仍挂着该凭证目录的 retained 容器必须停掉。
  const credentialContainers = createCredentialContainerInvalidator({
    store,
    runner,
    cancelActiveTasks: (projectId, mergeRequestIid, generation) =>
      cancelActiveMergeRequestTasks(projectId, mergeRequestIid, generation, store, queue, statusReporter, runner, REQUEST_PATH_WRITEBACK),
    logger: fastify.log,
  });
  registerCredentialBindingRoutes(fastify, {
    store,
    config,
    userAuth,
    gitlabUserClientFactory,
    copilotCatalog: (credentialId, options) => copilotAuth.listModelsForCredential(credentialId, options),
    customProviderCatalog: async (credentialId) => {
      const provider = await loadCustomProvider(store, credentialId, credentialEncryptionKey);
      return discoverCustomProviderModels(provider.method, provider.secret);
    },
    ...(launchGate?.resolveTargetCredential
      ? { resolveTargetCredential: launchGate.resolveTargetCredential }
      : {}),
    // 先作废令牌再动容器：反过来会留下一个「容器已停但令牌仍有效」的窗口。
    onCredentialBindingRemoved: async ({ credentialId, actor, projectId }) => {
      await revokeConsoleTaskTokens(credentialDelivery, store, { credentialId }, { actor, projectId }).catch(() => {
        fastify.log.warn({ credentialId }, "Proxy task token revocation failed");
      });
      await credentialContainers.invalidate({ credentialId, trigger: "unbind" });
    },
  });
  registerCredentialRoutes(fastify, {
    store,
    config,
    userAuth,
    filterByProjectAccess,
    copilot: copilotAuth,
    credentialContainers,
    interactiveLogin,
    proxyTokens: credentialDelivery,
    ...(codexGatewayHistory ? {
      removeCodexGatewayHistory: (id) => codexGatewayHistory.removeCredential(id),
    } : {}),
    ...(credentialCache ? { credentialCache } : {}),
  });
  registerCopilotCredentialRoutes(fastify, { store, config, userAuth, copilot: copilotAuth });
  registerProjectPromptRoutes(fastify, { store, userAuth });
  registerSettingsEffectiveRoutes(fastify, {
    store,
    config,
    userAuth,
    addonReviewBackend,
    moduleSettings: moduleEffectiveSettings({ store, config }),
    ...(launchGate?.resolveScopeCredential ? { resolveScopeCredential: launchGate.resolveScopeCredential } : {}),
    projectPath: async (user, projectId, signal) => (await gitlabUserClientFactory(user.accessToken).getProject(projectId, signal)).path_with_namespace,
  });
  // The output filter shared by the profile module's routes; index.ts hands in the one the worker uses too.
  const outputFilter = injectedOutputFilter ?? createModuleOutputFilter({
    store,
    gitlabUrl: config.gitlabUrl,
    publicBaseUrl: config.publicBaseUrl,
    // The module ports below (one set for every module); read only when a credential is chosen, after they exist.
    ports: () => modulePorts,
  });
  registerPreferenceRoutes(fastify, {
    store,
    config,
    userAuth,
    ...(defaultAgentSelection ? { defaultAgentSelection } : {}),
    providerInput: () => providerConfigInput(config),
    ...(launchGate?.resolveScopeCredential ? { resolveScopeCredential: launchGate.resolveScopeCredential } : {}),
    systemOpencodeModelMapped: async () => {
      const route = (await systemCredentialRoutes()).opencode;
      return Boolean(route && isCustomProviderMethod(route.method) && route.model);
    },
  });
  registerCredentialTargetRoutes(fastify, { userAuth, gitlabUserClientFactory, store });
  // Capability modules: ports and module registration in the composition root (modules/index.ts registerCapabilityModules,
  // consolidation-plan-2026-11「阶段一零散退出项」S4), still last, so their onClose hooks follow the CLI pairing ones.
  const modulePorts = registerCapabilityModules(fastify, {
    injectedModulePorts, store, config, userAuth, queue, gitlabBot, copilotAuth, hasProjectAccess, gitlabClient, outputFilter, restoredFindingReporter,
    credentialEncryptionKey,
    nativeSymbolProjects,
    ...(privateReviewQuestions ? { privateReviewQuestions } : {}),
  });

  return fastify;
}
