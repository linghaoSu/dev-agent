/**
 * 审查视图经任务入队端口建任务（consolidation-plan-2026-11「1.2 的 MR 拆分」M7b）。
 * 各任务的输入仍由原来的构造函数（reviewViewTaskInput、compareTaskInput 等）给出，形状不变；
 * 这里把它转成端口请求，把端口的结果转回「是否新建 + 任务」，调用方的分支写法不变。
 */
import type { Task } from "@ci-agent/shared";

import type { ModuleTaskRequest, TaskEnqueuePort } from "../../ports/task-enqueue.ts";
import type { CreateTaskInput } from "../../store.ts";

/** 审查视图建任务与写建任务日志用到的那部分端口。 */
export type ReviewViewTasks = Pick<TaskEnqueuePort, "create" | "addLog">;

/** 审查视图任务输入里会用到的字段；构造函数只给这些，其余存储层字段（issue、command、terminalStatus 等）审查视图从不设置。 */
export type ReviewViewTaskInput = Pick<
  CreateTaskInput,
  "trigger" | "project" | "mergeRequest" | "agent" | "payload" | "headSha" | "lastReviewedSha" | "generation" | "dedupeSuffix" | "dedupeAcrossStatuses" | "processAfter" | "triggerActor"
>;

function requestOf(input: ReviewViewTaskInput): ModuleTaskRequest {
  if (input.dedupeSuffix === undefined) throw new Error(`审查视图任务 ${input.trigger} 缺少去重键`);
  return {
    trigger: input.trigger,
    project: input.project,
    ...(input.mergeRequest ? { mergeRequest: input.mergeRequest } : {}),
    agent: input.agent,
    payload: input.payload,
    ...(input.headSha !== undefined ? { headSha: input.headSha } : {}),
    ...(input.lastReviewedSha !== undefined ? { lastReviewedSha: input.lastReviewedSha } : {}),
    ...(input.generation !== undefined ? { generation: input.generation } : {}),
    dedupeKey: input.dedupeSuffix,
    ...(input.dedupeAcrossStatuses ? { dedupeAcrossStatuses: true } : {}),
    ...(input.processAfter !== undefined ? { processAfter: input.processAfter } : {}),
    ...(input.triggerActor ? { triggerActor: input.triggerActor } : {}),
  };
}

/** 经端口建任务的结果：新建、已有（同一去重键），或运行环境不支持而没有建（阶段二 2.0 E2b-2，refused 是中文说明）。 */
export type ReviewViewTaskCreation = { created: true; task: Task } | { created: false; task: Task } | { refused: string };

/** 经端口建视图或对比说明这类 agent 任务；调用方须处理 refused（视图 / 对比行落 FAILED 并带说明）。 */
export async function createReviewViewTaskOrRefusal(tasks: ReviewViewTasks, input: ReviewViewTaskInput): Promise<ReviewViewTaskCreation> {
  const result = await tasks.create(requestOf(input));
  if (result.created) return { created: true, task: result.task };
  return "refused" in result ? { refused: result.refused } : { created: false, task: result.existing };
}

/** 只判定、不建任务（阶段二 2.0 E2b-2）：重新生成在清空视图内容之前先问，被拒时返回说明，视图原样不动。 */
export async function reviewViewTaskRefusal(tasks: Pick<TaskEnqueuePort, "runnerRefusal">, input: ReviewViewTaskInput): Promise<string | undefined> {
  return tasks.runnerRefusal(requestOf(input));
}

/**
 * 经端口建车道任务（悬停、按需 diff、依赖预热）；同一去重键已有任务时 created 为 false、task 是已有的那个（与 store.tryCreateTask 的结果同义）。
 * 车道任务在 server 进程里跑，不按运行环境路由，端口不会拒绝；万一拒了按建任务失败抛出，走调用方现有的错误路径。
 */
export async function createReviewViewTaskVia(tasks: ReviewViewTasks, input: ReviewViewTaskInput): Promise<{ created: boolean; task: Task }> {
  const result = await createReviewViewTaskOrRefusal(tasks, input);
  if ("refused" in result) throw new Error(`${input.trigger} 任务未能创建：${result.refused}`);
  return result;
}
