/**
 * AX 工作区的单写者（consolidation-plan-2026-11「1.6 的 MR 拆分」W1；债务 D-41）。
 *
 * 同一个 MR 的共享工作区、同一个 Issue 任务的工作区，同一时刻只允许一个业务写者（跨凭证、跨 Worker）。
 * 写者行还承载原生执行结果的台账（`executionJson.agentResult`）：Issue 后置步骤与 MR 结果恢复都读它。
 *
 * W1 只在代码上把它从凭证占用里拆出来：调用方经本文件取写者的 key、声明、取得、释放和行，不再自己拼 key、
 * 不再直接读 `AxCredentialReservation`。**存储与事务都不变**：写者行仍与原生凭证行、手动登录行同在
 * `AxCredentialReservation` 一张表，取得、推进、释放仍由 ax-credential-reservation.ts 在同一个任务行锁、同一个事务里完成
 * （它与原生凭证行共用锁任务、核对归属、确认执行退出这几步，而原生行释放时要把执行结果写到写者行上）。
 * 拆成独立的表推到 3.6（docs/design/debt-list.md D-41）。届时除本文件与 ax-credential-reservation.ts 外还要改：
 * - 按 key 直接读写者行：ax-task-controlled-agent.ts 的自举失败核对与受控 MR 写者核对；
 * - 自己拼写者 key 或写者标记：runtime/ax/session/oauth.ts 的会话清理两处、ax-controlled-backend-stop.ts 的两处快照；
 * - 从占用模块取结果台账：runtime/ax/session/history.ts、worker.ts 的 readAxMrAgentResult；
 * - 按 taskId 判断「是否仍持有占用行」的各处：沙箱挂起 / 退役、runtime/ax/task/retention.ts、ax-session-runtime.ts、runtime/ax/session/oauth.ts、
 *   ax-task-agent.ts 终态清理、ax-controlled-backend-stop.ts、worker.ts 三处（逐处清单见 1.6 W1 的 MR 描述，!574）。
 */
import type { PrismaClient } from "@prisma/client";
import type { Task } from "@ci-agent/shared";

import { axIssueWorkspaceWriterKey, axMergeRequestWriterKey } from "../../../ax-credential-keys.ts";
import {
  acquireAxCredentialReservation,
  readAxMrAgentResult,
  releaseAxWorkspaceWriter,
} from "../../../ax-credential-reservation.ts";

export { axIssueWorkspaceWriterKey, axMergeRequestWriterKey, readAxMrAgentResult, releaseAxWorkspaceWriter };

type WriterTask = Pick<Task, "id" | "project" | "mergeRequest" | "issue"> & Partial<Pick<Task, "trigger">>;

/**
 * 只读快照任务（阶段二 2.3-2）：审查视图与对比只读 MR 在某个 head 上的快照，不改 MR 工作区，所以在 AX 上也不占 MR 写者，
 * 不与 /review、/fix 互斥（review-view-design §17.2，与 Docker 一侧不取 MR 租约同一口径）。
 * 交互会话不按这里判断：会话可以改动工作区，照旧经 axMergeRequestWriterClaim 占 MR 写者。
 */
const READ_ONLY_SNAPSHOT_TRIGGERS: ReadonlySet<Task["trigger"]> = new Set(["MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE"]);

export function isAxReadOnlySnapshotTask(task: Partial<Pick<Task, "trigger">>): boolean {
  return task.trigger !== undefined && READ_ONLY_SNAPSHOT_TRIGGERS.has(task.trigger);
}

/** 任务工作区的写者 key：MR 任务按 MR，Issue 任务按任务；两者都没有时、以及只读快照任务为空。 */
export function axWorkspaceWriterKey(task: WriterTask): string | undefined {
  if (isAxReadOnlySnapshotTask(task)) return undefined;
  return task.mergeRequest
    ? axMergeRequestWriterKey(task.project.id, task.mergeRequest.iid)
    : task.issue ? axIssueWorkspaceWriterKey(task.id) : undefined;
}

/** 给定 key 是这个任务的写者 key 时，声明里要带的写者标记；不是时为空对象（原生凭证行）。 */
export function axWorkspaceWriterFlag(task: WriterTask, key: string): { mrWriter: true } | { issueWriter: true } | Record<string, never> {
  if (key !== axWorkspaceWriterKey(task)) return {};
  return task.mergeRequest ? { mrWriter: true as const } : { issueWriter: true as const };
}

/** 任务工作区（MR 或 Issue）的写者声明，其余字段原样带上；任务两者都没有时为空。 */
export function axWorkspaceWriterClaim<T extends object>(task: WriterTask, base: T) {
  const key = axWorkspaceWriterKey(task);
  if (key === undefined) return undefined;
  return { ...base, key, ...(task.mergeRequest ? { mrWriter: true as const } : { issueWriter: true as const }) };
}

/** 只认 MR 写者的声明（原生 agent 阶段与交互会话只占 MR 工作区，Issue 工作区归任务）；不是 MR 任务时为空。 */
export function axMergeRequestWriterClaim<T extends object>(task: WriterTask, base: T) {
  if (!task.mergeRequest) return undefined;
  return { ...base, key: axMergeRequestWriterKey(task.project.id, task.mergeRequest.iid), mrWriter: true as const };
}

/**
 * 业务任务的 agent 阶段（原生与非原生）要占的写者：MR 写者；只读快照任务（审查视图与对比）不占（阶段二 2.3-2）。
 * Issue 任务与项目级任务照旧不占（Issue 工作区归任务自己）。
 */
export function axAgentStageWriterClaim<T extends object>(task: WriterTask, base: T) {
  return isAxReadOnlySnapshotTask(task) ? undefined : axMergeRequestWriterClaim(task, base);
}

/** 取得写者行；被别的执行占着时为空（与 acquireAxCredentialReservation 相同）。 */
export function acquireAxWorkspaceWriter(
  db: PrismaClient,
  claim: Parameters<typeof acquireAxCredentialReservation>[1] & ({ mrWriter: true } | { issueWriter: true }),
) {
  return acquireAxCredentialReservation(db, claim);
}

/** 按 key 读写者行（不加锁的读，与原来直接 findUnique 相同）。 */
export function findAxWorkspaceWriterRow(db: Pick<PrismaClient, "axCredentialReservation">, key: string) {
  return db.axCredentialReservation.findUnique({ where: { key } });
}
