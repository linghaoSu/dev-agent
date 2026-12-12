/**
 * 端口：任务处理器（consolidation-plan-2026-11「阶段一」1.3）。
 * 方向：平台 → 能力模块。内核按触发类型分派到模块注册的处理器（一种触发类型一个处理器，payload 的细分留在模块里）；认领、续约、
 * 取消监视、终态写回、凭证、容器、日志脱敏仍由平台做，模块只在固定扩展点插入。
 * 两种形态（consolidation-plan-2026-11「1.3 的 MR 拆分」）：
 * - 车道任务（LaneTaskHandler）：不跑 agent、不拿凭证与工作区租约，如审查视图悬停、画像依赖扫描；
 * - agent 任务（AgentTaskHandler）：走平台主流程，如审查视图生成 / 对比、画像收集、变更须知。
 * 模块触发类型以外的全部触发类型（含只为解析旧任务行保留的 SKILL_COMMAND）由一个内核处理器覆盖，不经本端口（它不是能力模块）。
 * 将替换：worker.ts processTaskOwned 里对 isReviewViewHoverTask / isDependencyScanTask 的早退、
 * 对画像收集 / 变更须知 / 审查视图 / 对比任务在准备、完成、失败三段的内联分支，
 * index.ts 里 isSideLane 写死的触发类型（H1 已替换），app.ts 的 describeReviewViewChild / cancelReviewViewTaskOnly（H6 已替换，改经控制台钩子），
 * 以及 prompts.ts 对模块触发类型的提示词分支。
 * 阶段一 1.3 H0 定义类型；H1 起接线：注册表 task-handlers.ts，车道框架 lane-task-runner.ts；H4 起 agent 扩展点由 worker.ts 在 admitTask / prepareRun / completeRun / failRun（经 finalizeMergeRequestTask）/ finalizeRun 里调用。
 * 上下文只列模块今天确实要用的项，后续 MR 按实际依赖补齐，不预先铺满。
 */
import type { AgentLog, Task, TaskStatus, TriggerType } from "@ci-agent/shared";

import type { ModulePorts } from "./capability-module.ts";
import type { PreparedProjectPlatformInputs } from "./project-platform-input.ts";

/**
 * 任务在某运行环境下的支持情况（阶段二 2.0 E1）。支持：照常运行；降级：能运行但少了某项能力；拒绝：不运行。
 * 降级与拒绝带一句给用户看的中文说明：为什么不行、现在该怎么办。
 */
export type BackendSupport =
  | { status: "supported" }
  | { status: "degraded" | "rejected"; reason: string };

/** 已实现的运行环境；`sandbox` 还没有实现，进程起不来，不在其中。 */
export type SupportedRunnerBackend = "docker" | "ax";

/**
 * 车道处理器的终态。平台按 runOwner 条件写回（COMPLETED 写 completedAt；FAILED 另写 errorMessage = reason，原文），
 * 结束日志按现在的原文：
 * - 没给 log：COMPLETED 先写状态，再写「Task completed」（有 summary 时「Task completed: <summary>」），
 *   状态没写成（任务已不在运行）则写「Task ended elsewhere before completion was recorded」；
 *   FAILED 先写「Task failed: <reason>」，再写状态。
 * - 给了 log：先无条件按原文写这一行，再写状态，不加前缀、也没有 ended elsewhere 分支（依赖预热的写法）。
 * endedElsewhere：任务已被取消或取代、终态已由别处写好，平台什么也不写。run 抛错且取消信号已触发时同样按它处理。
 */
export type TaskSettlement =
  | {
    status: Extract<TaskStatus, "COMPLETED" | "FAILED">;
    /** FAILED 的原因，原文写进 errorMessage。 */
    reason?: string;
    /** 完成日志的摘要原文。 */
    summary?: string;
    /** 结束日志原文，见上。 */
    log?: string;
  }
  | { endedElsewhere: true };

/**
 * 认领前预检的结果：
 * - 空对象：照常认领运行；
 * - standDown：不认领，平台按「仍是预检时的状态」条件把任务写成给定状态（SUPERSEDED 或 CANCELLED）并写原因；
 *   例如对比 diff 的视图已删除时用 CANCELLED。只有这次写入成功（任务没有同时被别处结束）时，平台才写 log
 *   （日志原文，如「类型信息任务未运行：<原因>」；不给则不写日志），再调 afterStandDown；
 *   写入未成功时两者都不做。让位的任务没有运行，不调 onSettled；
 * - wait：保持 PENDING、不认领也不重排（由定时恢复再派发），例如另一个依赖扫描在跑。
 * - stoodDown（1.2 M8d-3）：模块已经自己让位，任务状态与模块自己的行都已写好（审查视图的 standDownReviewViewTask：
 *   视图行的条件写入与已发布分组的整理必须和任务状态一起做）。平台不写任务、不写日志、不调 afterStandDown，只是不认领。
 */
export type TaskPrecheck =
  | { standDown?: { status: Extract<TaskStatus, "SUPERSEDED" | "CANCELLED">; reason: string; log?: string } }
  | { wait: true }
  | { stoodDown: true };

/** 一轮 agent 运行单独收集的输出行（取最终消息用）。 */
export type AgentRoundLog = Pick<AgentLog, "message" | "stream" | "timestamp">;

/** 一轮的结果：agent 的最终消息，或为什么没有（runner 抛错、非 0 退出、没有最终消息）。 */
export type AgentRoundOutcome = { ok: true; finalMessage: string } | { ok: false; reason: string };

/**
 * 平台交给模块的轮次原语（consolidation-plan-2026-11「1.2 的 MR 拆分」M8d-1；共享笔记 phase1-1.2-m8d-rounds-interface 第 7 节）：
 * 模块编排轮次、选会话，平台跑每一轮。
 * beginRound / record / log / drain / stopIfCancelled / aborted 这几个是为保持现有的写日志与取消检查次序而暴露的实现细节，
 * 到阶段三再收敛（debt-list D-40）。
 */
/** AgentRoundRunner.runMain 的输入（captureLogs 由两个重载各自给定）。 */
export interface AgentMainRoundInput {
  taskView: () => Task;
  whileCapturing?: (run: AgentMainRound) => Promise<void>;
}

/** 默认那一轮的结果：退出码，以及是否续接了上下文会话。 */
export interface AgentMainRound {
  exitCode: number;
  resumed: boolean;
}

export interface AgentRoundRunner {
  /** 当前的执行任务（续接失败时平台会在任务上记下回退，之后各轮都用更新后的任务）。 */
  task(): Task;
  /** 本任务可续接的上下文会话；没有时 undefined。 */
  readonly resumeSessionId: string | undefined;
  /** 任务的 runner 是否已经中止（控制台取消、取代）。 */
  readonly aborted: boolean;
  /**
   * 阶段二 2.3-5a：同一任务里至多同时跑几轮（模块自己的并行轮，如审查视图的分组轮）。平台给了就不超过它：AX 下给 1，
   * 同一条原生凭证同时只给一个执行；不给时（Docker）由模块自己的配置决定，与原来相同。
   */
  readonly maxParallelRounds?: number;
  /**
   * 默认的那一轮：可续接上下文会话，续接失败退回冷启动（同一提示词，按 taskView() 重建）。
   * captureLogs 时另收一份本轮输出。第一次尝试用当前的运行选项（plan 轮先调 rebuildMain）。
   * whileCapturing 在跑完之后、收集结束之前调用（plan 冷启动后的会话提升就在这里，提升写下的行也进本轮的收集），
   * 返回的 outcome 在它之后才按本轮收集到的行算出。
   * 只有 captureLogs 为 true 时才返回 logs 与 outcome：不收集时没有可据以判断的行（!575 评审意见）。
   */
  runMain(input: AgentMainRoundInput & { captureLogs: true }): Promise<AgentMainRound & { logs: AgentRoundLog[]; outcome: AgentRoundOutcome }>;
  runMain(input: AgentMainRoundInput & { captureLogs: false }): Promise<AgentMainRound>;
  /**
   * 按 taskView 重建默认那一轮的运行选项并记录提示词组成（plan 轮在 runMain 之前调）。
   * 单列出来，是因为原来这两步在 plan 轮捕获错误的 try 之外：出错时整个批量编排失败，而不是只算这一轮失败。
   */
  rebuildMain(taskView: Task): Promise<void>;
  /**
   * 额外的一轮：按给定会话跑，输出先暂存、结束后一次写入（分叉时先写分叉帧；给了 tokenPhase 就夹在两个阶段标记之间）。
   * parallel 时带上独立的 executionId 与额外的取消信号。不 drain、不查取消：由模块按原来的次序调用。
   * attempt（阶段二 2.3-1）：这一轮这一次尝试在任务内的稳定标识，由模块按轮自身给出（不按调用次序），同一轮的不同尝试
   * （先分叉、失败后冷启动）必须不同；字符限 [A-Za-z0-9_-]，至多 50 个。AX 上据此决定这次执行的身份，Docker 不用。
   */
  runRound(input: {
    taskView: Task;
    attempt: string;
    session: { kind: "resume" | "fork"; id: string } | { kind: "cold" };
    tokenPhase?: string;
    parallel?: { executionId: string; signal: AbortSignal };
  }): Promise<{ outcome: AgentRoundOutcome; logs: AgentRoundLog[]; threw: boolean }>;
  /** 一轮的开头：等已排队的日志写完 → 写标题行 → 再等 → 查取消。 */
  beginRound(heading: string): Promise<void>;
  /** 提升本次运行的 Codex 会话，返回会话 id；调过一次，平台收尾时就不再提升。 */
  promoteSession(): Promise<string | undefined>;
  /** 写一行系统日志（不等）。 */
  record(message: string): void;
  /** 写一行系统日志，再等已排队的日志写完。 */
  log(message: string): Promise<void>;
  drain(): Promise<void>;
  stopIfCancelled(): Promise<void>;
  /** 一轮抛错时的结果（原因已脱敏）。 */
  failedOutcome(error: unknown): AgentRoundOutcome;
}

/**
 * agent 处理器的完成段多拿到的平台检查（M8c-2）：worker 的 ensureTaskRunnableForCompletion。
 * 任务仍归本次运行，带 MR 的还要看生命周期没关闭、代次与活动任务没变、head 未被评审过；不满足就由平台取消任务并抛错。
 */
export interface AgentTaskContext extends TaskExecutionContext {
  ensureRunnableForCompletion(): Promise<Task>;
  projectInputs?: PreparedProjectPlatformInputs;
  /** Where the handler writes its agent's input files (phase 2 2.3-4); see AgentInputWriter. */
  agentInputs: AgentInputWriter;
}

/**
 * Writes an agent's input files into the agent's workspace (phase 2 2.3-4): the platform decides where that workspace
 * is (on Docker, the task's workspace on this server's disk, agent-input-writer.ts). `directory` is relative to the
 * workspace root, `/`-separated; each file of `files` is written there whole, after the names in `remove` are removed
 * there. The top level of `directory` is kept out of git, so a later task in the same workspace never commits it.
 * A symlink anywhere on the path is refused, never followed.
 */
export interface AgentInputWriter {
  /**
   * `round` (phase 2 2.3-5c): which round of the run writes (a review view's group, its comparison round); absent for
   * the run's own first round. A writer that replays identical writes (AX) keeps each round's writes apart by it; the
   * Docker writer ignores it.
   */
  writeFiles(directory: string, files: Readonly<Record<string, string>>, remove?: readonly string[], round?: string): Promise<void>;
}

/** 两种处理器共有的部分。 */
interface TaskHandlerBase {
  /** 认领的触发类型；注册表保证每种触发类型恰好一个处理器，冲突或缺失启动即抛错。 */
  triggers: readonly TriggerType[];
  /**
   * 该模块任务在某运行环境下支持、降级还是拒绝（consolidation-plan-2026-11 阶段二 2.0 E1）。必填：新增模块任务类型不声明就编译不过，
   * 不会默认成支持。内核的 trigger-backend-support.ts 经处理器注册表读它；Docker 一律支持，平台不为 docker 调用它。
   * payload 的细分由模块用自己的取值函数判断。两类处理器含义不同：
   * - agent 处理器：`backend` 是这条任务路由到的运行环境（agent 在哪里跑），按「触发类型 × 路由到的运行环境」声明；
   * - 车道处理器：在 AX 路由判断之前就分流，在 server 进程里经容器执行端口跑，不进沙箱，与任务路由到哪个运行环境无关，
   *   取决于 server 自己有没有容器运行时。server 留在有 Docker 的部署上时一律声明支持；将来 server 改跑在没有容器运行时的地方再改。
   */
  backendSupport(backend: SupportedRunnerBackend, payload: unknown): BackendSupport;
  /**
   * 认领前的检查，见 TaskPrecheck。车道处理器：PENDING 与（重启后恢复的）RUNNING 任务都会调；processAfter 推迟只对 PENDING，在它之前。
   * agent 处理器（H4）：只对 PENDING 调，位置在 processAfter 之后、actor OAuth 等平台门禁之前（与原来审查视图让位的时机相同）。
   */
  precheck?(task: Task, ports: ModulePorts): Promise<TaskPrecheck>;
  /**
   * 预检让位、且平台写入让位状态成功之后调用（日志之后），做模块自己的清理，
   * 例如删除悬停行与悬停 diff 文件、把对比 diff 行存为 FAILED；失败只写日志。
   */
  afterStandDown?(task: Task, status: Extract<TaskStatus, "SUPERSEDED" | "CANCELLED">, ports: ModulePorts): Promise<void>;
  /**
   * 认领并运行之后总在 finally 里调用（预检让位的任务不调，见 afterStandDown）：平台重读任务的最新状态，仅当它已是终态时调用（不论终态是不是本次运行写的，
   * 取消、取代也算），做模块自己的清理；失败只写日志。settledByThisRun：终态是否由本次运行的写回写成
   * （例如悬停只在本次写成 FAILED 时才删自己的行）。
   */
  onSettled?(task: Task, latestStatus: TaskStatus, ports: ModulePorts, info: { settledByThisRun: boolean }): Promise<void>;
}

/** 平台交给处理器的执行环境。 */
export interface TaskExecutionContext {
  /** 已认领、状态为 RUNNING 的任务；重启后再次运行时同样是 RUNNING。 */
  task: Task;
  runOwner: string;
  /** 任务被取消或取代时触发；平台负责轮询任务状态与登记控制台取消。 */
  signal: AbortSignal;
  /** 把 workerPhase 从 PREPARING 改为 EXECUTING（按 runOwner 条件写）；认领时已是 EXECUTING 的不用调。 */
  markExecuting(): Promise<void>;
  /**
   * 基于 MR 生命周期工作区的 git 快照，不拿 MR 工作区租约（协调会话 2026-11-25 定：放上下文，不另设端口）。
   * 「仍可运行」检查由平台在取快照前后各做一次；平台在任务结束时兜底释放，模块也可以提前 release。
   * 只给车道处理器；agent 处理器的工作区（含快照）由平台按 workspace 准备好，调用即抛错（H4）。
   */
  snapshotWorkspace(input: { shas: readonly string[]; readOnly: boolean }): Promise<{ path: string; release(): Promise<void> }>;
}

/** 车道任务处理器：不跑 agent。processAfter 推迟、认领与续约由平台在调用 run 之前做完。 */
export interface LaneTaskHandler extends TaskHandlerBase {
  kind: "lane";
  /** 进哪条队列：background 即现在的悬停通道（队列名 ci-agent-hover-tasks）。 */
  lane: "foreground" | "background";
  /** 认领时的 workerPhase：依赖扫描直接 EXECUTING，悬停先 PREPARING、快照就绪后自己 markExecuting。默认 PREPARING。 */
  claimPhase?: "PREPARING" | "EXECUTING";
  /**
   * 开始日志的原文（如「Starting MR_REVIEW_VIEW_HOVER for review view <id>」），认领之后、run 之前写。
   * rerun 为认领前任务已是 RUNNING（重启后再次运行）。不给时平台写「Starting <trigger>」，重跑时加「 (again, after a restart)」。
   */
  startLog?(task: Task, info: { rerun: boolean }): string;
  /**
   * 是否开取消监视（轮询任务状态、登记控制台取消，触发 ctx.signal）。不开时 signal 永不触发。默认不开。
   * 可按任务判断：同一触发类型下，悬停计算与依赖预热开、按需 diff 不开（与现状一致）。
   */
  watchCancellation?: boolean | ((task: Task) => boolean);
  run(ctx: TaskExecutionContext, ports: ModulePorts): Promise<TaskSettlement>;
}

/** 失败收尾的输入，与 worker 的 finalizeMergeRequestTask 同形。 */
export interface TaskFailureInput {
  status: Extract<TaskStatus, "FAILED" | "BLOCKED_AUTH" | "BLOCKED_CREDENTIAL_SCOPE">;
  completedAt: string;
  errorMessage?: string;
}

/**
 * agent 任务处理器：主流程（凭证闸门、认领、容器、agent 运行、日志脱敏、会话提升）由平台走，
 * 模块在下面的扩展点插入，按执行顺序排列。
 */
export interface AgentTaskHandler<State = unknown> extends TaskHandlerBase {
  kind: "agent";
  /** platform：MR / issue 工作区与租约；snapshot：平台给快照、不拿 MR 租约（审查视图生成与对比）。 */
  workspace: "platform" | "snapshot";
  /**
   * workspace 为 snapshot 时，快照要读的提交（M8c-2）；平台在取快照前后的「仍可运行」检查之间调用。
   * 不给时快照只含任务的 head，不含 base / start 等其他提交；要读别的提交的处理器必须给出（视图生成与对比解释都给了）。
   */
  snapshotShas?(task: Task, ports: ModulePorts): Promise<string[]>;
  /**
   * 是否由平台把结果写回 GitLab（评审意见 / 计划 / 修复说明）。
   * 目前平台只在失败路径读它（H5a）：为 false 时失败在 fail 处结束，不做失败回写与状态通知；成功路径由 complete 写终态，平台不另写回。
   * 为 true 的处理器（审查视图）在 M8c / M8d 迁入，届时再接成功路径的回写。
   */
  reportsToGitLab: boolean;
  /** 准备工作区之前，例如让旧 head 的同类任务让位。 */
  beforePrepare?(ctx: TaskExecutionContext, ports: ModulePorts): Promise<void>;
  /**
   * 工作区就绪、agent 运行之前：建输入。skipAgent 时平台不启动 runner，直接调 complete。
   * task：prepare 改写了任务（如把临时目录记成 workspacePath）时交回更新后的任务，平台之后用它运行 agent（H5a）。
   * release：不论成败（含 AX 恢复）都要做的清理，如删临时目录；平台在收尾时调用，失败只记日志（H5a）。
   * agentInputs（阶段二 2.3-4）：agent 输入文件的写入器。只在 prepare 上声明：输入在这里写，或者在这里记进 state，
   * 由 runAgent 的各轮沿用（审查视图就是这样），所以 beforePrepare、runAgent 的参数类型不带它。
   */
  prepare(
    ctx: TaskExecutionContext & Pick<AgentTaskContext, "agentInputs" | "projectInputs"> & { workspacePath?: string; trustedBare?: boolean },
    ports: ModulePorts,
  ): Promise<{ state: State; projectInputPath?: string; skipAgent?: boolean; task?: Task; release?(): Promise<void> }>;
  /**
   * agent 正常结束（或 skipAgent）后：把结果落到模块自己的数据，并写任务终态（与 worker 现有的内联完成函数相同，H4 起平台不再另写完成状态）。
   * finalMessage 为 agent 日志里的最终消息；skipAgent 时没有。
   */
  complete(ctx: AgentTaskContext, state: State, outcome: { finalMessage?: string }, ports: ModulePorts): Promise<void>;
  /**
   * 失败收尾，取代 finalizeMergeRequestTask 里对模块任务的分支；返回值的用法与它相同。H4 起在 finalizeMergeRequestTask 入口调，不论任务有没有 MR。
   * reportsToGitLab 为 false 时（H5a），失败就在这里结束：平台不再做失败回写、状态通知与浏览器资源清理，
   * 只在没有返回 task（任务已不在运行）时写「Task failure ignored because task is no longer running: …」。
   * 这条路径上 input.status 恒为 FAILED（平台不再按报错归类）：BLOCKED_AUTH 等状态由处理器按 errorMessage 自己判定，
   * 变更须知与画像收集都按原来的 auth / doctor 规则判定。
   */
  fail(task: Task, input: TaskFailureInput, runOwner: string | undefined, ports: ModulePorts): Promise<{ task?: Pick<Task, "id" | "status">; shouldReport: boolean }>;
  /**
   * 该触发类型的整段提示词，取代 prompts.ts 对模块触发类型的分支（H7a 画像两段，H7b 审查视图两段）。
   * 用 kit 里平台的带追踪积木拼装；块的追加顺序就是 prompt-preview 与提示词文本表的 ordinal，搬迁时须保持原顺序。
   */
  prompt?(task: Task, kit: PromptKit): string;
  /** 提示词按「整个项目」的范围写（task-metadata 写 Scope 行、不带 runner-context 块），画像收集与变更须知用（H7a）。 */
  promptScope?: "project";
  /** prompt 里经 kit.track 追加的模块自有块 id；平台只认这里声明的，其余抛错（H7a）。 */
  promptBlockIds?: readonly string[];
  /**
   * 轮次驱动（1.2 M8d-3）：给了时平台不跑默认的那一轮，改由处理器经轮次原语（AgentRoundRunner）跑各轮，
   * 返回 runner 的退出码与新的状态；平台把返回的 state 交给 complete（不就地改写 prepare 的 state）。
   * finalPromotion: "skip" 表示本次运行收尾时不提升会话。平台收尾时提升会话的条件是：退出码为 0、不是 AX、没有声明 skip、
   * 各轮里也没调过 promoteSession。审查视图的批量路径声明 skip：它的 plan 轮续接成功时一次也不提升，原来按「是不是批量」判断。
   * 没给 runAgent 时平台照旧跑默认的一轮（可续接上下文会话），收尾时提升会话。审查视图生成给了（单轮 / 批量 / 对比轮）。
   */
  runAgent?(
    ctx: TaskExecutionContext,
    state: State,
    rounds: AgentRoundRunner,
    ports: ModulePorts,
  ): Promise<{ exitCode: number; state: State; finalPromotion?: "skip" }>;
}

export type TaskHandler = LaneTaskHandler | AgentTaskHandler;

/**
 * 平台交给模块提示词的积木（consolidation-plan-2026-11「1.3 的 MR 拆分」H7a）。前四项是平台在进入分支前已追踪好的块，
 * 直接放进数组；statement、track 在调用时才追踪（id 由平台固定或须在 promptBlockIds 里声明）。只给现有模块段用到的项。
 */
export interface PromptKit {
  /** Input file as seen by the agent, returned by the project task's input writer. */
  readonly projectInputPath?: string;
  /** id "header" */
  readonly header: string;
  /** id "skill-prompt" */
  readonly skillBlock: string;
  /** id "final-output-instructions" */
  readonly languageBlock: string;
  /** id "contract-precedence"，必须放在最后 */
  readonly contractPrecedence: string;
  /** id "task-statement"：任务的固定说明行，按 "\n\n" 连接、跳过 undefined */
  statement(...lines: Array<string | undefined>): string;
  /** 模块自有块；id 须在处理器的 promptBlockIds 里 */
  track(id: string, text: string): string;
  /** id "workspace-ready"：工作区已就绪、不建 worktree 的固定说明（WORKSPACE_READY_NO_WORKTREE），H7b 起 */
  workspaceReadyNoWorktree(): string;
  /** id "routed-skill"：任务的技能槽路由到的技能说明；没有路由时为空数组，直接展开即可（H7b 起） */
  routedSkillBlock(): string[];
  /** id "result-contract"：结果契约，各行按 "\n\n" 连接（H7b 起） */
  resultContract(...lines: string[]): string;
  /**
   * id "project-profile" / "upstream-impact" / "upstream-notice"：worker 交来的画像评审偏好与上下游影响，
   * 依次追踪，没有的跳过；直接展开即可（H7b 视图段起）。
   */
  projectProfile(): string[];
}

/**
 * 模块任务在控制台的子任务摘要；平台在前面加上按操作员权限裁剪过的任务本身（`task`），其余字段原样输出。
 * kind、status 必有；模块自定义的定位字段（如 viewId、comparisonId）与进度直接放在这一层。
 */
export interface ModuleChildTaskSummary {
  kind: string;
  /** 任务状态，或模块数据行自己的状态（如视图的 GENERATING）。 */
  status: string;
  statusReason?: string;
  [field: string]: unknown;
}

/**
 * 控制台对模块任务的展示与单独取消（H6 接线，取代原 app.ts 的 describeReviewViewChild / cancelReviewViewTaskOnly）。
 * 经组合根 modules/index.ts 的 moduleTaskConsoleHooks() 注册；一种触发类型至多一组。
 */
export interface TaskConsoleHooks {
  triggers: readonly TriggerType[];
  describe?(task: Task, ports: ModulePorts): Promise<ModuleChildTaskSummary>;
  /**
   * 只取消这一个任务、不碰 MR 生命周期。cancelTask 由平台给出（带代理令牌吊销等内核参数），errorMessage 是写进任务的取消原因；
   * 模块在它成功后结束自己的数据行；返回是否取消成功。
   */
  cancel?(task: Task, cancelTask: (errorMessage: string) => Promise<boolean>, ports: ModulePorts): Promise<boolean>;
  /** 控制台能否重跑；不给即不能（任务动作的重跑按它判断，H6b-2）。 */
  rerunnable?: boolean;
  /**
   * 这个任务只能由系统管理员从控制台取消，且不要求是任务所挂项目的成员（如画像每日依赖巡扫：它跨所有扫描的 group，
   * 只是挂在某个项目下；project-profile-design §2.5.2）。不给即按项目成员（Developer）判断（P2-6）。
   */
  cancelRequiresSystemManager?(task: Task): boolean;
  /**
   * 任务列表里这个任务挂在哪个父任务（如它所属的评审）下面，返回父任务 id；返回 undefined 时按共享包的 foldReviewViewTasks 归组（H6b-2）。
   */
  parentTaskId?(task: Task, ports: ModulePorts): Promise<string | undefined>;
  /** 父行的模块摘要：拿到挂在父行下的子任务，返回要并进父行的字段（如审查视图的 reviewView）；undefined 表示不加（H6b-2）。 */
  parentRowFields?(childTasks: readonly Task[], ports: ModulePorts): Promise<Record<string, unknown> | undefined>;
}
