import { setTimeout as delay } from "node:timers/promises";
import type { GitLabClient } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import { SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import { frozenRebaseRefs } from "../../rebase-task-payload.ts";
import type { SubstrateGitCandidate } from "./git-candidate.ts";
import { approvedPlanPayload } from "../../worker-support/issue-plan.ts";
import { runnerContextReuseFromPayload } from "../../context-reuse.ts";
import type { ActorRun, ActorRunStore } from "./actor-run-store.ts";
import type { ActorRunPlan, SubstrateActorService } from "./actor-service.ts";
import type { SubstrateReviewInput, SubstrateReviewReceipts, SubstrateReviewResult } from "./review-receipt.ts";

interface ReviewDispatchDependencies {
  modelProvider?: "openai-api-key-fixture" | "codex-native-oauth";
  project: { id: number; pathWithNamespace: string };
  allowMrFixPlan?: boolean;
  allowIssuePlan?: boolean;
  allowRebase?: boolean;
  allowApprovedMrImplementation?: boolean;
  gitlabOrigin: string;
  gitlab: Pick<GitLabClient, "getMergeRequest" | "getProject"> & Partial<Pick<GitLabClient, "getIssue" | "getBranchHeadSha">>;
  actors: Pick<SubstrateActorService, "start">;
  runs: Pick<ActorRunStore, "get">;
  receipts: Pick<SubstrateReviewReceipts, "stageInput" | "stagedInput" | "result">
    & Partial<Pick<SubstrateReviewReceipts, "gitCandidate">>;
  plan(task: Task, prior: ActorRun | undefined, signal: AbortSignal): Promise<Omit<ActorRunPlan, "taskId" | "runId" | "targetSha">>;
}

type DispatchResult = SubstrateReviewResult | { status: "git-candidate"; targetSha: string; candidate: SubstrateGitCandidate };
const RETRYABLE_CONTROL_ERRORS = new Set([4, 8, 10, 14]);
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function substratePlanKind(task: Pick<Task, "trigger">): SubstrateReviewInput["outputKind"] {
  if (task.trigger === "ISSUE_ASSIGNED_PLAN" || task.trigger === "ISSUE_PLAN_REVISED") return "issue-plan";
  if (task.trigger === "MR_FIX_PLAN" || task.trigger === "MR_FIX_PLAN_REVISED") return "mr-fix-plan";
}

function supportsTextPlanRevision(task: Task, reuse: ReturnType<typeof runnerContextReuseFromPayload>): boolean {
  const issue = task.trigger === "ISSUE_PLAN_REVISED";
  if (task.trigger !== "MR_FIX_PLAN_REVISED" && !issue) return !reuse?.inheritContext;
  if (task.command?.kind !== "plan" || task.command.action !== "revise"
    || reuse?.target !== (issue ? "issue_plan" : "mr_fix_plan")) return false;
  const previous = reuse.previous;
  if (!reuse.inheritContext || !previous) return true;
  return previous.source === "plan_artifact" && !previous.sessionId && !previous.staleLifecycleReference
    && Boolean(previous.artifactId && previous.planHash && previous.taskId)
    && String(previous.projectId) === String(task.project.id)
    && (issue ? previous.issueIid === task.issue?.iid
      : previous.mergeRequestIid === task.mergeRequest?.iid && previous.headSha === task.headSha
        && previous.generation === (task.generation ?? 1));
}

export function substrateAssistantLog(text: string, runId: string): string {
  return JSON.stringify({ type: "item.completed", item: { type: "agent_message", id: `substrate-${runId}`, text } });
}

export function substrateReviewLog(review: Extract<SubstrateReviewResult, { status: "completed" }>["review"], runId: string): string {
  return substrateAssistantLog(JSON.stringify(review), runId);
}

/** Native trial dispatcher. The Worker still owns task claims and publication. */
export class SubstrateReviewDispatcher {
  constructor(private readonly deps: ReviewDispatchDependencies) {}

  get modelProvider() { return this.deps.modelProvider; }

  supports(task: Task): boolean {
    const payload = task.payload as Record<string, unknown> | undefined;
    const reuse = runnerContextReuseFromPayload(task.payload);
    const planKind = substratePlanKind(task);
    const approvedMr = task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION";
    const issuePlan = planKind === "issue-plan" && Boolean(task.issue && !task.mergeRequest
      && this.deps.allowIssuePlan && this.modelProvider === "codex-native-oauth"
      && this.deps.gitlab.getIssue && this.deps.gitlab.getBranchHeadSha);
    const mergeRequest = Boolean(task.mergeRequest && task.headSha && sha.test(task.headSha))
      && (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "SLASH_REVIEW"
        || (task.trigger === "CI_REBASE" && this.deps.allowRebase === true && this.modelProvider === "codex-native-oauth"
          && Boolean(this.deps.gitlab.getBranchHeadSha && this.deps.receipts.gitCandidate && this.directRebase(task)))
        || (approvedMr && this.deps.allowApprovedMrImplementation === true && this.modelProvider === "codex-native-oauth"
          && task.generation !== undefined && Boolean(task.approvalActor?.gitlabUserId && this.deps.receipts.gitCandidate)
          && (!task.mergeRequest?.sourceProject || (task.mergeRequest.sourceProject.id === task.project.id &&
            task.mergeRequest.sourceProject.pathWithNamespace === task.project.pathWithNamespace)))
        || (planKind === "mr-fix-plan" && this.deps.allowMrFixPlan === true && this.modelProvider === "codex-native-oauth"));
    return task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace
      && task.agent === "codex" && (issuePlan || mergeRequest)
      && !task.containerId && !task.runnerExecution && !payload?.providerRequest && !reuse?.nativeResume && (task.trigger === "CI_REBASE" ? !reuse?.previous : approvedMr ? !reuse?.previous?.sessionId : supportsTextPlanRevision(task, reuse));
  }

  async resolveIssueHead(task: Task, signal: AbortSignal): Promise<{ targetBranch: string; targetSha: string }> {
    const { targetBranch } = await this.verifyIssueTarget(task, signal);
    const targetSha = await this.deps.gitlab.getBranchHeadSha!(task.project.id, targetBranch);
    signal.throwIfAborted();
    if (!sha.test(targetSha)) throw new Error("GitLab default branch has no valid commit for the Substrate Issue plan");
    return { targetBranch, targetSha };
  }

  async dispatch(task: Task, runOwner: string, prompt: () => Promise<string>, assertClaim: () => Promise<unknown>,
    cancellation: AbortSignal, gitIdentity?: SubstrateReviewInput["gitIdentity"]): Promise<DispatchResult> {
    if (!this.supports(task) || !task.headSha) throw new Error("Task is outside the Substrate review trial");
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(30 * 60_000)]);
    const { receipts, runs, actors } = this.deps;
    const runId = task.id;
    const rebase = task.trigger === "CI_REBASE";
    const approvedMr = task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION";
    const writesCandidate = approvedMr || rebase;
    const outputKind = rebase ? "rebase" : approvedMr ? "approved-mr-implementation" : substratePlanKind(task);
    const issuePlan = outputKind === "issue-plan";
    await assertClaim();
    if (writesCandidate) {
      const saved = await receipts.gitCandidate!(task.id, runOwner, runId);
      if (saved) return { status: "git-candidate", targetSha: saved.targetSha, candidate: saved };
    }
    let staged = await receipts.stagedInput(task.id, runOwner, runId);
    if (!staged) {
      const issueTarget = issuePlan ? await this.verifyIssueTarget(task, signal) : undefined;
      const rebaseTarget = rebase ? await this.verifyRebase(task, signal) : undefined;
      const target = issueTarget ?? rebaseTarget ?? await this.verifyMergeRequest(task, signal);
      const { targetBranch } = target;
      const baseSha = approvedMr ? task.headSha : target.baseSha;
      const project = issueTarget?.project ?? await this.verifyProject(task, signal);
      const repo = project.path_with_namespace.split("/").map(encodeURIComponent).join("/");
      const repositoryUrl = `${this.deps.gitlabOrigin.replace(/\/$/, "")}/${repo}.git`;
      staged = { baseSha, targetBranch, targetSha: task.headSha, repositoryUrl, prompt: await prompt(),
        ...(outputKind ? { outputKind } : {}), ...(issuePlan ? { issueIid: task.issue!.iid } : {}),
        ...(rebaseTarget ? { sourceBranch: rebaseTarget.sourceBranch, gitIdentity } : {}),
        ...(approvedMr ? { sourceBranch: task.mergeRequest!.sourceBranch, approvedPlan: approvedPlanPayload(task) } : {}) };
      await assertClaim();
      if (!await receipts.stageInput(task.id, runOwner, runId, staged)) throw new Error("Substrate review input claim changed");
    }
    if (staged.outputKind !== outputKind) throw new Error("Substrate task changed its pinned output kind");
    await (issuePlan ? this.verifyIssueTarget(task, signal, staged)
      : rebase ? this.verifyRebase(task, signal, staged) : this.verifyMergeRequest(task, signal, staged));
    let plan: ActorRunPlan | undefined;
    for (;;) {
      signal.throwIfAborted();
      await assertClaim();
      if (!await receipts.stagedInput(task.id, runOwner, runId)) throw new Error("Substrate review lost its active task claim");
      if (writesCandidate) {
        const saved = await receipts.gitCandidate!(task.id, runOwner, runId);
        if (saved) return { status: "git-candidate", targetSha: saved.targetSha, candidate: saved };
      }
      const result = await receipts.result(task.id, runId);
      if (result) {
        if (result.targetSha !== staged.targetSha) throw new Error("Substrate review result targets a different GitLab commit");
        if (result.status !== "failed" && (writesCandidate || (result.status === "planned") !== Boolean(outputKind))) {
          throw new Error("Substrate task result does not match its pinned output kind");
        }
        await (issuePlan ? this.verifyIssueTarget(task, signal, staged)
          : rebase ? this.verifyRebase(task, signal, staged) : this.verifyMergeRequest(task, signal, staged));
        await assertClaim();
        return result;
      }
      const prior = await runs.get(runId);
      if (prior?.progress.state === "cleanup" || prior?.progress.state === "released") throw new Error("Substrate review Actor was released without a result");
      if (prior?.progress.state !== "running") {
        plan ??= { ...await this.deps.plan(task, prior, signal), taskId: task.id, runId, targetSha: staged.targetSha };
        await assertClaim();
        if (!await receipts.stagedInput(task.id, runOwner, runId)) throw new Error("Substrate review cannot start without its active task claim");
        try { await actors.start(plan, signal); }
        catch (error) { if (!(error instanceof SubstrateControlError) || !RETRYABLE_CONTROL_ERRORS.has(error.code)) throw error; }
      }
      await delay(1000, undefined, { signal });
    }
  }

  private async verifyProject(task: Task, signal: AbortSignal) {
    const project = await this.deps.gitlab.getProject(task.project.id, signal);
    if (project.id !== task.project.id || project.path_with_namespace !== this.deps.project.pathWithNamespace) {
      throw new Error("GitLab project changed before Substrate review");
    }
    return project;
  }

  private async verifyIssueTarget(task: Task, signal: AbortSignal, staged?: SubstrateReviewInput) {
    const iid = task.issue?.iid;
    if (!iid || !this.deps.gitlab.getIssue) throw new Error("Substrate Issue plan requires an Issue target");
    const [project, issue] = await Promise.all([
      this.verifyProject(task, signal), this.deps.gitlab.getIssue(task.project.id, iid),
    ]);
    signal.throwIfAborted();
    const targetBranch = project.default_branch;
    const savedBranch = (task.payload as Record<string, unknown> | undefined)?.substrateIssueBranch;
    if (issue.iid !== iid || issue.state !== "opened" || !targetBranch
      || (savedBranch !== undefined && savedBranch !== targetBranch)
      || (staged && (staged.issueIid !== iid || staged.targetBranch !== targetBranch || staged.targetSha !== task.headSha))) {
      throw new Error("GitLab Issue or default branch no longer matches the pinned Substrate plan");
    }
    return { targetBranch, baseSha: task.headSha!, project };
  }

  private directRebase(task: Task) {
    const refs = frozenRebaseRefs(task);
    if (!refs || refs.sourceProject.id !== refs.targetProject.id ||
      refs.sourceProject.pathWithNamespace !== refs.targetProject.pathWithNamespace) return undefined;
    return refs;
  }

  private async verifyRebase(task: Task, signal: AbortSignal, staged?: SubstrateReviewInput) {
    const refs = this.directRebase(task);
    if (!refs) throw new Error("Native rebase requires an exact direct merge request");
    const [mr, targetHead] = await Promise.all([
      this.deps.gitlab.getMergeRequest(task.project.id, task.mergeRequest!.iid, signal),
      this.deps.gitlab.getBranchHeadSha!(task.project.id, refs.targetBranch),
    ]);
    signal.throwIfAborted();
    if (mr.state !== "opened" || mr.iid !== task.mergeRequest!.iid || mr.source_project_id !== task.project.id
      || mr.target_project_id !== task.project.id || mr.source_branch !== refs.sourceBranch || mr.target_branch !== refs.targetBranch
      || mr.diff_refs?.head_sha !== refs.sourceSha || targetHead !== refs.targetSha
      || (staged && (staged.targetSha !== refs.sourceSha || staged.baseSha !== refs.targetSha))) {
      throw new Error("GitLab changed the original rebase source or target");
    }
    return { baseSha: refs.targetSha, targetBranch: refs.targetBranch, sourceBranch: refs.sourceBranch };
  }

  private async verifyMergeRequest(task: Task, signal: AbortSignal, staged?: SubstrateReviewInput) {
    const details = await this.deps.gitlab.getMergeRequest(task.project.id, task.mergeRequest!.iid, signal);
    const baseSha = details.diff_refs?.base_sha;
    const targetBranch = details.target_branch;
    if (details.state !== "opened" || details.iid !== task.mergeRequest!.iid || details.project_id !== task.project.id
      || details.source_project_id !== task.project.id || details.diff_refs?.head_sha !== task.headSha
      || (details.sha && details.sha !== task.headSha) || !targetBranch || targetBranch !== task.mergeRequest!.targetBranch
      || !baseSha || !sha.test(baseSha) || (staged &&
        (staged.baseSha !== (staged.outputKind === "approved-mr-implementation" ? task.headSha : baseSha) || staged.targetBranch !== targetBranch))
      || (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" &&
        (details.source_branch !== task.mergeRequest!.sourceBranch || details.target_project_id !== task.project.id))) {
      throw new Error("GitLab merge request no longer matches the pinned Substrate review");
    }
    return { baseSha, targetBranch };
  }
}
