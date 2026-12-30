import type { ReviewStoreClaim } from "./review-store-consumer.ts";
import { setTimeout as delay } from "node:timers/promises";
import type { GitLabClient, GitLabMergeRequestDetails } from "@ci-agent/gitlab";
import { isCodingAgentAddon, type Task } from "@ci-agent/shared";
import { SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import { agyPatchRole, codingAgentAddon, isAgyIssuePlan, substrateAddonGateway, type CodingAgentAddon } from "../../coding-agent-addons.ts";
import { publicMrQuestionFromTask } from "../../review-question/public-task.ts";
import { isPinnedSubstrateReview, savedRunnerRoute } from "../../runner-route.ts";
import { usesVisualVerificationRules } from "../../review-visual-verification.ts";
import { commitsWithRebase, frozenRebaseRefs } from "../../rebase-task-payload.ts";
import { runnerContextReuseFromPayload } from "../../context-reuse.ts";
import { ExecutionPreparationError } from "../../task-execution-evidence.ts";
import type { ProjectReferenceInput } from "../../ports/project-platform-input.ts";
import type { ProjectToolRuntime } from "../project-tool-runtime.ts";
import { ActorCacheUnavailable, type ActorRun, type ActorRunStore } from "./actor-run-store.ts";
import type { ActorRunPlan, SubstrateActorService } from "./actor-service.ts";
import type { SubstrateReviewIndexDispatcher } from "./review-index-dispatch.ts";
import { directWriteBinding, isNativeDirectMr } from "./direct-implementation.ts";
import { matchesScopedMr, nativeApprovalBinding, targetsScopedMr } from "./approved-implementation.ts";
import type { ScopedMrImplementation } from "./review-config.ts";
import type { SubstrateGitCandidate } from "./git-candidate.ts";
import { substrateViewRoundRunId, type SubstrateReviewInput, type SubstrateReviewReceipts, type SubstrateReviewResult } from "./review-receipt.ts";

export type ReviewLaunchPlan = Omit<ActorRunPlan, "taskId" | "runId" | "targetSha"> & {
  refreshAfterStore?: boolean;
  assertTestEgress?: () => Promise<void>;
  continuation?: { original: ActorRun; assertApproved: () => Promise<void> };
};

interface ReviewDispatchDependencies {
  modelProvider?: "openai-api-key-fixture" | "codex-native-oauth";
  claudeEnabled?: boolean;
  codingAgentAddons?: CodingAgentAddon[];
  project: { id: number; pathWithNamespace: string };
  scopedMrImplementation?: ScopedMrImplementation;
  allowRebase?: boolean;
  initialReviewBackend?: "docker" | "substrate";
  allowMrFixPlan?: boolean;
  allowIssuePlan?: boolean;
  allowApprovedMrImplementation?: boolean;
  allowApprovedIssueImplementation?: boolean;
  allowViewGeneration?: boolean;
  allowViewExplanation?: boolean;
  allowUpdatedReview?: boolean;
  fullUpdateOnly?: boolean;
  projectEnvironmentRevision?: (projectId: number) => Promise<string | undefined>;
  skillStore?: boolean;
  usesPlaywright?: (task: Task) => boolean;
  previewOriginFor?: (task: Task) => string | undefined;
  buildCodeIndexes?: SubstrateReviewIndexDispatcher["build"];
  allowProjectChangeNotice?: boolean;
  gitlabOrigin: string;
  gitlab: Pick<GitLabClient, "getMergeRequest" | "getProject"> & Partial<Pick<GitLabClient, "getIssue" | "getBranchHeadSha">>;
  actors: Pick<SubstrateActorService, "start"> & Partial<Pick<SubstrateActorService, "cleanup" | "resumeExistingReview" | "checkRunning">>;
  runs: Pick<ActorRunStore, "get">;
  receipts: Pick<SubstrateReviewReceipts, "stageInput" | "stagedInput" | "result">
    & Partial<Pick<SubstrateReviewReceipts, "gitCandidate" | "waitDiagnostics">>;
  plan(task: Task, prior: ActorRun | undefined, signal: AbortSignal, claim?: ReviewStoreClaim,
      progress?: (phase: string) => Promise<void>): Promise<ReviewLaunchPlan>;
}

type ViewRoundReceipt = Extract<SubstrateReviewResult, { status: "view-round-completed" | "failed" }>;
type ObserveReceipt = (runId: string, actorUid: string) => void;
type ReviewPrompt = (verifiedSourceBranch?: string) => Promise<string>;
type ReviewTools = ReturnType<ProjectToolRuntime["forReview"]>;
const RETRYABLE_CONTROL_ERRORS = new Set([4, 8, 10, 14]);
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export type SubstrateReviewScope = Pick<Task, "project" | "agent" | "trigger" | "mergeRequest" | "issue" | "payload" | "command" | "headSha" | "generation" | "containerId" | "runnerExecution" | "approvalActor" | "triggerActor" | "privateReviewQuestion">;

export function substratePlanKind(task: Pick<Task, "trigger">): SubstrateReviewInput["outputKind"] {
  if (task.trigger === "ISSUE_ASSIGNED_PLAN" || task.trigger === "ISSUE_PLAN_REVISED") return "issue-plan";
  if (task.trigger === "MR_FIX_PLAN" || task.trigger === "MR_FIX_PLAN_REVISED") return "mr-fix-plan";
}

function hasSelectedSlashAgent(task: SubstrateReviewScope): boolean {
  const request = (task.payload as Record<string, unknown> | undefined)?.providerRequest as Record<string, unknown> | undefined;
  return (isAgyIssuePlan(task) ||
    ["SLASH_REVIEW", "MR_FIX_PLAN", "ISSUE_PLAN_REVISED", "SLASH_FIX", "SLASH_BATCH", "CI_REBASE", "CI_COMMITS"].includes(task.trigger))
    && request?.agent === task.agent && Object.keys(request).length === 1;
}

function supportsTaskContext(task: SubstrateReviewScope, reuse: ReturnType<typeof runnerContextReuseFromPayload>): boolean {
  const issue = task.trigger === "ISSUE_PLAN_REVISED";
  if (task.trigger !== "MR_FIX_PLAN_REVISED" && !issue) {
    return !reuse?.inheritContext || (task.trigger === "MR_FIX_PLAN" && reuse.target === "mr_fix_plan" && !reuse.previous?.sessionId);
  }
  if (task.command?.kind !== "plan" || task.command.action !== "revise"
    || reuse?.target !== (issue ? "issue_plan" : "mr_fix_plan")) return false;
  const previous = reuse.previous;
  if (!reuse.inheritContext) return true;
  if (!previous) {
    // A first Issue revision has no source. A malformed reference must not
    // be silently treated as a request to start without history.
    const raw = (task.payload as { runnerContextReuse?: { previous?: unknown } }).runnerContextReuse;
    return issue && raw?.previous === undefined;
  }
  if (issue && previous.source === "task") {
    return Boolean(previous.taskId) && !previous.sessionId && !previous.staleLifecycleReference
      && previous.mergeRequestIid === undefined && previous.issueIid === task.issue?.iid
      && String(previous.projectId) === String(task.project.id);
  }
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

export function substrateReviewLog(review: Extract<SubstrateReviewResult, { status: "completed" }>["review"], runId: string,
  agent: Task["agent"] = "codex"): string {
  const text = JSON.stringify(review);
  return agent === "claude" || isCodingAgentAddon(agent) ? JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text })
    : substrateAssistantLog(text, runId);
}

export class SubstratePlanPrerequisiteError extends Error {
  constructor(readonly reason: "provider" | "context" | "integration") {
    super({
      provider: "Native Substrate plan requires its selected Codex OAuth provider",
      context: "Native Substrate plan context or fixed target is unsupported",
      integration: "Native Substrate plan cannot supply this task's integration environment",
    }[reason]);
    this.name = "SubstratePlanPrerequisiteError";
  }
}

/** Native trial dispatcher. The Worker still owns task claims and publication. */
const MANAGER_READY_TIMEOUT_MS = 120_000;

export class SubstrateReviewDispatcher {
  constructor(private readonly deps: ReviewDispatchDependencies,
    private readonly additional: readonly SubstrateReviewDispatcher[] = []) {}

  forTask(task: SubstrateReviewScope): SubstrateReviewDispatcher {
    const route = this.additional.find(route => route.deps.project.id === task.project.id
      && route.deps.project.pathWithNamespace === task.project.pathWithNamespace);
    if (!route) return this;
    if (route.deps.scopedMrImplementation) return targetsScopedMr(route.deps.scopedMrImplementation, task) ? route : this;
    return (task.agent === "codex" || isCodingAgentAddon(task.agent))
      && ["SLASH_REVIEW", "MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW"].includes(task.trigger) ? route : this;
  }

  get usesPlaywright() { return this.deps.usesPlaywright; }
  get previewOriginFor() { return this.deps.previewOriginFor; }
  get skillStore() { return this.deps.skillStore === true; }
  get modelProvider() { return this.deps.modelProvider; }
  get fullUpdateOnly() { return this.deps.fullUpdateOnly === true; }
  get buildCodeIndexes() { return this.deps.buildCodeIndexes; }

  private apiKeyGateway(agent: Task["agent"]) {
    if (agent === "claude" && this.deps.claudeEnabled) return "claude-apikey" as const;
    return substrateAddonGateway(codingAgentAddon(this.deps, agent))?.gateway;
  }

  modelProviderFor(task: Task) {
    return task.agent === "codex" ? this.modelProvider : this.apiKeyGateway(task.agent);
  }

  supports(task: Task): boolean {
    return (substratePlanKind(task) === "issue-plan" || this.requiresApprovedIssueImplementation(task)
      || Boolean(task.headSha && sha.test(task.headSha))) && this.supportsScope(task);
  }

  requiresInitialReview(task: SubstrateReviewScope): boolean {
    return (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "SLASH_REVIEW")
      // The configured default selects new work. Recovery keeps the claimed route.
      && !this.deps.scopedMrImplementation && !savedRunnerRoute(task)
      && (isPinnedSubstrateReview(task) || this.deps.initialReviewBackend !== "docker")
      // A missing addon image must fail admission here, never change the backend.
      && (task.agent === "codex" || isCodingAgentAddon(task.agent) || this.apiKeyGateway(task.agent) !== undefined)
      && task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace;
  }

  /** A missing addon operation on an enabled native route must not select Docker. */
  requiresAddonRoute(task: SubstrateReviewScope): boolean {
    if (!isCodingAgentAddon(task.agent)) return false;
    if (this.forTask(task).requiresInitialReview(task)) return true;
    if (agyPatchRole(this.deps, task.agent, task.trigger, task.project)
      && [this, ...this.additional].some(route => route.deps.project.id === task.project.id)) return true;
    // Query the existing route selectors, including scoped MR rules, without
    // changing the agent used for operation-specific admission and execution.
    const selector = { ...task, agent: "codex" as const };
    const route = this.forTask(selector);
    return route.requiresUpdatedReview(selector) || route.requiresRebase(selector) || route.requiresPlan(selector)
      || route.requiresApprovedMrImplementation(selector) || route.requiresApprovedIssueImplementation(selector)
      || route.requiresViewTask(selector) || route.requiresProjectChangeNotice(selector);
  }

  requiresRebase(task: SubstrateReviewScope): boolean {
    return this.deps.allowRebase === true && this.modelProvider === "codex-native-oauth"
      && (task.trigger === "CI_REBASE" || task.trigger === "CI_COMMITS") && task.agent === "codex"
      && task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace;
  }

  requiresUpdatedReview(task: SubstrateReviewScope): boolean {
    return this.deps.allowUpdatedReview === true && this.modelProvider === "codex-native-oauth"
      && task.trigger === "MR_UPDATED_REVIEW" && task.agent === "codex"
      && task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace;
  }

  requiresProjectChangeNotice(task: SubstrateReviewScope): boolean {
    return this.deps.allowProjectChangeNotice === true && this.modelProvider === "codex-native-oauth"
      && (task.trigger === "PROFILE_CHANGE_NOTICE" || task.trigger === "PROFILE_HARVEST") && task.agent === "codex" && !task.mergeRequest
      && task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace;
  }

  requiresPlan(task: SubstrateReviewScope): boolean {
    if (this.deps.scopedMrImplementation && !targetsScopedMr(this.deps.scopedMrImplementation, task)) return false;
    if (this.supportedAgyPatch(task) === "plan") return true;
    const kind = substratePlanKind(task);
    return (task.agent === "codex" || isAgyIssuePlan(task)) && this.modelProvider === "codex-native-oauth"
      && task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace
      && ((kind === "mr-fix-plan" && this.deps.allowMrFixPlan === true)
        || (kind === "issue-plan" && this.deps.allowIssuePlan === true));
  }

  private supportedAgyPatch(task: SubstrateReviewScope) {
    if (this.deps.scopedMrImplementation || this.deps.allowMrFixPlan !== true || this.deps.allowApprovedMrImplementation !== true
      || this.apiKeyGateway(task.agent) !== "gemini-apikey" || task.project.id !== this.deps.project.id
      || task.project.pathWithNamespace !== this.deps.project.pathWithNamespace) return;
    return agyPatchRole(this.deps, task.agent, task.trigger, task.project);
  }

  requiresApprovedMrImplementation(task: SubstrateReviewScope): boolean {
    if (this.deps.scopedMrImplementation && !targetsScopedMr(this.deps.scopedMrImplementation, task)) return false;
    return this.deps.allowApprovedMrImplementation === true && this.modelProvider === "codex-native-oauth"
      && (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || isNativeDirectMr(task)) && task.agent === "codex"
      && task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace;
  }

  /** Reject a known mismatch before approval consumes a plan. Dispatch and publication still re-read GitLab. */
  rejectsScopedMrApproval(task: SubstrateReviewScope, current?: GitLabMergeRequestDetails): boolean {
    const scope = this.forTask(task).deps.scopedMrImplementation;
    if (!scope) return false;
    if (!matchesScopedMr(scope, task)) return true;
    // An archive action carries the original MR fields even when GitLab already reports a change.
    return current !== undefined && (current.draft === false
      || (current.source_branch !== undefined && current.source_branch !== scope.sourceBranch)
      || [current.source_project_id, current.target_project_id].some(id => id !== undefined && id !== scope.project.id)
      || [current.sha, current.diff_refs?.head_sha].some(head => head !== undefined && head !== scope.headSha));
  }

  requiresApprovedIssueImplementation(task: SubstrateReviewScope): boolean {
    return this.deps.allowApprovedIssueImplementation === true && this.modelProvider === "codex-native-oauth"
      && (task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" || task.trigger === "ISSUE_PLANNED_IMPLEMENTATION") && task.agent === "codex"
      && task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace;
  }

  assertPlanPrerequisites(task: Task, hasIntegrationEnvironment: boolean): void {
    if (!this.requiresPlan(task)) return;
    if ((task.payload as Record<string, unknown> | undefined)?.providerRequest && !hasSelectedSlashAgent(task)) {
      throw new SubstratePlanPrerequisiteError("provider");
    }
    if (!this.supports(task)) throw new SubstratePlanPrerequisiteError("context");
    if (hasIntegrationEnvironment) throw new SubstratePlanPrerequisiteError("integration");
  }

  supportsScope(task: SubstrateReviewScope): boolean {
    if ((task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "SLASH_REVIEW") && !this.requiresInitialReview(task)) return false;
    if (this.deps.scopedMrImplementation && !matchesScopedMr(this.deps.scopedMrImplementation, task)) return false;
    const payload = task.payload as Record<string, unknown> | undefined;
    const reuse = runnerContextReuseFromPayload(task.payload);
    const planKind = substratePlanKind(task);
    const issuePlan = planKind === "issue-plan" && Boolean(task.issue && !task.mergeRequest
      && this.deps.allowIssuePlan && this.modelProvider === "codex-native-oauth"
      && this.deps.gitlab.getIssue && this.deps.gitlab.getBranchHeadSha);
    const approvedMr = this.requiresApprovedMrImplementation(task);
    const approvedIssue = this.requiresApprovedIssueImplementation(task);
    const directApprovedIssue = approvedIssue && task.issue && !task.mergeRequest
      && this.deps.gitlab.getIssue && this.deps.gitlab.getBranchHeadSha
      && typeof (task.trigger === "ISSUE_PLANNED_IMPLEMENTATION" ? task.triggerActor : task.approvalActor)?.gitlabUserId === "number"
      && this.deps.receipts.gitCandidate;
    const directApprovedMr = approvedMr && task.mergeRequest && task.headSha?.length === 40 && task.generation !== undefined
      && typeof task.approvalActor?.gitlabUserId === "number" && this.deps.receipts.gitCandidate
      && (!task.mergeRequest.sourceProject || (task.mergeRequest.sourceProject.id === task.project.id
        && task.mergeRequest.sourceProject.pathWithNamespace === task.project.pathWithNamespace));
    const pin = publicMrQuestionFromTask(task);
    const request = payload?.providerRequest as Record<string, unknown> | undefined;
    if (this.supportedAgyPatch(task)) {
      const source = task.mergeRequest?.sourceProject;
      return Boolean(task.mergeRequest && !task.issue && !task.containerId && !task.runnerExecution
        && (!source || (source.id === task.project.id && source.pathWithNamespace === task.project.pathWithNamespace))
        && (!request || hasSelectedSlashAgent(task)) && !reuse?.nativeResume && !reuse?.inheritContext);
    }
    const harvestModel = task.trigger === "PROFILE_HARVEST" && typeof request?.model === "string"
      && request.model.trim().length > 0 && request.model.length <= 128 && Object.keys(request).length === 1;
    const question = Boolean(pin && !pin.liveSelection && isPinnedSubstrateReview(task) && !reuse
      && this.modelProvider === "codex-native-oauth" && request?.credentialId === pin.credentialId && Object.keys(request).length === 1);
    const rebase = this.requiresRebase(task) && this.directRebase(task)
      && this.deps.gitlab.getBranchHeadSha && this.deps.receipts.gitCandidate;
    const mergeRequest = Boolean(task.mergeRequest)
      && (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "SLASH_REVIEW" || this.requiresUpdatedReview(task) || directApprovedMr || rebase || question
        || (task.trigger === "MR_REVIEW_VIEW_COMPARE" && task.headSha && sha.test(task.headSha) && this.deps.allowViewExplanation === true && this.modelProvider === "codex-native-oauth"
          && (!task.mergeRequest?.sourceProject || (task.mergeRequest.sourceProject.id === task.project.id
            && task.mergeRequest.sourceProject.pathWithNamespace === task.project.pathWithNamespace)))
        || (planKind === "mr-fix-plan" && this.deps.allowMrFixPlan === true && this.modelProvider === "codex-native-oauth"));
    const supportedAgentTask = task.agent === "codex"
      ? issuePlan || directApprovedIssue || mergeRequest || this.requiresProjectChangeNotice(task)
      : isAgyIssuePlan(task)
      ? issuePlan && hasSelectedSlashAgent(task) && this.apiKeyGateway(task.agent) === "gemini-apikey"
        && codingAgentAddon(this.deps, task.agent)?.login.includes("interactive") === true
      : this.apiKeyGateway(task.agent) !== undefined && Boolean(task.mergeRequest)
        && (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "SLASH_REVIEW");
    return task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace
      && supportedAgentTask
      && !task.containerId && !task.runnerExecution && (!request || hasSelectedSlashAgent(task) || question || harvestModel) && !reuse?.nativeResume
      && ((approvedMr || approvedIssue || rebase) ? !reuse?.previous?.sessionId : supportsTaskContext(task, reuse));
  }

  /** Select a configured route independently of whether the incoming task is valid for execution. */
  requiresViewTask(task: SubstrateReviewScope): boolean {
    return task.agent === "codex" && this.modelProvider === "codex-native-oauth"
      && task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace
      && ((task.trigger === "MR_REVIEW_VIEW" && this.deps.allowViewGeneration === true)
        || (task.trigger === "MR_REVIEW_VIEW_COMPARE" && this.deps.allowViewExplanation === true));
  }

  supportsViewGeneration(task: Task): boolean {
    const payload = task.payload as Record<string, unknown> | undefined;
    const source = task.mergeRequest?.sourceProject;
    const reuse = runnerContextReuseFromPayload(task.payload);
    return this.deps.allowViewGeneration === true && this.modelProvider === "codex-native-oauth"
      && Boolean(this.deps.actors.cleanup && task.mergeRequest && task.headSha && sha.test(task.headSha))
      && task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace
      && (!source || (source.id === task.project.id && source.pathWithNamespace === task.project.pathWithNamespace))
      && task.agent === "codex" && task.trigger === "MR_REVIEW_VIEW"
      && !task.containerId && !task.runnerExecution && !payload?.providerRequest && !reuse?.nativeResume;
  }

  // Only a verified result joined to the actual Actor can identify an execution.
  // Evidence collection must never turn an accepted candidate into a retried write.
  private async observeReceipt(task: Task, runId: string, observe?: ObserveReceipt): Promise<void> {
    if (!observe) return;
    try {
      const run = await this.deps.runs.get(runId);
      if (run?.runId === runId && run.taskId === task.id && run.targetSha === task.headSha && run.progress.actorUid) {
        observe(run.runId, run.progress.actorUid);
      }
    } catch { /* Missing evidence fails strict acceptance only. */ }
  }

  async dispatchViewRound(task: Task, runOwner: string, baseSha: string, round: NonNullable<SubstrateReviewInput["viewRound"]>,
    prompt: () => Promise<string>, assertClaim: () => Promise<unknown>, cancellation: AbortSignal,
    readSkills?: () => Promise<SubstrateReviewInput["skillPackages"]>, observe?: ObserveReceipt): Promise<ViewRoundReceipt> {
    const { actors, runs, receipts } = this.deps;
    if (!task.headSha || !this.supportsViewGeneration(task) || !actors.cleanup) throw new Error("Task is outside native view generation");
    const runId = substrateViewRoundRunId(task.id, round.attempt);
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(30 * 60_000)]);
    await assertClaim();
    let staged = await receipts.stagedInput(task.id, runOwner, runId);
    if (!staged) {
      const [{ targetBranch, baseSha: liveBase }, project] = await Promise.all([
        this.verifyMergeRequest(task, signal), this.verifyProject(task, signal),
      ]);
      if (baseSha !== liveBase) throw new Error("Native view no longer matches the GitLab merge base");
      const repo = project.path_with_namespace.split("/").map(encodeURIComponent).join("/");
      const skillPackages = await readSkills?.();
      staged = { targetSha: task.headSha, baseSha, targetBranch, prompt: await prompt(), outputKind: "view-round",
        ...(skillPackages ? { skillPackages } : {}),
        viewRound: round, repositoryUrl: `${this.deps.gitlabOrigin.replace(/\/$/, "")}/${repo}.git` };
      await assertClaim();
      if (!await receipts.stageInput(task.id, runOwner, runId, staged)) throw new Error("Native view round claim changed");
    }
    if (staged.skillPackages && !this.skillStore) throw new Error("Substrate view checkout cannot deliver pinned skills");
    if (staged.outputKind !== "view-round" || staged.baseSha !== baseSha || !staged.viewRound
      || staged.viewRound.viewId !== round.viewId || staged.viewRound.attempt !== round.attempt) throw new Error("Native view round changed its pinned input");
    await this.verifyMergeRequest(task, signal, staged);
    let plan: ActorRunPlan | undefined;
    for (;;) {
      signal.throwIfAborted();
      await assertClaim();
      if (!await receipts.stagedInput(task.id, runOwner, runId)) throw new Error("Native view round lost its active claim");
      const result = await receipts.result(task.id, runId);
      if (result) {
        if (result.targetSha !== staged.targetSha || (result.status !== "failed" && result.status !== "view-round-completed")) {
          throw new Error("Invalid native view round result");
        }
        const release = await actors.cleanup(runId, signal);
        if (!release || release.progress.state === "released") {
          await this.verifyMergeRequest(task, signal, staged);
          await assertClaim();
          if (!await receipts.stagedInput(task.id, runOwner, runId)) throw new Error("Native view round is no longer current");
          await this.observeReceipt(task, runId, observe);
          return result;
        }
      } else {
        const prior = await runs.get(runId);
        if (prior?.progress.state === "cleanup" || prior?.progress.state === "released") {
          throw new Error("Native view Actor was released without a result");
        }
        if (prior?.progress.state !== "running") {
          plan ??= { ...await this.deps.plan(task, prior, signal), taskId: task.id, runId, targetSha: staged.targetSha };
          await assertClaim();
          if (!await receipts.stagedInput(task.id, runOwner, runId)) throw new Error("Native view round cannot start without an active claim");
          try { await actors.start(plan, signal); }
          catch (error) {
            if (!(error instanceof SubstrateControlError) || !RETRYABLE_CONTROL_ERRORS.has(error.code)) {
              throw new ExecutionPreparationError("runner-start", error);
            }
          }
        }
      }
      await delay(1000, undefined, { signal });
    }
  }

  async resolveIssueHead(task: Task, signal: AbortSignal): Promise<{ targetBranch: string; targetSha: string }> {
    const { targetBranch } = await this.verifyIssueTarget(task, signal);
    const targetSha = await this.deps.gitlab.getBranchHeadSha!(task.project.id, targetBranch);
    signal.throwIfAborted();
    if (!sha.test(targetSha)) throw new Error("GitLab default branch has no valid commit for the Substrate Issue plan");
    return { targetBranch, targetSha };
  }

  async dispatch(task: Task, runOwner: string, prompt: ReviewPrompt, assertClaim: (phase?: "review-browser-start") => Promise<unknown>,
    cancellation: AbortSignal, projectInput?: ProjectReferenceInput,
    readSkills?: () => Promise<SubstrateReviewInput["skillPackages"]>,
    gitIdentity?: SubstrateReviewInput["gitIdentity"],
    viewExplanation?: SubstrateReviewInput["viewExplanation"],
    onWorkerWait?: (waiting: boolean) => Promise<void>,
    onProgress?: (message: string) => Promise<void>, observe?: ObserveReceipt, tools?: ReviewTools): Promise<SubstrateReviewResult
      | { status: "git-candidate"; targetSha: string; candidate: SubstrateGitCandidate }> {
    if (!this.supports(task)) throw new Error("Task is outside the Substrate review trial");
    if (this.supportedAgyPatch(task) === "publish") throw new Error("AGY publication cannot start an Actor");
    const started = Date.now();
    const deadline = AbortSignal.timeout(30 * 60_000);
    const signal = AbortSignal.any([cancellation, deadline]);
    let phase = "";
    let detail = "";
    let since = started;
    let lastLog = started;
    const timing = (now: number) =>
      `${phase}（本阶段 ${Math.floor((now - since) / 1000)} 秒，累计 ${Math.floor((now - started) / 1000)} 秒）`;
    const progress = async (next: string, nextDetail = "", suppressHeartbeat = false) => {
      const now = Date.now();
      const previous = phase && next !== phase ? `，上一阶段「${phase}」耗时 ${Math.floor((now - since) / 1000)} 秒` : "";
      const detailChanged = next === phase && nextDetail !== detail;
      if (next !== phase) {
        phase = next;
        detail = nextDetail;
        since = now;
      } else if (detailChanged) {
        detail = nextDetail;
      } else if (suppressHeartbeat || now - lastLog < 60_000) return;
      lastLog = now;
      const suffix = detail ? ` — ${detail}` : "";
      await onProgress?.(`Substrate ${timing(now)}${previous}${suffix}`).catch(() => undefined);
    };
    try {
      await progress("准备任务输入");
      const result = await this.dispatchRun(task, runOwner, prompt, assertClaim, signal, progress,
        projectInput, readSkills, gitIdentity, viewExplanation, onWorkerWait, tools);
      if (result.targetSha === task.headSha) await this.observeReceipt(task, task.id, observe);
      return result;
    } catch (error) {
      if (deadline.aborted && signal.reason === deadline.reason && !cancellation.aborted) {
        throw new Error(`Substrate 任务超过 30 分钟总时限，最后阶段为${timing(Date.now())}`, { cause: error });
      }
      throw error;
    }
  }

  private async dispatchRun(task: Task, runOwner: string, prompt: ReviewPrompt, assertClaim: (phase?: "review-browser-start") => Promise<unknown>,
    signal: AbortSignal, progress: (phase: string, detail?: string, suppressHeartbeat?: boolean) => Promise<void>,
    projectInput?: ProjectReferenceInput,
    readSkills?: () => Promise<SubstrateReviewInput["skillPackages"]>,
    gitIdentity?: SubstrateReviewInput["gitIdentity"],
    viewExplanation?: SubstrateReviewInput["viewExplanation"],
    onWorkerWait?: (waiting: boolean) => Promise<void>, tools?: ReviewTools): Promise<SubstrateReviewResult
      | { status: "git-candidate"; targetSha: string; candidate: SubstrateGitCandidate }> {
    if (!task.headSha) throw new Error("Substrate task has no head SHA");
    const { receipts, runs, actors } = this.deps;
    const runId = task.id;
    const approvedMr = this.requiresApprovedMrImplementation(task);
    const approvedIssue = this.requiresApprovedIssueImplementation(task);
    const rebase = this.requiresRebase(task);
    const writesCandidate = approvedMr || approvedIssue || rebase;
    const explanation = task.trigger === "MR_REVIEW_VIEW_COMPARE";
    if (explanation && !viewExplanation) throw new Error("Native comparison input is missing");
    const direct = isNativeDirectMr(task) || task.trigger === "ISSUE_PLANNED_IMPLEMENTATION";
    const outputKind = explanation ? "view-explanation" : task.trigger === "SESSION_ASK" ? "public-answer" : rebase ? (task.trigger === "CI_COMMITS" ? "commits" : "rebase") : direct ? (approvedMr ? "direct-mr-implementation" : "direct-issue-implementation")
      : approvedMr ? "approved-mr-implementation" : approvedIssue ? "approved-issue-implementation" : substratePlanKind(task);
    const issuePlan = outputKind === "issue-plan" || approvedIssue;
    const harvest = task.trigger === "PROFILE_HARVEST";
    const notice = harvest || task.trigger === "PROFILE_CHANGE_NOTICE";
    await assertClaim();
    if (writesCandidate) {
      const saved = await receipts.gitCandidate!(task.id, runOwner, runId);
      if (saved) {
        await onWorkerWait?.(false);
        return { status: "git-candidate", targetSha: saved.targetSha, candidate: saved };
      }
    }
    const profileProject = notice ? await this.verifyProject(task, signal) : undefined;
    const changeNotice = notice ? projectInput : undefined;
    if (notice && (!changeNotice || Boolean(changeNotice.harvest) !== harvest || !profileProject?.default_branch || profileProject.default_branch !== task.project.defaultBranch)) {
      throw new Error("Project notice no longer matches its fixed GitLab project reference");
    }
    let staged = await receipts.stagedInput(task.id, runOwner, runId);
    let restoreTools = staged?.projectToolSettings;
    if (!staged) {
      const rebaseTarget = rebase ? await this.verifyRebase(task, signal) : undefined;
      const issueTarget = issuePlan ? await this.verifyIssueTarget(task, signal) : undefined;
      const target: { baseSha: string; targetBranch: string; sourceBranch?: string } = profileProject
        ? { baseSha: task.headSha, targetBranch: profileProject.default_branch! }
        : explanation ? { targetBranch: task.mergeRequest!.targetBranch, baseSha: task.headSha }
        : issueTarget ?? rebaseTarget ?? await this.verifyMergeRequest(task, signal);
      const { baseSha: gitlabBase, targetBranch } = target;
      const project = profileProject ?? issueTarget?.project ?? await this.verifyProject(task, signal);
      const repo = project.path_with_namespace.split("/").map(encodeURIComponent).join("/");
      const repositoryUrl = `${this.deps.gitlabOrigin.replace(/\/$/, "")}/${repo}.git`;
      const projectEnvironmentRevision = task.agent === "codex" &&
        (this.requiresInitialReview(task) || this.requiresUpdatedReview(task))
        ? await this.deps.projectEnvironmentRevision?.(task.project.id) : undefined;
      const promptText = task.trigger === "SLASH_REVIEW" ? await prompt(target.sourceBranch) : await prompt();
      const projectToolSettings = tools?.snapshot();
      const skillPackages = await readSkills?.();
      staged = { baseSha: approvedMr ? task.headSha : gitlabBase, targetBranch, targetSha: task.headSha, repositoryUrl, prompt: promptText,
        ...(projectEnvironmentRevision && { projectEnvironmentRevision }),
        ...(projectToolSettings && { projectToolSettings }),
        ...(skillPackages ? { skillPackages } : {}),
        ...(rebaseTarget ? { sourceBranch: rebaseTarget.sourceBranch, gitIdentity } : {}),
        ...(commitsWithRebase(task) ? { commitsRebase: true as const } : {}),
        ...(direct ? directWriteBinding(task) : approvedMr || approvedIssue ? { approvedPlan: nativeApprovalBinding(task) } : {}),
        ...(approvedMr ? { sourceBranch: task.mergeRequest!.sourceBranch } : {}),
        ...(viewExplanation ? { viewExplanation } : {}),
        ...(outputKind ? { outputKind } : {}), ...(issuePlan ? { issueIid: task.issue!.iid } : {}),
        ...(this.deps.usesPlaywright?.(task) ? { browserArtifactsVersion: 1 as const } : {}),
        ...(task.trigger === "MR_UPDATED_REVIEW" ? { reviewMode: "updated" as const } : {}),
        ...(changeNotice ? { workspaceKind: "project-reference" as const, ...(changeNotice.harvest
          ? { profileHarvest: { projectId: task.project.id, projectPath: task.project.pathWithNamespace, inputJson: changeNotice.inputJson } }
          : { changeNotice: { projectId: task.project.id, projectPath: task.project.pathWithNamespace, ...changeNotice } }) } : {}) };
      await assertClaim();
      if (!await receipts.stageInput(task.id, runOwner, runId, staged)) throw new Error("Substrate review input claim changed");
    }
    if (staged.skillPackages && (!this.skillStore || notice)) throw new Error("Substrate checkout cannot deliver pinned skills");
    const browserReview = staged.browserArtifactsVersion && usesVisualVerificationRules(task);
    let storeClaim: ReviewStoreClaim | undefined;
    if (staged.outputKind !== outputKind) throw new Error("Substrate task changed its pinned output kind");
    if (notice) {
      if (staged.workspaceKind !== "project-reference" || staged.targetBranch !== profileProject?.default_branch
        || (harvest ? staged.profileHarvest : staged.changeNotice)?.inputJson !== changeNotice?.inputJson
        || staged.changeNotice?.mergeRequestIid !== changeNotice?.mergeRequestIid) throw new Error("Saved project notice evidence changed");
    } else if (!explanation && !issuePlan && !rebase) {
      const { baseSha, startSha } = await this.verifyMergeRequest(task, signal, staged);
      storeClaim = { runOwner, baseSha, startSha };
    } else await (explanation ? this.verifyProject(task, signal) : issuePlan ? this.verifyIssueTarget(task, signal, staged) : rebase ? this.verifyRebase(task, signal, staged) : this.verifyMergeRequest(task, signal, staged));
    let plan: (ActorRunPlan & Pick<ReviewLaunchPlan, "continuation" | "assertTestEgress">) | undefined;
    let managerWaitSince: number | undefined;
    let lastLivenessCheckAt = 0;
    const ACTOR_LIVENESS_CHECK_INTERVAL_MS = 15_000;
    for (;;) {
      signal.throwIfAborted();
      await assertClaim();
      if (!await receipts.stagedInput(task.id, runOwner, runId)) throw new Error("Substrate review lost its active task claim");
      if (writesCandidate) {
        const saved = await receipts.gitCandidate!(task.id, runOwner, runId);
        if (saved) {
          await onWorkerWait?.(false);
          return { status: "git-candidate", targetSha: saved.targetSha, candidate: saved };
        }
      }
      const result = await receipts.result(task.id, runId);
      if (result) {
        await progress("校验返回结果");
        if (result.targetSha !== staged.targetSha) throw new Error("Substrate review result targets a different GitLab commit");
        if (result.status !== "failed" && (writesCandidate || (result.status === "planned") !== (outputKind === "mr-fix-plan" || outputKind === "issue-plan")
          || (result.status === "explained") !== explanation
          || (result.status === "answered") !== (outputKind === "public-answer")
          || (result.status === "profile-draft") !== (notice && !harvest)
          || (result.status === "profile-harvest") !== harvest)) {
          throw new Error("Substrate task result does not match its pinned output kind");
        }
        if (notice) {
          const current = await this.verifyProject(task, signal);
          if (current.default_branch !== staged.targetBranch) throw new Error("GitLab default branch changed before the project notice was reported");
        } else await (explanation ? this.verifyProject(task, signal) : issuePlan ? this.verifyIssueTarget(task, signal, staged) : rebase ? this.verifyRebase(task, signal, staged) : this.verifyMergeRequest(task, signal, staged));
        await assertClaim();
        await onWorkerWait?.(false);
        return result;
      }
      const prior = await runs.get(runId);
      if (prior?.progress.state === "cleanup" || prior?.progress.state === "released") throw new Error("Substrate review Actor was released without a result");
      if (restoreTools) {
        await tools?.prepare(restoreTools);
        restoreTools = undefined;
      }
      if (prior?.progress.state !== "running") {
        if (!plan) {
          await progress("准备沙箱");
          const { refreshAfterStore, ...selected } = await this.deps.plan(task, prior, signal, storeClaim, progress);
          if (refreshAfterStore) await progress(selected.sourceCache
            ? "依赖缓存命中，准备启动沙箱" : "未取得依赖缓存，准备启动普通沙箱");
          if ((selected.sourceCache || refreshAfterStore) && (await this.verifyMergeRequest(task, signal, staged)).startSha !== storeClaim?.startSha) {
            throw new Error("Prepared Substrate review diff changed before launch");
          }
          plan = { ...selected, taskId: task.id, runId, targetSha: staged.targetSha };
        }
        try {
          const { continuation, assertTestEgress, ...runPlan } = plan;
          const checkOwner = async () => {
            await continuation?.assertApproved();
            await assertTestEgress?.();
            if (browserReview) await assertClaim("review-browser-start");
            else await assertClaim();
            if (!await receipts.stagedInput(task.id, runOwner, runId)) throw new Error("Substrate review cannot start without its active task claim");
          };
          let run;
          if (continuation) {
            if (!actors.resumeExistingReview) throw new Error("Original Substrate review reservation is unavailable");
            run = await actors.resumeExistingReview(runPlan, continuation.original, signal, checkOwner);
          } else {
            const start = !prior && runPlan.sourceCache ? { ...runPlan, checkCacheBeforeReserve: true } : runPlan;
            run = await actors.start(start, signal, checkOwner);
          }
          await progress(run?.capacityWait ? "等待 Worker 容量" :
            run?.progress.state === "running" ? "等待沙箱返回结果" : "启动沙箱");
          if (run?.capacityWait) await onWorkerWait?.(true);
          else if (run?.progress.state === "running") await onWorkerWait?.(false);
        } catch (error) {
          if (error instanceof ActorCacheUnavailable && plan.sourceCache && !prior && !await runs.get(runId)) {
            // The Tag expired before reservation. Never change an existing run
            // or retry a cache failure after any Actor side effect.
            await progress("依赖缓存已失效，准备启动普通沙箱");
            plan = { ...await this.deps.plan(task, undefined, signal), taskId: task.id, runId, targetSha: staged.targetSha };
            await this.verifyMergeRequest(task, signal, staged);
            continue;
          }
          if (!(error instanceof SubstrateControlError) || !RETRYABLE_CONTROL_ERRORS.has(error.code)) {
            throw new ExecutionPreparationError("runner-start", error);
          }
          await progress("重试启动沙箱");
        }
      } else {
        if (actors.checkRunning && Date.now() - lastLivenessCheckAt >= ACTOR_LIVENESS_CHECK_INTERVAL_MS) {
          lastLivenessCheckAt = Date.now();
          const liveness = await actors.checkRunning(prior, signal).catch(() => undefined);
          if (liveness && !liveness.alive) {
            // Re-check via the normal completion validation path if Manager posted right before exiting.
            if ((writesCandidate && await receipts.gitCandidate!(task.id, runOwner, runId))
              || await receipts.result(task.id, runId)) {
              continue;
            }
            throw new Error(`Substrate 沙箱 Actor 已异常退出或被回收（${liveness.reason}，可能触发 OOM 或节点驱逐），未收到任务结果`);
          }
        }
        const diag = await receipts.waitDiagnostics?.(task.id, runId).catch(() => undefined);
        if (diag?.managerReady === false) {
          managerWaitSince ??= Date.now();
          const waitedSec = Math.floor((Date.now() - managerWaitSince) / 1000);
          if (Date.now() - managerWaitSince >= MANAGER_READY_TIMEOUT_MS) {
            const timeout = new Error(`Substrate 沙箱 Manager 启动超时（已运行 ${waitedSec} 秒仍未注册 managerKey，可能镜像版本不匹配、启动校验失败或容器已退出）`);
            throw new ExecutionPreparationError("runner-start", Object.assign(timeout, { code: "ETIMEDOUT" }));
          }
        } else if (diag?.managerReady === true) {
          managerWaitSince = undefined;
        }
        const detail = diag === undefined ? ""
          : diag.managerReady ? "Manager 已就绪（运行中，等待沙箱提交结果）"
          : "Manager 尚未就绪（未注册 managerKey，可能仍在拉取镜像、启动容器或启动校验失败退出）";
        const activeRecently = diag?.managerReady === true && diag.lastActivityAt !== undefined
          && Date.now() - diag.lastActivityAt.getTime() < 180_000;
        await progress("等待沙箱返回结果", detail, activeRecently);
        await onWorkerWait?.(false);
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

  async verifyScopedMrPublication(task: Task, signal: AbortSignal) {
    if (!this.deps.scopedMrImplementation) return;
    if (task.trigger !== "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || !matchesScopedMr(this.deps.scopedMrImplementation, task)) {
      throw new Error("Native implementation no longer matches its scoped MR approval");
    }
    await Promise.all([this.verifyProject(task, signal), this.verifyMergeRequest(task, signal)]);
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

  private directRebase(task: SubstrateReviewScope) {
    const refs = frozenRebaseRefs(task);
    if (!refs || refs.sourceProject.id !== refs.targetProject.id ||
      refs.sourceProject.pathWithNamespace !== refs.targetProject.pathWithNamespace) return undefined;
    return refs;
  }

  private async verifyRebase(task: Task, signal: AbortSignal, staged?: SubstrateReviewInput) {
    const refs = this.directRebase(task);
    if (!refs) throw new Error("Native rebase requires an exact direct merge request");
    const [mr, targetHead, sourceHead] = await Promise.all([
      this.deps.gitlab.getMergeRequest(task.project.id, task.mergeRequest!.iid, signal),
      this.deps.gitlab.getBranchHeadSha!(task.project.id, refs.targetBranch),
      task.trigger === "CI_COMMITS" ? this.deps.gitlab.getBranchHeadSha!(task.project.id, refs.sourceBranch, signal) : undefined,
    ]);
    signal.throwIfAborted();
    // A new /ci-commits can arrive before GitLab refreshes the MR diff. Both the
    // MR's current revision and its live source branch must match the command.
    const sourceMatches = task.trigger === "CI_COMMITS"
      ? (mr.sha ?? mr.diff_refs?.head_sha) === refs.sourceSha && sourceHead === refs.sourceSha
      : mr.diff_refs?.head_sha === refs.sourceSha;
    if (mr.state !== "opened" || mr.iid !== task.mergeRequest!.iid || mr.source_project_id !== task.project.id
      || mr.target_project_id !== task.project.id || mr.source_branch !== refs.sourceBranch || mr.target_branch !== refs.targetBranch
      || !sourceMatches || targetHead !== refs.targetSha
      || (staged && (staged.targetSha !== refs.sourceSha || staged.baseSha !== refs.targetSha))) {
      throw new Error("GitLab changed the original rebase source or target");
    }
    return { baseSha: refs.targetSha, targetBranch: refs.targetBranch, sourceBranch: refs.sourceBranch };
  }

  private async verifyMergeRequest(task: Task, signal: AbortSignal, staged?: SubstrateReviewInput) {
    const details = await this.deps.gitlab.getMergeRequest(task.project.id, task.mergeRequest!.iid, signal);
    const baseSha = details.diff_refs?.base_sha;
    const targetBranch = details.target_branch;
    const approvedMr = this.requiresApprovedMrImplementation(task);
    const agyPlan = this.supportedAgyPatch(task) === "plan";
    if (details.state !== "opened" || details.iid !== task.mergeRequest!.iid || details.project_id !== task.project.id
      || details.source_project_id !== task.project.id || details.diff_refs?.head_sha !== task.headSha
      || (this.deps.scopedMrImplementation && (details.draft !== true || details.target_project_id !== task.project.id
        || details.source_branch !== this.deps.scopedMrImplementation.sourceBranch))
      || ((approvedMr || agyPlan || task.trigger === "MR_UPDATED_REVIEW") && details.source_branch !== task.mergeRequest!.sourceBranch)
      || ((approvedMr || agyPlan) && details.target_project_id !== task.project.id)
      || (details.sha && details.sha !== task.headSha) || !targetBranch || targetBranch !== task.mergeRequest!.targetBranch
      || !baseSha || !sha.test(baseSha) || (staged && (staged.baseSha !== (approvedMr ? task.headSha : baseSha) || staged.targetBranch !== targetBranch
        || (approvedMr && staged.sourceBranch !== details.source_branch)))) {
      throw new Error("GitLab merge request no longer matches the pinned Substrate review");
    }
    // MR diff metadata may lag a push. The isolated implementation cannot query the remote itself.
    if (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION"
      && (!this.deps.gitlab.getBranchHeadSha || !details.source_branch
        || await this.deps.gitlab.getBranchHeadSha(task.project.id, details.source_branch) !== task.headSha)) {
      throw new Error("GitLab source branch no longer matches the approved Substrate MR plan");
    }
    return { baseSha, startSha: details.diff_refs?.start_sha ?? baseSha, targetBranch, sourceBranch: details.source_branch };
  }
}
