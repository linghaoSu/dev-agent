import type { Task, TaskExecutionEvidence, TriggerType } from "@ci-agent/shared";
import type { TaskStore } from "../store.ts";
import { readTaskPlanEffect, taskExecutionEvidence, verifiedExecutionBackend } from "../task-execution-evidence.ts";
import { REVIEW_TRIGGERS } from "../trigger-traits.ts";

const perTrigger = 8;
const capabilities = {
  review: [...REVIEW_TRIGGERS],
  plan: ["MR_FIX_PLAN", "MR_FIX_PLAN_REVISED", "ISSUE_ASSIGNED_PLAN", "ISSUE_PLAN_REVISED"],
  commits: ["CI_COMMITS"],
  implementation: ["MR_FIX_PLAN_APPROVED_IMPLEMENTATION", "ISSUE_PLAN_APPROVED_IMPLEMENTATION"],
} satisfies Record<string, TriggerType[]>;

type Capability = keyof typeof capabilities;
type Sample = { task: Task; execution: TaskExecutionEvidence };

async function outcome(store: TaskStore, capability: Capability, { task, execution }: Sample) {
  if (task.status === "BLOCKED_AUTH" || task.status === "BLOCKED_CREDENTIAL_SCOPE") return "unauthorized";
  if (task.status === "FAILED" && ["auth", "model-access"].includes(execution.failure?.category ?? "")) return "unauthorized";
  if (task.status === "FAILED" || task.status === "FAILED_POLICY" || task.status === "COMPLETED_WITH_POLICY_VIOLATION"
      || task.reportStatus === "FAILED_FINAL") return "failed";
  if (task.status !== "COMPLETED" || task.reportStatus !== "REPORTED") return "unverified";
  if (capability === "review" && (!task.statusNoteId || !task.generation || task.reportableGeneration !== task.generation ||
      !task.headSha || task.reportableHeadSha !== task.headSha)) return "unverified";
  if (capability === "plan" && !await readTaskPlanEffect(task, store)) return "unverified";
  if (capability === "commits" && !execution.publishedHeadSha) return "unverified";
  if (capability === "implementation" && execution.effect?.stage !== "verified") return "unverified";
  return "passed";
}

export async function projectExecutionChecks(store: TaskStore, projectId: number) {
  const groups = await Promise.all((Object.keys(capabilities) as Capability[]).map(async capability => {
    const pages = await Promise.all(capabilities[capability].map(trigger =>
      store.listProjectTasksByTrigger(projectId, trigger, perTrigger)));
    const tasks = pages.flat().filter(task => !task.privateReviewQuestion)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return { capability, tasks };
  }));
  const taskIds = groups.flatMap(({ tasks }) => tasks.map(task => task.id));
  const events = taskIds.length ? await store.listAuditEvents({
    taskIds, projectId, actions: ["execution_receipt", "execution_failure"],
  }) : [];
  let unassigned = 0;
  const checks = await Promise.all(groups.map(async ({ capability, tasks }) => {
    const latest: Partial<Record<"docker" | "substrate", Sample>> = {};
    for (const task of tasks) {
      const execution = taskExecutionEvidence(task, events);
      const backend = verifiedExecutionBackend(task, execution);
      if (!backend) { unassigned++; continue; }
      latest[backend] ??= { task, execution };
    }
    const cell = async (sample?: Sample) => {
      if (!sample) return { status: "unverified" };
      const { task, execution } = sample;
      const headSha = execution.effect?.headSha ?? execution.publishedHeadSha ?? task.headSha;
      return {
        status: await outcome(store, capability, sample), taskId: task.id, createdAt: task.createdAt,
        ...(headSha && /^[0-9a-f]{40}$/.test(headSha) && { headSha }),
      };
    };
    return { capability, docker: await cell(latest.docker), substrate: await cell(latest.substrate) };
  }));
  return { projectId, perTrigger, checks, unassigned };
}
