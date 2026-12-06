/**
 * The worker's side of a `PROFILE_HARVEST` task (project-profile-design
 * §2.2.2, §2.2.9): phase 1 before the runner, phase 3 after it.
 *
 * The task has no MR and no issue, so it gets no workspace from the
 * workspace provider. Phase 1 makes a scratch directory under
 * `WORKSPACE_ROOT/.profile-harvest/<taskId>` holding only
 * `harvest-input.json`, and the worker records it as the task's
 * `workspacePath`: the runner bind-mounts it at `/work` exactly as it mounts
 * an issue or MR checkout. The directory is removed when the task ends,
 * whatever the outcome.
 */
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

import type { ProfileHarvestResult, Task } from "@ci-agent/shared";

import { hostProjectPlatformInputWriter } from "../../agent-input-writer.ts";
import type { PreparedProjectPlatformInputs } from "../../ports/project-platform-input.ts";
import type { AppConfig } from "../../config.ts";
import { profileBackfillLimits } from "../../config.ts";
import { backfillBatchList, finishProfileBackfillBatch, profileHarvestFloor, withGitLabRetry } from "./backfill.ts";
import { profileHarvestTaskPayload } from "./harvest-scheduler.ts";
import {
  applyProfileHarvest,
  parseProfileHarvestOutput,
  type ApplyProfileHarvestDeps,
} from "./harvest-apply.ts";
import {
  collectProfileHarvest,
  harvestNeedsAgent,
  type CollectProfileHarvestDeps,
  type ProfileHarvestCollection,
  type ProfileHarvestGitLab,
} from "./harvest-collect.ts";
import { PROFILE_HARVEST_INPUT_FILE } from "./harvest-prompt.ts";
import { projectProfileScope } from "../../project-profile.ts";
import type { ProjectProfileStore } from "../../store.ts";

export interface ProfileHarvestTaskDeps {
  store: CollectProfileHarvestDeps["store"]
    & ApplyProfileHarvestDeps["store"]
    & Pick<ProjectProfileStore, "getProfileHarvestState" | "listProfileRules" | "recordFindingOutcomes" | "getProfileBackfill" | "updateProfileBackfill">;
  gitlab: ProfileHarvestGitLab;
  config: Pick<AppConfig, "workspaceRoot" | "botUsername" | "ignoredUsers" | "agentGitUserName" | "agentGitUserEmail"> & Partial<Pick<AppConfig, "profileHarvest">>;
  log?: (message: string) => Promise<void> | void;
  outputFilter?: ApplyProfileHarvestDeps["outputFilter"];
}

export interface PreparedProfileHarvest {
  /** The task runtime's scratch directory. */
  dir: string;
  inputPath: string;
  collection: ProfileHarvestCollection;
  /** False when nothing is worth extracting: the task completes without a runner (§2.2.9). */
  needsAgent: boolean;
  /** §2.2.12: a history backfill batch. */
  backfill: boolean;
}

export function profileHarvestDir(workspaceRoot: string, taskId: string): string {
  return path.join(workspaceRoot, ".profile-harvest", taskId.replace(/[^A-Za-z0-9_-]/g, "_"));
}

/** Phase 1: GitLab → finding outcomes (written now) and `harvest-input.json`. */
export async function prepareProfileHarvestRun(
  deps: ProfileHarvestTaskDeps,
  task: Pick<Task, "id" | "project" | "payload">,
  now: Date,
  projectInputs?: PreparedProjectPlatformInputs,
): Promise<PreparedProfileHarvest> {
  const [state, rules, backfill] = await Promise.all([
    deps.store.getProfileHarvestState(task.project.id),
    deps.store.listProfileRules(projectProfileScope(task.project.id)),
    deps.store.getProfileBackfill(task.project.id),
  ]);
  const batch = profileHarvestTaskPayload(task.payload)?.backfill;
  let collection: ProfileHarvestCollection;
  if (batch) {
    // §2.2.12: only the batch the backfill is waiting for may run; a stray or repeated one does nothing.
    // A Maintainer's pause lets the batch already handed to a worker finish (「当前批次跑完」).
    const runnable = backfill?.status === "running" || (backfill?.status === "paused" && backfill.pausedReason === "user");
    if (!backfill || !runnable || backfill.currentTaskId !== task.id) {
      throw new Error("历史回填已不在等待这个批次（可能已暂停、已中断、已完成或被新的批次取代）");
    }
    await deps.log?.(`画像回填：第 ${batch.batch} 批，从第 ${backfill.cursorIndex + 1} / ${backfill.total} 个 MR 开始`);
    const gitlab = withGitLabRetry(deps.gitlab, { log: (message) => void deps.log?.(`画像回填：${message}`) });
    collection = await collectProfileHarvest({ ...deps, gitlab }, {
      task,
      state,
      rules,
      now,
      backfill: { mergeRequests: backfillBatchList(backfill, task.project.webUrl) },
    });
  } else {
    // §2.2.12: the daily harvest's first window starts where a backfill stopped, and is remembered.
    const floor = profileHarvestFloor(state, backfill, now);
    if (floor && !state.coveredFromAt) await deps.store.updateProfileHarvestState(task.project.id, { coveredFromAt: floor });
    collection = await collectProfileHarvest(deps, { task, state, rules, now, ...(floor ? { floor } : {}) });
  }
  const written = await deps.store.recordFindingOutcomes(collection.outcomes);
  const needsAgent = harvestNeedsAgent(collection.input);
  await deps.log?.([
    batch
      ? `画像回填：本批处理 ${collection.consumed} 个 MR（读取 ${collection.input.window.mergeRequests.length} 个，其余无评论或已不存在）`
      : `画像收集：处理 ${collection.input.window.mergeRequests.length} 个结束的 MR`,
    `判定 finding ${collection.outcomes.length + collection.pending.length} 条（新写入 ${written}，待 agent 判回复 ${collection.pending.length}）`,
    `评论 ${collection.input.comments.length}、被否决 ${collection.input.rejectedFindings.length}、被改写 ${collection.input.fixRewrites.length}、待判回复 ${collection.input.repliesToClassify.length}`,
    needsAgent ? "交给 agent 提炼" : "无需提炼，不启动 agent",
  ].join("；"));
  for (const note of collection.notes) await deps.log?.(`画像收集：${note}`);
  const dir = projectInputs?.workspacePath ?? profileHarvestDir(deps.config.workspaceRoot, task.id);
  if (!projectInputs) await mkdir(dir, { recursive: true });
  const writer = projectInputs?.writer ?? hostProjectPlatformInputWriter(dir, PROFILE_HARVEST_INPUT_FILE);
  await writer.writeInput(collection.input);
  return { dir, inputPath: writer.path, collection, needsAgent, backfill: batch !== undefined };
}

/** Phase 3: the agent's final message (when one ran) → rules, statistics, state. Throws on output that does not parse. */
export async function completeProfileHarvestRun(
  deps: ProfileHarvestTaskDeps,
  task: Pick<Task, "id" | "project" | "createdAt" | "startedAt">,
  prepared: PreparedProfileHarvest,
  finalMessage: string | undefined,
  now: Date,
): Promise<ProfileHarvestResult> {
  const { collection } = prepared;
  const output = prepared.needsAgent
    ? parseProfileHarvestOutput(finalMessage, {
      evidenceKeys: new Set(Object.keys(collection.evidence)),
      replyKeys: new Set(collection.input.repliesToClassify.map((item) => item.key)),
      rules: collection.input.rules,
    })
    : undefined;
  if (output && output.dropped > 0) await deps.log?.(`画像收集：丢弃 ${output.dropped} 条引用了不存在的证据、无效或超出 15 条上限的候选`);
  const gapMs = profileBackfillLimits({ profileHarvest: deps.config.profileHarvest }).batchGapMs;
  return applyProfileHarvest(
    { store: deps.store, gitlab: deps.gitlab, ...(deps.log ? { log: deps.log } : {}), ...(deps.outputFilter ? { outputFilter: deps.outputFilter } : {}) },
    {
      task,
      collection,
      ...(output ? { output } : {}),
      now,
      ...(prepared.backfill
        ? {
          backfill: {
            finish: async (tokens: number, result: ProfileHarvestResult) => {
              const after = await finishProfileBackfillBatch(deps.store, {
                projectId: task.project.id,
                taskId: task.id,
                consumed: collection.consumed,
                tokens,
                result,
                now,
                gapMs,
              });
              if (!after) throw new Error("历史回填已不在等待这个批次，结果未计入回填进度");
              await deps.log?.(after.status === "completed"
                ? `画像回填：全部 ${after.total} 个 MR 已处理完，回填完成`
                : `画像回填：进度 ${after.cursorIndex} / ${after.total}，回填预算已用 ${after.tokensUsed} / ${after.tokenBudget}${after.status === "paused" ? (after.pausedReason === "budget" ? "，预算用完已暂停" : "，已暂停") : ""}`);
            },
          },
        }
        : {}),
    },
  );
}

export async function removeProfileHarvestDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

export function describeProfileHarvestResult(result: ProfileHarvestResult): string {
  return [
    `画像收集完成：${result.mergeRequests} 个 MR`,
    `判定 ${result.outcomes} 条`,
    `新候选 ${result.candidatesCreated}`,
    `补证据 ${result.evidenceAdded}`,
    ...(result.revived > 0 ? [`驳回后恢复 ${result.revived}`] : []),
    ...(result.activated > 0 ? [`自动通过 ${result.activated}`] : []),
    ...(result.disabled > 0 ? [`负信号停用 ${result.disabled}`] : []),
    result.agentRan ? `token ${result.tokens}` : "无需提炼（未启动 agent）",
  ].join("，");
}
