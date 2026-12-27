/**
 * 端口：评审上下文（consolidation-plan-2026-11 §2.3 第 6 个端口）。
 * 方向：核心流程 → 共用服务 / 能力模块。内核汇总各注册方，核心流程（worker.ts 的评审准备阶段）调用，
 * 能力模块（提示词片段）与代码索引服务（代码影响查询）实现。
 * 已接线（P3-3）：promptContext。worker.ts 评审准备阶段原来直调的 projectProfileFor、upstreamImpactFor、upstreamNoticeFor
 * 搬进画像的 PromptContextProvider（modules/project-profile/prompt-context.ts），组合根 modules/index.ts 汇总后经 reviewContext
 * 交给 worker；worker 每次运行调一次，按 slot 放进提示词。请求覆盖所有画像触发类型（评审、修复、跟进等），不只是评审。
 * 已接线（M4b）：codeImpact。实现是 services/code-index/code-impact.ts，index.ts 经 CodeIndexService.codeImpact() 构造，
 * 作为 worker 的 preparation 依赖 reviewContext 传入（过渡做法；与同一处装配的 interfaceChangeImpact 一起随画像接入组合根 P2 收口）；
 * worker.ts 的 incrementalReviewFor 与 review-incremental.ts 不再认识 CodeIndex。
 * 不在本端口：写回时追加到 summary 的上游影响行，P3-1 起由画像的写回前钩子经评审结果输入端口的 summaryLines 给出；
 * 已接线（M5b）：interfaceChangeImpact。审查视图生成时要在单元上标「接口变化影响下游」，原来直接调画像的
 * withUpstreamRisk；现在画像实现 InterfaceChangeImpactProvider（modules/project-profile/export-impact.ts，数据来自接口变更集），
 * 审查视图拿中性条目自行定位单元、写文案（modules/review-view/upstream-risk.ts）。过渡期由 index.ts 构造，
 * 经 worker 的 preparation 依赖 reviewContext 传到 finalizeReviewViewRun（随 P2 收口）。
 * PromptContextProvider 与评审结果输入端口的钩子一样，第二个参数拿平台交给模块的端口（ModulePorts，M3 定）；
 * CodeImpactProvider 由代码索引服务实现，服务的依赖在 M4 装配时给，不经 ModulePorts。
 * 阶段一 1.2 M1 定义类型；P3-3 起三类都已接线。
 */
import type { Task } from "@ci-agent/shared";

import type { ModulePorts } from "./capability-module.ts";

export interface ReviewContextRequest {
  task: Task;
  mergeRequest: { projectId: number; iid: number; headSha: string; baseSha?: string };
}

/**
 * 一段注入评审提示词的内容。slot 决定它在提示词里的位置；内核不解释 text。
 * - conventions：项目约定（规则）；
 * - upstreamNotice：上游变更须知；
 * - upstreamImpact：本 MR 改动的导出接口及其下游使用方（upstream-impact 块）。
 */
export interface PromptContribution {
  slot: "conventions" | "upstreamNotice" | "upstreamImpact";
  text: string;
  /** 要求 agent 在评论末尾标注引用的规则序号。 */
  citeFooter?: boolean;
  /**
   * 挂到这次运行的提示词组成记录上（内核原样保存，不解释），如画像的注入记录挂在 `profile` 上（P3-3）。
   * 写回时核对引用要的任务 payload 由提供方自己保存（与原来先写 payload、再记注入次数的顺序一致）。
   */
  compositionRecord?: { key: "profile"; value: unknown };
}

export interface PromptContextProvider {
  /** 失败由提供方自行记日志并返回空数组，不让评审失败。 */
  promptContext(request: ReviewContextRequest, ports: ModulePorts): Promise<PromptContribution[]>;
}

/** 每个文件的改动行区间（闭区间，1 起）。 */
export type ChangedLineRanges = ReadonlyMap<string, ReadonlyArray<readonly [number, number]>>;

/** 两个 head 的索引都在时的代码影响查询；核心流程只拿到这个窄接口，不认识 CodeIndex。 */
export interface CodeImpactSnapshot {
  /** 有文件未分析，无法排除遗漏调用方。 */
  incomplete?: "head" | "previous";
  /** 该侧索引是否收录了此文件。 */
  covers(side: "head" | "previous", path: string): boolean;
  /** 改动符号的直接调用方（排除改动文件本身），最多 maxFiles 个文件。 */
  affectedCallers(
    ranges: { head: ChangedLineRanges; previous: ChangedLineRanges },
    changedPaths: ReadonlySet<string>,
    maxFiles: number,
  ): Array<{ path: string; symbol: string; calls: string }>;
}

export type CodeImpactSnapshotResult =
  | { ok: true; snapshot: CodeImpactSnapshot }
  /** 缺哪一侧的索引（两侧都缺时报 head）；调用方据此回落全量审查，并写出与 review-incremental.ts 现在相同的日志原文。 */
  | { ok: false; missing: "head" | "previous" };

export interface CodeImpactProvider {
  snapshot(projectId: number, headSha: string, previousHeadSha: string,
    buildMissing?: (shas: readonly string[]) => Promise<ReadonlyMap<string, Buffer>>): Promise<CodeImpactSnapshotResult>;
}

/** 本 MR 改动的、被下游使用的一处接口变化（画像的接口变更检测结果）。字段原样取自变更集，内核不解释。 */
export interface InterfaceChangeImpactItem {
  changeId: string;
  /** 变化的声明所在文件与行（head 侧）。 */
  declPath: string;
  declLine: number;
  /** 可读名，如 `Users.ListUsers`、`User.email`。 */
  exportName: string;
  /** 变化种类（removed / signature / endpoint / constraint / props / default …）。 */
  change: string;
  /** `deploy`：部署后即生效；其余为下游升级依赖后生效。 */
  effect: string;
}

export interface InterfaceChangeImpact {
  changeSetId: string;
  /** 只含有下游使用的变化；部署即生效的在前、引用多的在前。为空表示变更集里没有被下游使用的变化。 */
  items: readonly InterfaceChangeImpactItem[];
  /** 给定变化合计影响的下游：项目去重、同一引用行只算一次；ts / go 为按语言拆分的项目数。 */
  totals(changeIds: readonly string[]): { projects: number; references: number; ts: number; go: number };
}

export interface InterfaceChangeImpactProvider {
  /** 本 MR（base / head）的接口变化影响；没有检测结果或读取出错时为空。 */
  impactFor(projectId: number, baseSha: string, headSha: string): Promise<InterfaceChangeImpact | undefined>;
}

export interface ReviewContextPort {
  /** 依次汇总所有注册方的提示词片段。 */
  promptContext(request: ReviewContextRequest): Promise<PromptContribution[]>;
  /** 至多一个注册方（代码索引服务）；没有时增量评审回落全量审查。 */
  codeImpact?: CodeImpactProvider;
  /** 至多一个注册方（项目画像）；没有时审查视图不加接口变化的 risk 条目。 */
  interfaceChangeImpact?: InterfaceChangeImpactProvider;
}
