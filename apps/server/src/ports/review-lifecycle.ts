/**
 * 端口：评审结果输入（consolidation-plan-2026-11 §2.3）。
 * 方向：平台 → 能力模块。内核（worker.ts 写回流程）按注册顺序调用，能力模块实现钩子。
 * M8a 起已接线：审查视图的 onReviewStarted（悬停依赖预热，review-view-design §18.8.5）/ beforeWriteback / afterWriteback
 * 由 modules/review-view/lifecycle-hooks.ts 实现，worker 经 review-lifecycle-dispatch.ts 按注册顺序调用（替换了原来的
 * enqueueHoverPrewarm、prepareReviewViewBeforeWriteback、afterReviewViewWriteback 直调）。P3-1 起画像的输出侧过滤
 * （片段经本端口的 diffSnippet 拿到）与 summary 末尾的上游影响行由 modules/project-profile/writeback-hooks.ts 的
 * beforeWriteback 给出（dropCommentIndexes、summaryLines，派发器汇总）；
 * P3-2 起写回后的引用记录也由同一文件的 afterWriteback 完成（读 outcome.citedSeqs）。
 * 钩子的第二个参数是平台交给模块的端口（ModulePorts），与 registerRoutes / start 拿到的是同一份；
 * 模块不在 start 里用闭包保存端口再给钩子用。复核状态见 consolidation-plan-2026-11 §5「1.2 的 MR 拆分」M3 行。
 * 阶段一 1.2 M1 定义类型，M3 定钩子取端口的方式，M8a 接线审查视图的三个钩子。
 */
import type { ReviewViewFindingDiscussion, Task } from "@ci-agent/shared";

import type { ModulePorts } from "./capability-module.ts";

/** 一次评审运行的标识。 */
export interface ReviewRunContext {
  /** 评审任务（MR_ASSIGNED_REVIEW / MR_UPDATED_REVIEW / SLASH_REVIEW）。 */
  task: Task;
  mergeRequest: { projectId: number; iid: number; headSha: string; baseSha?: string };
  /** 工作区引用；AX 运行时为空，模块须自行降级。 */
  workspace?: { path: string };
}

/**
 * 解析后的一条评审意见，按 reporter.ts 的 ReviewComment 取模块要用的只读字段
 * （端口不 import reporter.ts，它引用了能力模块）。
 */
export interface ModuleReviewComment {
  body: string;
  title?: string;
  category?: string;
  severity?: string;
  location?: { path: string; line: number };
  /** agent 标注的画像规则 id，原样（如 "P-12"）。 */
  profileRuleIds?: readonly unknown[];
}

/**
 * 写回前模块能看到的提取结果：reporter.ts 的 ReviewReportOutcome 里 funnel / parseFailure 的窄投影，
 * 加解析后的 comments[]（输出侧过滤按下标剔除）。
 */
export interface ReviewExtractionSummary {
  /** 解析出的评审 JSON 块数；0 表示没有可用结果（审查视图据此不建视图）。 */
  parsedBlocks: number;
  /** 评审 JSON 解析失败。 */
  parseFailed: boolean;
  comments: readonly ModuleReviewComment[];
}

/**
 * 前面的模块在写回前给出的入口链接（如审查视图页面）。平台把第一个链接交给后面的钩子，
 * 画像输出侧过滤、上游影响行据此链到被收起的意见；模块之间不直接引用。
 */
export interface WritebackEntryLink {
  url: string;
  /** 入口对应的内容还没生成（审查视图 timing on_open）。 */
  deferred?: boolean;
}

/**
 * 按位置取改动代码片段（审查视图归一化后的 diff）。由给出它的模块实现，平台只转交；
 * 画像输出侧过滤用它把片段拼进 embedding 文本（modules/project-profile/output-filter.ts 的 filterReview），与现在一致。
 */
export type DiffSnippetLookup = (path: string | undefined, line: number | undefined) => string | undefined;

export interface ReviewBeforeWritebackEvent extends ReviewRunContext {
  extraction: ReviewExtractionSummary;
  /** 注册顺序在前的钩子给出的第一个入口链接；没有时模块自行回落（如任务控制台链接）。 */
  entryLink?: WritebackEntryLink;
  /** 注册顺序在前的钩子给出的第一个片段查询；没有时不带片段（与现在没有审查视图时一致）。 */
  diffSnippet?: DiffSnippetLookup;
}

/** 写回后模块能看到的结果：只在写回完成后才有值。 */
export interface ReviewOutcomeSummary {
  /** 已发布评论各自落到的 GitLab discussion，按解析后 comments[] 的下标。 */
  findingDiscussions?: readonly ReviewViewFindingDiscussion[];
  /** 已发布 finding 引用的提示词规则序号，已限定在本任务注入过的范围内。 */
  citedSeqs?: readonly number[];
}

export interface ReviewAfterWritebackEvent<State = unknown> extends ReviewRunContext {
  outcome: ReviewOutcomeSummary;
  /** 同一模块 beforeWriteback 返回的 state，原样带回；写回前没返回则为空。 */
  state?: State;
}

/** 写回前钩子返回的附加内容；未返回则写回不变。 */
export interface WritebackContribution<State = unknown> {
  /** 写回时要剔除的评论下标（输出侧过滤）。 */
  dropCommentIndexes?: readonly number[];
  /** 附在评审 summary 末尾的行（如审查视图入口链接、上游影响行）。 */
  summaryLines?: readonly string[];
  /** 供后面的钩子使用的入口链接，见 WritebackEntryLink。 */
  entryLink?: WritebackEntryLink;
  /** 供后面的钩子使用的片段查询，见 DiffSnippetLookup。 */
  diffSnippet?: DiffSnippetLookup;
  /** 写到任务日志的说明。 */
  logs?: readonly string[];
  /** 只给本模块的 afterWriteback（如视图 id），平台不解释。 */
  state?: State;
}

export interface ReviewLifecycleHooks<State = unknown> {
  /**
   * Docker 工作区准备好或 Substrate 主评审拿到 Worker 后，只做不阻塞评审的事，如入队悬停依赖预热。
   * 平台不等待其完成；失败只写日志。
   */
  onReviewStarted?(event: ReviewRunContext, ports: ModulePorts): void | Promise<void>;
  /** 评审写回前：可返回要随写回附带的数据。失败只写日志，按未返回处理。 */
  beforeWriteback?(event: ReviewBeforeWritebackEvent, ports: ModulePorts): Promise<WritebackContribution<State> | undefined>;
  /** 评审写回后：入队自己的后续任务。失败只写日志，不影响评审。 */
  afterWriteback?(event: ReviewAfterWritebackEvent<State>, ports: ModulePorts): Promise<void>;
}
