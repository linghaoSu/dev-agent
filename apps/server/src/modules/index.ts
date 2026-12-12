/**
 * 组合根（consolidation-plan-2026-11 §2.3，阶段一 1.2 M6d）：唯一列出能力模块的地方。
 * 模块的设置登记不经这里，另经设置组合根 modules/settings-entries.ts（那里写了为什么分开）。
 * app.ts 经这里构造依赖、注册各模块的路由、启动各模块的后台工作，再把模块的钩子注入内核路由；
 * 任务列表与任务动作对审查视图任务的展示与取消经 moduleTaskConsoleHooks()（1.3 H6），任务列表的父子归组、父行摘要与重跑排除也经它（H6b-2）。
 *
 * M7c 起按 ports/capability-module.ts 的 CapabilityModule 列出模块，registerCapabilityModules 用 module-ports.ts 的 createModulePorts 构造一份端口（S4 前在 app.ts），
 * 交给每个模块的 registerRoutes 与 start。设置的读侧（effectiveSettings）仍在这里另行导出，
 * 等阶段一 1.5 的设置读侧接口定下来再收进 CapabilityModule（替换 SettingsReadPort.effective）。
 * 画像模块（P2-5 起）在 capabilityModules 里排在审查视图之后；它的调度器与启动对账仍经 startModuleSchedulers、
 * interruptModuleBackfills 由 index.ts 在原来的时机调用。
 */
import type { NativeHoverProtocol, NativeViewHoverPort } from "../ports/review-view-hover.ts";
import { parseSubstrateViewHoverInput, parseSubstrateViewHoverResult, supportsGoHover, supportsNativeVueWorkspace } from "./review-view/hover-workload-contract.ts";
import type { ModuleSettingsResolver } from "../http/settings-effective.ts";
import { reviewViewEffectiveSettings, type ReviewViewSettingsRoutesDeps } from "./review-view/http/settings.ts";
import { createReviewViewModule, type ReviewViewModuleDeps } from "./review-view/index.ts";
import { createProjectProfileModule, type ProjectProfileModuleDeps } from "./project-profile/index.ts";
import { changeNoticeTaskHandler } from "./project-profile/change-notice-task.ts";
import { reviewViewCompareTaskHandler } from "./review-view/compare-agent-task.ts";
import { reviewViewTaskHandler, type ReviewViewTaskDeps } from "./review-view/view-agent-task.ts";
import { profileHarvestTaskHandler, type ProfileHarvestTaskDeps } from "./project-profile/harvest-agent-task.ts";
import { profileLifecycleHooks, type ProfileLifecycleDeps } from "./project-profile/lifecycle-hooks.ts";
import { profileConsoleHooks } from "./project-profile/console.ts";
import { profilePromptContextProvider, type ProfilePromptContextDeps } from "./project-profile/prompt-context.ts";
import { profileWritebackHooks, type ProfileWritebackHookDeps } from "./project-profile/writeback-hooks.ts";
import { dependencyScanLaneHandler } from "./project-profile/dependency-scan-lane.ts";
import { dependencyScanGitLab, profileDependencyScanRunner, type ProfileDependencyScanDeps, type ProjectGoScanPort } from "./project-profile/dependency-scan-runner.ts";
import { startProfileDependencyScheduler } from "./project-profile/dependency-task.ts";
import { interruptProfileBackfills } from "./project-profile/backfill.ts";
import { startProfileHarvestScheduler } from "./project-profile/harvest-scheduler.ts";
import { ProfileOutputFilterService, type ProfileOutputFilterDeps } from "./project-profile/output-filter.ts";
import { exportChangeSetForTask, interfaceChangeImpactProvider } from "./project-profile/export-impact.ts";
import { reviewViewCodeImpact } from "./review-view/code-impact.ts";
import { gitArchive } from "../git-archive.ts";
import { reviewViewHoverConfig, type AppConfig } from "../config.ts";
import type { FastifyInstance } from "fastify";
import { createModulePorts, type ModulePortsDeps } from "../module-ports.ts";
import { hoverRootStorageArea } from "../storage-area.ts";
import { fileReviewViewHoverDiffStore } from "./review-view/hover-diff-store.ts";
import { postgresReviewViewHoverDiffStore, type PostgresReviewViewHoverDiffStore } from "./review-view/hover-diff-postgres.ts";
import type { PromptContribution, ReviewContextPort } from "../ports/review-context.ts";
import {
  resumeReviewViewHover,
  reviewViewHoverLaneHandler,
  removeHoverHandoff,
  type ReviewViewHoverLaneDeps,
  type NativeViewDiffPort,
} from "./review-view/hover-lane.ts";
import { hasActiveReviewViewHoverTask } from "./review-view/hover-task.ts";
import {
  reviewViewRetentionRules,
  startReviewViewStartupCleanup,
  type ReviewViewRetentionDeps,
  type ReviewViewStartupCleanupDeps,
} from "./review-view/maintenance.ts";
import type { CapabilityModule, ModulePorts } from "../ports/capability-module.ts";
import type { ReviewLifecycleHooks } from "../ports/review-lifecycle.ts";
import { reviewViewLifecycleHooks, type ReviewViewLifecycleDeps } from "./review-view/lifecycle-hooks.ts";
import type { RetentionRule } from "../ports/settings-retention.ts";
import type { TaskEnqueuePort } from "../ports/task-enqueue.ts";
import type { TaskConsoleHooks, TaskHandler } from "../ports/task-handler.ts";
import type { ModuleLifecycleHooks, ModuleRequestHooks } from "../ports/module-hooks.ts";
import type { TaskStore } from "../store.ts";
import { closeReviewViewsOfLifecycle, isReviewViewReaderPost } from "./review-view/http/views.ts";
import { isReviewViewQuestionReaderPost } from "./review-view/http/questions.ts";
import { preemptStaleReviewViews } from "./review-view/task.ts";
import { reviewViewConsoleHooks, type ReviewViewConsoleDeps } from "./review-view/console.ts";

import { SubstrateMixedViewHover } from "./review-view/view-hover-mixed.ts";

export const moduleNativeHoverProtocol: NativeHoverProtocol = {
  composeMixed: lanes => new SubstrateMixedViewHover(lanes),
  parseInput: (value, origin) => parseSubstrateViewHoverInput(value, origin)
    ?? parseSubstrateViewHoverInput(value, origin, supportsGoHover)
    ?? parseSubstrateViewHoverInput(value, origin, supportsNativeVueWorkspace),
  parseResult: parseSubstrateViewHoverResult,
};

export { composePrivateReviewQuestions as modulePrivateReviewQuestions } from "./review-view/private-question-composition.ts";

export interface CapabilityModuleDeps {
  /** 端口之外、模块仍按现状拿的依赖；端口由 registerCapabilityModules 用 createModulePorts 构造后交给 registerRoutes / start。 */
  reviewView: ReviewViewModuleDeps;
  /** 项目画像（P2-5）：画像页、依赖页、依赖画像页的路由。 */
  projectProfile: ProjectProfileModuleDeps;
}

/**
 * 各模块的请求分类钩子（ports/module-hooks.ts，1.3 H6b-1）：审查视图的「读者 POST」。app.ts 合成后注入请求守卫。
 * 取代原来对 isReviewViewReaderPost 的再导出（debt-list D-16）；组合根只导出模块工厂与汇总函数，不再导出模块内部函数。
 */
export function moduleRequestHooks(privateReviewQuestions = false): ModuleRequestHooks[] {
  return [{ isReaderPost: isReviewViewReaderPost },
    ...(privateReviewQuestions ? [{ isReaderPost: isReviewViewQuestionReaderPost }] : [])];
}

/**
 * 各模块在 MR 生命周期关闭、合并与 head 前移时的收尾（ports/module-hooks.ts，1.3 H6b-1 / H8，P2-6）：审查视图把该代次未完成的视图转只读，
 * head 前移时取消旧 head 上仍在生成的视图；画像在合并时起草变更须知。
 * app.ts 合成后注入 webhook 路由；index.ts 另交 worker（1.2 M8c-1：认领评审 / 修复时与机器人推送后调 onHeadMoved）。
 * 取代原来对 closeReviewViewsOfLifecycle 的再导出（debt-list D-16）。
 */
/** Hooks of both modules: the composition root keeps the whole store (B 系列「组装点不收窄」); each module's hook takes its own part. */
export type ModuleLifecycleDeps = Omit<ProfileLifecycleDeps, "store"> & { store: TaskStore };

export function moduleLifecycleHooks(deps: ModuleLifecycleDeps): ModuleLifecycleHooks[] {
  return [
    {
      onLifecycleClosed: (lifecycle, log) => closeReviewViewsOfLifecycle(deps.store, lifecycle, log),
      // review-view-design §16.7: views still generating on an older head are cancelled when a push moves the head (1.3 H8).
      onHeadMoved: async (mergeRequest, stopRunner) => { await preemptStaleReviewViews(deps.store, mergeRequest, stopRunner); },
    },
    // project-profile-design §2.5.8: a merged MR's change notice draft (P2-6).
    profileLifecycleHooks(deps),
  ];
}

/** 按注册顺序列出所有能力模块。 */
export function capabilityModules(deps: CapabilityModuleDeps): CapabilityModule[] {
  return [createReviewViewModule(deps.reviewView), createProjectProfileModule(deps.projectProfile)];
}

/** app.ts 交来的装配依赖（consolidation-plan-2026-11「阶段一零散退出项」S4）：原 createServerApp 里这段用到的变量，原样传入。 */
export interface CapabilityModuleAssemblyDeps {
  /** 生产由 index.ts 构造好交来；没有时（用例）这里按下面的依赖新建一份。 */
  injectedModulePorts: ModulePorts | undefined;
  store: TaskStore;
  config: AppConfig;
  userAuth: ReviewViewModuleDeps["userAuth"];
  queue: { enqueue: (taskId: string) => Promise<void> };
  gitlabBot: ModulePortsDeps["gitlabBot"];
  /** Copilot manager：输出侧过滤的 embedding 调用经模型凭证端口用它（1.6 C5b），只按凭证 id 调用（1.5 R2 起不再回落部署级连接）。 */
  copilotAuth: NonNullable<ModulePortsDeps["copilot"]>;
  /** 凭证加密密钥（1.6 C5b），与 copilotAuth 一起交给模型凭证端口。 */
  credentialEncryptionKey: ModulePortsDeps["encryptionKey"];
  hasProjectAccess: ReviewViewModuleDeps["hasProjectAccess"];
  nativeSymbolProjects?: ReadonlySet<number> | undefined;
  privateReviewQuestions?: ReviewViewModuleDeps["privateQuestions"];
  gitlabClient: { getMergeRequest: (projectId: number, iid: number) => ReturnType<NonNullable<ReviewViewModuleDeps["getMergeRequest"]>> } | undefined;
  outputFilter: ProjectProfileModuleDeps["outputFilter"];
  restoredFindingReporter: ProjectProfileModuleDeps["reporter"];
}

/**
 * 构造（或沿用注入的）平台端口，再按注册顺序让每个能力模块注册路由、启动后台工作，关闭时停掉。
 * 原在 app.ts 的 createServerApp 末尾，逐字搬来；app.ts 仍在最后调用，模块的 onClose 钩子排在 CLI 配对的两个之后。
 * 返回这份端口：app.ts 里控制台与任务路由的 `ports: () => modulePorts` 惰性读取它。
 */
export function registerCapabilityModules(
  fastify: FastifyInstance,
  {
    injectedModulePorts, store, config, userAuth, queue, gitlabBot, copilotAuth, credentialEncryptionKey, hasProjectAccess, gitlabClient, outputFilter, restoredFindingReporter, privateReviewQuestions, nativeSymbolProjects,
  }: CapabilityModuleAssemblyDeps,
): ModulePorts {
  // Capability modules (modules/index.ts): one set of platform ports (module-ports.ts) for all of them;
  // each registers its routes, then starts its background work, stopped on close.
  const modulePorts = injectedModulePorts ?? createModulePorts({
    store,
    config,
    userAuth,
    enqueue: (taskId) => queue.enqueue(taskId),
    // Handed in explicitly (P2-0); no longer guessed from `gitlabClient` being a GitLabClient instance.
    ...(gitlabBot ? { gitlabBot } : {}),
    // The output filter's embedding calls run through the model credential port with this manager and key (1.6 C5b).
    copilot: copilotAuth,
    ...(credentialEncryptionKey ? { encryptionKey: credentialEncryptionKey } : {}),
    log: (message) => fastify.log.info(message),
  });
  for (const capability of capabilityModules({
    reviewView: {
      nativeSymbolProjects,
      store,
      config,
      userAuth,
      hasProjectAccess,
      ...(privateReviewQuestions ? { privateQuestions: privateReviewQuestions } : {}),
      ...(gitlabClient?.getMergeRequest
        ? { getMergeRequest: (projectId: number, iid: number) => gitlabClient.getMergeRequest(projectId, iid) }
        : {}),
    },
    // The profile page, dependency page and 依赖画像 page (P2-5; registered here before, now by the module over the ports).
    projectProfile: {
      store,
      config,
      userAuth,
      outputFilter,
      ...(restoredFindingReporter ? { reporter: restoredFindingReporter } : {}),
    },
  })) {
    capability.registerRoutes?.(fastify, modulePorts);
    const stop = capability.start?.(modulePorts);
    if (stop) fastify.addHook("onClose", async () => stop());
  }
  return modulePorts;
}

/**
 * 各模块的评审结果输入钩子（ports/review-lifecycle.ts，M8a），按注册顺序；index.ts 连同端口交给 worker。
 * 画像排在审查视图之后（P3-1），写回前拿得到审查视图给的入口链接与片段查询：输出侧过滤与上游影响行。
 * 写回后画像记引用次数（P3-2），排在审查视图的写回后钩子之后。
 */
export function moduleReviewLifecycleHooks(
  deps: ReviewViewLifecycleDeps & { store: ProfileWritebackHookDeps["store"]; profileOutputFilter: ProfileWritebackHookDeps["outputFilter"] },
): ReviewLifecycleHooks[] {
  return [
    reviewViewLifecycleHooks(deps),
    profileWritebackHooks({ store: deps.store, config: deps.config, outputFilter: deps.profileOutputFilter }),
  ];
}

export function moduleReviewViewHoverDiffStore(db: Parameters<typeof postgresReviewViewHoverDiffStore>[0]) {
  return postgresReviewViewHoverDiffStore(db);
}

/**
 * 模块任务处理器从平台拿的依赖，只此一份（阶段一退出补做 X2）：index.ts 交平台件，各处理器的依赖由下面的
 * moduleTaskHandlers 从这里拼出。新增一个模块处理器只改本文件；只有它要一种平台还没交出来的平台件时，才动 index.ts。
 * 带 `()` 的项在调用时才取：生产上 reviewContext、画像的 GitLab 读取与输出侧过滤都在注册表之后才建，测试替身也是运行时才给。
 */
export interface ModuleTaskHandlerDeps {
  store: TaskStore;
  hoverDiffPostgres?: PostgresReviewViewHoverDiffStore | undefined;
  config: AppConfig;
  axProjectReferences?: boolean;
  /** project-profile-design §2.5.3：符号扫描检出消费方默认分支的快照（P2 待定 4：不是端口）。 */
  prepareDefaultBranchCheckout: ProfileDependencyScanDeps["prepareCheckout"];
  projectGoScan?: ProjectGoScanPort;
  nativeViewDiff?: NativeViewDiffPort;
  nativeViewHover?: NativeViewHoverPort;
  /** 依赖扫描的告警日志（生产上是 app.log.warn）。 */
  log: (message: string) => void;
  /** 机器人 GitLab 客户端（审查视图生成读 MR、关联 issue、diffs）。 */
  gitlabClient: ReviewViewTaskDeps["gitlabClient"];
  /** 任务入队（审查视图生成排悬停任务）。 */
  enqueueTask: () => ((taskId: string) => Promise<void>) | undefined;
  /** 模块任务入队端口（画像回填排下一批时建任务并入队，阶段二 2.0 E2b-1）。任务运行时才读。 */
  tasks: () => TaskEnqueuePort | undefined;
  /** 评审上下文的接口变化影响（画像实现，审查视图生成用）。 */
  interfaceChangeImpact?: ReviewViewTaskDeps["interfaceChangeImpact"];
  /** 画像收集的 GitLab 读取。 */
  harvestGitLab: ProfileHarvestTaskDeps["gitlab"];
  /** project-profile-design §2.2.8：输出侧过滤。 */
  profileOutputFilter?: ProfileHarvestTaskDeps["outputFilter"];
  /** 只给用例的替身：悬停计算（悬停通道与视图生成共用）、依赖预热。生产上不给。 */
  testHooks?: {
    computeHover?: ReviewViewHoverLaneDeps["computeHover"];
    prewarmHover?: ReviewViewHoverLaneDeps["prewarmHover"];
  };
}

/**
 * 各模块的任务处理器（ports/task-handler.ts，consolidation-plan-2026-11「1.3 的 MR 拆分」H1），交给 index.ts 建注册表。
 * H2 起画像的依赖扫描，M8b 起审查视图的悬停通道，H5a 起画像的变更须知（第一个 agent 处理器），H5b 起画像收集，1.2 M8c-2 起审查视图对比解释，
 * 1.2 M8d-3 起审查视图生成；至此全部模块触发类型都由处理器认领。阶段一退出补做 X2 起各处理器的依赖在这里拼，index.ts 只交一份。
 */
export function moduleTaskHandlers(deps: ModuleTaskHandlerDeps): TaskHandler[] {
  const { store, config, testHooks, axProjectReferences = false } = deps;
  const hover = reviewViewHoverConfig(config);
  const hoverDiffs = hover ? fileReviewViewHoverDiffStore(hoverRootStorageArea(hover).dataRoot("diffs"), deps.hoverDiffPostgres) : undefined;
  return [
    dependencyScanLaneHandler({
      runDependencyScan: profileDependencyScanRunner({
        store, config, prepareCheckout: deps.prepareDefaultBranchCheckout, log: deps.log, exportTree: gitArchive,
        ...(deps.projectGoScan ? { goScan: deps.projectGoScan } : {}),
      }),
      ...(deps.projectGoScan ? { watchCancellation: (task) => deps.projectGoScan!.supports(task) } : {}),
    }),
    reviewViewHoverLaneHandler({
      store,
      config,
      hoverDiffs,
      ...(deps.nativeViewDiff ? { nativeViewDiff: deps.nativeViewDiff } : {}),
      ...(deps.nativeViewHover ? { nativeViewHover: deps.nativeViewHover } : {}),
      ...(testHooks?.computeHover ? { computeHover: testHooks.computeHover } : {}),
      ...(testHooks?.prewarmHover ? { prewarmHover: testHooks.prewarmHover } : {}),
    }),
    changeNoticeTaskHandler({ store, config, axProjectReferences }),
    profileHarvestTaskHandler({
      store,
      config,
      axProjectReferences,
      gitlab: deps.harvestGitLab,
      ...(deps.profileOutputFilter ? { outputFilter: deps.profileOutputFilter } : {}),
      tasks: deps.tasks,
    }),
    reviewViewCompareTaskHandler({ store, config }),
    reviewViewTaskHandler({
      ...(deps.nativeViewHover ? { nativeViewHover: deps.nativeViewHover } : {}),
      store,
      config,
      hoverDiffs,
      gitlabClient: deps.gitlabClient,
      enqueueTask: deps.enqueueTask,
      ...(testHooks?.computeHover ? { computeHover: testHooks.computeHover } : {}),
      ...(deps.interfaceChangeImpact ? { interfaceChangeImpact: deps.interfaceChangeImpact } : {}),
    }),
  ];
}

/**
 * 各模块任务在控制台的展示与单独取消（ports/task-handler.ts 的 TaskConsoleHooks，1.3 H6），交给 app.ts 建控制台钩子表，
 * 由任务列表（子任务行）与任务动作（取消）按触发类型查。
 */
export function moduleTaskConsoleHooks(deps: ReviewViewConsoleDeps & { config?: AppConfig; hoverDiffPostgres?: PostgresReviewViewHoverDiffStore | undefined }): TaskConsoleHooks[] {
  const hover = deps.config && reviewViewHoverConfig(deps.config);
  const handoffs = hover && fileReviewViewHoverDiffStore(hoverRootStorageArea(hover).dataRoot("diffs"), deps.hoverDiffPostgres);
  return [reviewViewConsoleHooks({ ...deps,
    settleCancelledHover: handoffs ? async task => { await removeHoverHandoff(deps.store, handoffs, task); } : deps.settleCancelledHover,
  }), profileConsoleHooks()];
}

/**
 * 各模块的保留规则（ports/settings-retention.ts），交给内核的保留清扫在每轮最后执行（M7d）。
 * 总是交出全部规则；规则是否需要本地 runner 由各模块自己看 hasLocalRunner 决定，不在 index.ts 整体挡掉。
 */
export function moduleRetentionRules(deps: ReviewViewRetentionDeps & { hoverDiffPostgres?: PostgresReviewViewHoverDiffStore }): RetentionRule[] {
  return [...reviewViewRetentionRules(deps), ...(deps.hoverDiffPostgres ? [deps.hoverDiffPostgres.retention] : [])];
}

/**
 * 各模块在 listen 之后要做一次的启动清理，不等待（M7d）。index.ts 在原来的位置调用，时机不变。
 * 悬停行的恢复与「是否还有任务」查询由审查视图的悬停通道自己做（M8b 起不再经 worker），建任务与入队经端口。
 */
export function startModuleStartupCleanup(deps: {
  reviewView: Omit<ReviewViewStartupCleanupDeps, "store" | "resume" | "hasActiveTask"> & Pick<ReviewViewHoverLaneDeps, "store" | "config">;
  ports: Pick<ModulePorts, "tasks">;
}): void {
  const { config, ...cleanup } = deps.reviewView;
  startReviewViewStartupCleanup({
    ...cleanup,
    resume: (view) => resumeReviewViewHover({ store: cleanup.store, config }, deps.ports, view),
    hasActiveTask: (view) => hasActiveReviewViewHoverTask(cleanup.store, view),
  });
}

/** GET /api/projects/:projectId/settings/effective 里各模块的设置，顺序与 capabilityModules 一致。 */
export function moduleEffectiveSettings(deps: Pick<ReviewViewSettingsRoutesDeps, "store" | "config">): ModuleSettingsResolver[] {
  return [reviewViewEffectiveSettings(deps)];
}

/**
 * 评审上下文端口里模块给的两个提供方（consolidation-plan-2026-11「P2 的 MR 拆分」P2-3），index.ts 交给 worker：
 * 代码影响由审查视图（读它的代码索引，悬停类型没开时没有），接口变化影响由画像（读依赖扫描的变化集）。
 * 画像接成 CapabilityModule（P2-5）之后改由各模块的 reviewContext 字段声明，这里只做汇总。
 */
export function moduleReviewContext(
  deps: ModuleReviewPromptContextDeps & { config: Pick<AppConfig, "reviewViewHover"> },
  ports: ModulePorts,
): Pick<ReviewContextPort, "codeImpact" | "interfaceChangeImpact" | "promptContext"> {
  const codeImpact = reviewViewCodeImpact(deps.config, ports);
  return {
    interfaceChangeImpact: interfaceChangeImpactProvider(deps.store),
    ...(codeImpact ? { codeImpact } : {}),
    promptContext: moduleReviewPromptContext(deps, ports),
  };
}

/** 各模块提示词片段要的依赖（P3-3）：画像的规则、上游影响块与上游须知。 */
export interface ModuleReviewPromptContextDeps {
  store: TaskStore;
  config: Pick<AppConfig, "profileNoticeTokenBudget" | "profileDependency">;
  /** worker 原来读 MR diffs 用的 GitLab 客户端（index.ts 交机器人客户端），调用时取。 */
  gitlab: ProfilePromptContextDeps["gitlab"];
  log: (message: string) => void;
}

/**
 * 评审上下文端口的提示词片段（ports/review-context.ts 的 promptContext，consolidation-plan-2026-11「1.2 的 MR 拆分」P3-3）：
 * 按注册顺序依次汇总各模块的 PromptContextProvider，今天只有画像。接口变化检测与原来交给 worker 的是同一个装配
 * （用依赖扫描同一个限速客户端，project-profile-design §2.5.4）。提供方自己记日志并吞掉错误；万一抛出，这一家按没有片段处理。
 */
export function moduleReviewPromptContext(deps: ModuleReviewPromptContextDeps, ports: ModulePorts): ReviewContextPort["promptContext"] {
  const providers = [
    profilePromptContextProvider({
      store: deps.store,
      config: deps.config,
      gitlab: deps.gitlab,
      exportImpact: (task) =>
        exportChangeSetForTask({ store: deps.store, gitlab: dependencyScanGitLab(deps.config, ports), log: deps.log }, task),
    }),
  ];
  return async (request) => {
    const contributions: PromptContribution[] = [];
    for (const provider of providers) {
      contributions.push(...await provider.promptContext(request, ports).catch(() => []));
    }
    return contributions;
  };
}

/**
 * 画像的输出侧过滤服务（P2-4 从 index.ts 搬来）：worker（发布前过滤、收集任务维护样本）与控制台路由共用这一个实例，
 * 端口惰性读取（服务先于端口构造）。
 */
export function createModuleOutputFilter(deps: ProfileOutputFilterDeps): ProfileOutputFilterService {
  return new ProfileOutputFilterService(deps);
}

/**
 * index.ts 装配用的画像依赖（P2-4）：收集用机器人客户端（同 asBot()；1.3 H5b 起交给画像收集的 agent 处理器）。
 * 接口变化检测 P3-3 起不再交给 worker，由 moduleReviewPromptContext 里画像的提示词片段自己装配（同一个限速客户端）。
 */
export function profileWorkerDeps(ports: Pick<ModulePorts, "gitlab">) {
  return {
    harvestGitLab: ports.gitlab.asBot(),
  };
}

/**
 * 画像的两个调度器（P2-4 从 index.ts 搬来）：收集（project-profile-design §2.2.2）与每日依赖清单扫描（project-profile-design §2.5.2），都只建任务。
 * index.ts 在原来的位置调用（listen 之后、非 AX 排空），时机不变；返回的停止函数按原顺序先停收集、再停依赖扫描。
 */
export function startModuleSchedulers(
  deps: {
    store: TaskStore;
    config: AppConfig;
    log: (message: string) => void;
    onHarvestError: (error: unknown) => void;
  },
  ports: Pick<ModulePorts, "gitlab" | "tasks">,
): () => void {
  const stopHarvest = startProfileHarvestScheduler({
    store: deps.store,
    gitlab: ports.gitlab.asBot(),
    tasks: ports.tasks,
    config: deps.config,
    log: deps.log,
    onError: deps.onHarvestError,
  });
  const stopDependency = startProfileDependencyScheduler({
    store: deps.store,
    tasks: ports.tasks,
    defaultAgent: deps.config.defaultAgent,
    ...(deps.config.profileDependency ? { config: deps.config.profileDependency } : {}),
    // The daily sweep is filed under a project the bot reads.
    sweepProject: async () => {
      const page = await ports.gitlab.asBot().listMemberProjects({ minAccessLevel: 20, page: 1, perPage: 1 });
      const project = page.items[0];
      return project
        ? { id: project.id, pathWithNamespace: project.path_with_namespace, ...(project.web_url ? { webUrl: project.web_url } : {}), ...(project.default_branch ? { defaultBranch: project.default_branch } : {}) }
        : undefined;
    },
    log: deps.log,
  });
  return () => {
    stopHarvest();
    stopDependency();
  };
}

/** 启动对账里各模块要做的（P2-4）：画像把上一个进程留下的回填批次标为中断。交给 startup-steps.ts 的 buildReconcileSteps。 */
export const interruptModuleBackfills = interruptProfileBackfills;
