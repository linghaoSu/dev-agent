import { approvedBrowser, cancelledUpload, sealIdentity } from "./browser-seal.ts";
import { activityLogs, reviewActivity, liveActivity, summary } from "./review-activity.ts";
import { nativeViewExplanationInputBytes } from "./view-explanation-input.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { agyPlanFailureCodes, agyPlanFailureMessages, isAgyPlanFailure, reviewModelFailureMessages } from "@ci-agent/shared";
import { z } from "zod";
import { projectToolTaskSettings } from "../../project-tools.ts";
import { stageBrowserRecording } from "./browser-recording.ts";
import { parseBrowserBundle, stageBrowserBundle, type BrowserBundle } from "./browser-artifacts.ts";
import { reviewSkillPackages } from "./review-skills.ts";
import { isManagerPublicKey, verifyManagerProof, type ManagerProof } from "./review-manager-proof.ts";
import type { NativePreviewBinding } from "./browser-preview.ts";
import type { ScopedMrImplementation } from "./review-config.ts";

export const substrateRunId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const text = z.string().min(1).max(64 * 1024);
const runnerRequestBytes = 1024 * 1024;
const viewRoundAttempt = z.string().regex(/^[A-Za-z0-9_-]{1,50}$/);
const viewRoundFilePath = /^(?:(?:diff-manifest|context|previous|plan-manifest)\.json|groups\/[A-Za-z0-9_-]{1,128}\/(?:diff-manifest|context)\.json)$/;

export function substrateViewRoundRunId(taskId: string, attempt: string): string {
  return `view-${createHash("sha256").update(JSON.stringify([taskId, viewRoundAttempt.parse(attempt)])).digest("hex")}`;
}
const reviewInput = z.object({
  targetSha: sha, baseSha: sha, targetBranch: z.string().min(1).max(255),
  skillPackages: reviewSkillPackages.optional(),
  prompt: z.string().min(1).max(runnerRequestBytes),
  outputKind: z.enum(["view-round", "view-explanation", "public-answer", "mr-fix-plan", "issue-plan", "rebase", "commits", "approved-mr-implementation", "approved-issue-implementation",
    "direct-mr-implementation", "direct-issue-implementation"]).optional(),
  directActorId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  directNoteId: z.string().min(1).max(128).optional(),
  issueIid: z.number().int().positive().max(2147483647).optional(),
  viewRound: z.object({
    viewId: z.string().min(1).max(128),
    attempt: viewRoundAttempt,
    files: z.record(z.string().regex(viewRoundFilePath), z.string().max(512 * 1024)).refine(files =>
      Object.keys(files).length <= 8 && Buffer.byteLength(JSON.stringify(files)) <= 768 * 1024,
    "View round files exceed their count or byte budget"),
  }).strict().optional(),
  viewExplanation: z.object({
    fromId: z.string().min(1).max(128),
    toId: z.string().min(1).max(128),
    text: z.string().min(1).max(nativeViewExplanationInputBytes),
  }).strict().optional(),
  browserArtifactsVersion: z.literal(1).optional(),
  projectEnvironmentRevision: z.string().uuid().optional(),
  projectToolSettings: projectToolTaskSettings.optional(),
  reviewMode: z.literal("updated").optional(),
  commitsRebase: z.literal(true).optional(),
  sourceBranch: z.string().min(1).max(255).optional(),
  approvedPlan: z.object({ artifactId: z.string().min(1).max(128), planHash: z.string().regex(/^[a-f0-9]{64}$/),
    approvalNoteId: z.string().min(1).max(128), approverUserId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }).strict().optional(),
  gitIdentity: z.object({
    name: z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/),
    email: z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/),
  }).strict().optional(),
  workspaceKind: z.literal("project-reference").optional(),
  profileHarvest: z.object({
    projectId: z.number().int().positive(), projectPath: z.string().min(1).max(1024),
    inputJson: z.string().min(1).max(2 * 1024 * 1024),
  }).strict().optional(),
  changeNotice: z.object({
    projectId: z.number().int().positive(), projectPath: z.string().max(1024),
    mergeRequestIid: z.number().int().positive(), inputJson: z.string().max(2 * 1024 * 1024),
  }).strict().optional(),
  repositoryUrl: z.string().max(2048).refine(value => {
    const url = URL.parse(value);
    return !!url && url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  }),
}).strict().refine(({ outputKind, viewExplanation, baseSha, targetSha }) => outputKind === "view-explanation"
  ? viewExplanation !== undefined && viewExplanation.fromId !== viewExplanation.toId
    && Buffer.byteLength(viewExplanation.text) <= nativeViewExplanationInputBytes && baseSha === targetSha
  : viewExplanation === undefined, "Comparison explanation input must match the newer view")
  .refine(({ outputKind, viewRound }) => (outputKind === "view-round") === (viewRound !== undefined),
    "View generation input must identify a round")
  .refine(({ reviewMode, outputKind }) => !reviewMode || !outputKind, "Plans cannot use updated review mode")
  .refine(({ commitsRebase, outputKind }) => !commitsRebase || outputKind === "commits", "Commits rebase option requires commits outputKind")
  .refine(({ outputKind, issueIid, baseSha, targetSha }) =>
  outputKind === "issue-plan" || outputKind === "approved-issue-implementation" || outputKind === "direct-issue-implementation"
    ? issueIid !== undefined && baseSha === targetSha : issueIid === undefined,
  "Issue plans must identify the issue and the exact single base commit")
  .refine(({ outputKind, sourceBranch, gitIdentity, approvedPlan, targetSha, baseSha, directActorId, directNoteId }) => {
    if (outputKind === "direct-mr-implementation" || outputKind === "direct-issue-implementation") {
      const mr = outputKind === "direct-mr-implementation";
      return !!directActorId && !!directNoteId === mr && !!sourceBranch === mr && !gitIdentity && !approvedPlan
        && targetSha.length === 40 && baseSha === targetSha;
    }
    if (directActorId || directNoteId) return false;
    if (outputKind === "rebase" || outputKind === "commits") return !!sourceBranch && !!gitIdentity && !approvedPlan && targetSha.length === 40 && baseSha.length === 40;
    if (outputKind === "approved-mr-implementation") return !!sourceBranch && !!approvedPlan && !gitIdentity && targetSha.length === 40 && baseSha === targetSha;
    if (outputKind === "approved-issue-implementation") return !!approvedPlan && !sourceBranch && !gitIdentity && targetSha.length === 40 && baseSha === targetSha;
    return !sourceBranch && !gitIdentity && !approvedPlan;
  }, "Candidate tasks require fixed Git input and scoped authorization")
  .refine(({ targetSha, prompt }) =>
  Buffer.byteLength(JSON.stringify({ targetSha, prompt })) <= runnerRequestBytes, "Input exceeds the Coding Runner request limit")
  .refine(({ workspaceKind, changeNotice, profileHarvest, reviewMode, outputKind, targetSha, baseSha }) => {
    if (!workspaceKind) return !changeNotice && !profileHarvest;
    const profile = changeNotice ?? profileHarvest;
    if (!profile || (changeNotice && profileHarvest) || reviewMode || outputKind || targetSha !== baseSha
      || Buffer.byteLength(profile.inputJson) > 2 * 1024 * 1024) return false;
    try {
      const value = JSON.parse(profile.inputJson);
      if (profileHarvest) return value?.version === 1 && value.project?.id === profileHarvest.projectId
        && value.project.path === profileHarvest.projectPath && Array.isArray(value.window?.mergeRequests)
        && ["rules", "comments", "rejectedFindings", "fixRewrites", "repliesToClassify"].every(key => Array.isArray(value[key]));
      return !!changeNotice && value && value.mergeRequest?.iid === changeNotice.mergeRequestIid && Array.isArray(value.changes);
    } catch { return false; }
  }, "Invalid project reference input");

const nativeUsage = z.object({ input_tokens: z.number().int().nonnegative(), cached_input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative() }).strict().optional();

export function isApprovedImplementationOutputKind(kind: string | null | undefined): boolean {
  return kind === "approved-mr-implementation" || kind === "approved-issue-implementation";
}

export function isImplementationOutputKind(kind: string | null | undefined): boolean {
  return isApprovedImplementationOutputKind(kind)
    || kind === "direct-mr-implementation" || kind === "direct-issue-implementation";
}

const finalAnswerFailure = z.enum(["missing", "unreadable", "declined", "unexpected-format"]);
const implementationDeclineReason = z.enum([
  "implementation-incomplete", "verification-failed", "verification-unavailable", "unsafe-or-unclear",
]);
const implementationDeclineReasons: Record<z.infer<typeof implementationDeclineReason>, string> = {
  "implementation-incomplete": "实施尚未完成",
  "verification-failed": "必要验证未通过",
  "verification-unavailable": "必要验证无法运行",
  "unsafe-or-unclear": "变更不安全或要求不明确",
};

export const substrateReviewResult = z.discriminatedUnion("status", [
  z.object({ targetSha: sha, status: z.literal("completed"), activity: reviewActivity.optional(), review: z.object({
    changeSummary: text.optional(),
    resolvedDiscussions: z.array(z.object({
      discussionId: z.string().trim().min(1).max(128),
      evidence: z.string().trim().min(1).max(2000),
    }).strict()).max(30).optional(),
    comments: z.array(z.object({
      title: text.optional(), body: text, category: text.optional(), severity: text.optional(),
      path: text.optional(), line: z.number().int().positive().optional(),
    }).strict()).max(200),
  }).strict() }).strict(),
  z.object({
    targetSha: sha, status: z.literal("explained"), activity: reviewActivity.optional(),
    explanation: z.string().trim().min(1).max(256 * 1024),
    usage: nativeUsage,
  }).strict(),
  z.object({
    targetSha: sha, status: z.literal("view-round-completed"), activity: reviewActivity.optional(),
    answer: z.string().min(1).max(256 * 1024), usage: nativeUsage,
  }).strict(),
  z.object({ targetSha: sha, status: z.literal("answered"), activity: reviewActivity.optional(), markdown: z.string().trim().min(1).max(256 * 1024) }).strict(),
  z.object({ targetSha: sha, status: z.literal("planned"), activity: reviewActivity.optional(), markdown: z.string().trim().min(1).max(256 * 1024) }).strict(),
  z.object({ targetSha: sha, status: z.literal("profile-harvest"), activity: reviewActivity.optional(), draft: z.string().trim().min(1).max(512 * 1024), usage: nativeUsage }).strict(),
  z.object({ targetSha: sha, status: z.literal("profile-draft"), activity: reviewActivity.optional(), draft: z.string().trim().min(1).max(512 * 1024) }).strict(),
  z.object({ targetSha: sha, status: z.literal("failed"), activity: reviewActivity.optional(), exitCode: z.number().int().min(1).max(255).optional(),
    stage: z.enum(["checkout", "runner-start", "runner-receipt", "process", "model", "model-access", "model-unavailable",
      "final-answer", "review-json", "review-schema", "candidate", "browser-start", "browser-artifacts", ...agyPlanFailureCodes] as const).optional(),
    finalAnswerFailure: finalAnswerFailure.optional(), declineReason: implementationDeclineReason.optional() }).strict(),
]).refine(result => result.status !== "failed" || !result.finalAnswerFailure
  || (result.stage === "final-answer" && result.exitCode === undefined),
"Final answer failure detail requires a successful Runner exit and the final-answer stage")
  .refine(result => result.status !== "failed" || !result.declineReason || result.finalAnswerFailure === "declined",
    "An Issue decline reason requires an explicit refusal");

const candidateCommit = z.string().regex(/^[a-f0-9]{40}$/);
const bundleLimit = 8 * 1024 * 1024;
const bundleEncodedLimit = Math.ceil(bundleLimit * 4 / 3);
export const substrateGitCandidateBodyLimit = bundleEncodedLimit + 2048;
export const substrateGitCandidateReceipt = z.object({
  targetSha: candidateCommit, baseSha: candidateCommit, candidateSha: candidateCommit, candidateTree: candidateCommit,
  bundleSha256: z.string().regex(/^[a-f0-9]{64}$/), bundle: z.string().max(bundleEncodedLimit),
}).strict();
export type SubstrateGitCandidateReceipt = z.infer<typeof substrateGitCandidateReceipt>;

export type SubstrateReviewInput = z.infer<typeof reviewInput>;
export type SubstrateReviewDiscovery = Omit<SubstrateReviewInput, "approvedPlan" | "directActorId" | "directNoteId" | "projectToolSettings"> & {
  runId: string; actorUid: string; supportsReviewActivity?: true; supportsLiveReviewActivity?: true;
  supportsProjectTools?: true; supportsAgyPlanFailure?: true;
  approvedPlan?: Pick<NonNullable<SubstrateReviewInput["approvedPlan"]>, "artifactId" | "planHash">;
};
export type SubstrateReviewResult = z.infer<typeof substrateReviewResult>;
export interface SubstrateActorIdentity { atespace: string; name: string; uid: string; epoch?: string; }
export type SubstrateReviewGateway = "codex-native-oauth" | "claude-apikey" | "gemini-apikey" | "agy-native-oauth";
export interface SubstrateReviewModelBinding { agentAddon?: string; runId: string; taskId: string; model: string; credentialId: string; }
export interface AdditionalReviewProject { id: number; pathWithNamespace: string; allowUpdatedReview?: boolean; }
export interface CodexModelState extends SubstrateReviewModelBinding {
  project?: { id: number; pathWithNamespace: string };
  targetSha: string;
  managerKey: string;
  native: boolean;
  detached: boolean;
}
type ReceiptDb = Pick<PrismaClient, "$transaction" | "$queryRaw" | "substrateReviewReceipt">;

const approvedMrReceipt = Prisma.sql`task.trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION'
  AND receipt.input->>'outputKind' = 'approved-mr-implementation'
  AND task."sourceBranch" = receipt.input->>'sourceBranch'
  AND task."targetBranch" = receipt.input->>'targetBranch'
  AND receipt.input#>>'{approvedPlan,artifactId}' = task."payloadJson"#>>'{approvedPlan,artifactId}'
  AND receipt.input#>>'{approvedPlan,planHash}' = task."payloadJson"#>>'{approvedPlan,planHash}'
  AND receipt.input#>>'{approvedPlan,approvalNoteId}' = task."payloadJson"#>>'{approvedPlan,approvalNoteId}'
  AND receipt.input#>'{approvedPlan,approverUserId}' = task."approvalActorJson"->'gitlabUserId'
  AND EXISTS (
    SELECT 1 FROM "MergeRequestPlanArtifact" AS artifact
    WHERE artifact.id = receipt.input#>>'{approvedPlan,artifactId}'
      AND artifact."planHash" = receipt.input#>>'{approvedPlan,planHash}'
      AND artifact."approvalNoteId" = receipt.input#>>'{approvedPlan,approvalNoteId}'
      AND artifact."approvalActorJson"->'gitlabUserId' = receipt.input#>'{approvedPlan,approverUserId}'
      AND artifact."approvedAt" IS NOT NULL
      AND artifact."implementationTaskId" = task.id AND artifact."approvalStatus" = 'APPROVED'
      AND artifact."projectId" = task."projectId" AND artifact."mergeRequestIid" = task."mergeRequestIid"
      AND artifact."headSha" = task."headSha" AND artifact.generation = task.generation
      AND artifact."sourceBranch" = task."sourceBranch" AND artifact."targetBranch" = task."targetBranch"
  )`;
const approvedIssueReceipt = Prisma.sql`task.trigger = 'ISSUE_PLAN_APPROVED_IMPLEMENTATION'
  AND receipt.input->>'outputKind' = 'approved-issue-implementation'
  AND task."issueIid"::text = receipt.input->>'issueIid'
  AND task."payloadJson"->>'substrateIssueBranch' = receipt.input->>'targetBranch'
  AND receipt.input#>>'{approvedPlan,artifactId}' = task."payloadJson"#>>'{approvedPlan,artifactId}'
  AND receipt.input#>>'{approvedPlan,planHash}' = task."payloadJson"#>>'{approvedPlan,planHash}'
  AND receipt.input#>>'{approvedPlan,approvalNoteId}' = task."payloadJson"#>>'{approvedPlan,approvalNoteId}'
  AND receipt.input#>'{approvedPlan,approverUserId}' = task."approvalActorJson"->'gitlabUserId'
  AND EXISTS (
    SELECT 1 FROM "IssuePlanArtifact" AS artifact
    WHERE artifact.id = receipt.input#>>'{approvedPlan,artifactId}'
      AND artifact."planHash" = receipt.input#>>'{approvedPlan,planHash}'
      AND artifact."approvalNoteId" = receipt.input#>>'{approvedPlan,approvalNoteId}'
      AND artifact."approvalActorJson"->'gitlabUserId' = receipt.input#>'{approvedPlan,approverUserId}'
      AND artifact."approvedAt" IS NOT NULL
      AND artifact."implementationTaskId" = task.id AND artifact."approvalStatus" = 'APPROVED'
      AND artifact."projectId" = task."projectId" AND artifact."issueIid" = task."issueIid"
  )`;
const rebaseReceipt = Prisma.sql`task.trigger = 'CI_REBASE' AND receipt.input->>'outputKind' = 'rebase'
  AND task."payloadJson"#>>'{ciRebase,targetHeadSha}' = receipt.input->>'baseSha'
  AND task."payloadJson"#>>'{ciRebase,targetProjectId}' = task."projectId"::text
  AND task."sourceBranch" = receipt.input->>'sourceBranch'
  AND task."targetBranch" = receipt.input->>'targetBranch'`;
const commitsReceipt = Prisma.sql`task.trigger = 'CI_COMMITS' AND receipt.input->>'outputKind' = 'commits'
  AND task."payloadJson"#>>'{ciCommits,targetHeadSha}' = receipt.input->>'baseSha'
  AND task."payloadJson"#>>'{ciCommits,targetProjectId}' = task."projectId"::text
  AND task."sourceBranch" = receipt.input->>'sourceBranch'
  AND task."targetBranch" = receipt.input->>'targetBranch'`;

function explanationScope(task: Prisma.Sql, from: Prisma.Sql, to: Prisma.Sql) {
  return Prisma.sql`${task}.trigger = 'MR_REVIEW_VIEW_COMPARE'
    AND ${task}."payloadJson"#>>'{reviewViewCompare,fromViewId}' = ${from}
    AND ${task}."payloadJson"#>>'{reviewViewCompare,toViewId}' = ${to}
    AND EXISTS (
      SELECT 1 FROM "ReviewViewComparison" AS comparison
      JOIN "ReviewView" AS newer ON newer.id = comparison."toViewId"
      JOIN "ReviewView" AS older ON older.id = comparison."fromViewId"
      WHERE comparison.id = ${task}."payloadJson"#>>'{reviewViewCompare,comparisonId}'
        AND comparison."taskId" = ${task}.id AND comparison.kind = 'manual' AND comparison.status = 'GENERATING'
        AND comparison."projectId" = ${task}."projectId" AND comparison."mergeRequestIid" = ${task}."mergeRequestIid"
        AND older.id = ${from} AND newer.id = ${to} AND newer.generation = ${task}.generation
        AND newer."projectId" = ${task}."projectId" AND older."projectId" = ${task}."projectId"
        AND newer."mergeRequestIid" = ${task}."mergeRequestIid" AND older."mergeRequestIid" = ${task}."mergeRequestIid"
        AND newer."headSha" = ${task}."headSha"
    )`;
}
const savedExplanationScope = explanationScope(Prisma.sql`task`,
  Prisma.sql`receipt.input#>>'{viewExplanation,fromId}'`, Prisma.sql`receipt.input#>>'{viewExplanation,toId}'`);

const directReceipt = Prisma.sql`task."triggerActorJson"->'gitlabUserId' = receipt.input->'directActorId'
  AND ((task.trigger IN ('SLASH_FIX', 'SLASH_BATCH') AND receipt.input->>'outputKind' = 'direct-mr-implementation'
    AND task."approvalActorJson"->'gitlabUserId' = receipt.input->'directActorId'
    AND task."payloadJson"#>>'{noPlan,noteId}' = receipt.input->>'directNoteId'
    AND task."payloadJson"#>>'{noPlan,headSha}' = task."headSha"
    AND task."payloadJson"#>>'{noPlan,generation}' = task.generation::text
    AND task."sourceBranch" = receipt.input->>'sourceBranch' AND task."targetBranch" = receipt.input->>'targetBranch')
  OR (task.trigger = 'ISSUE_PLANNED_IMPLEMENTATION' AND receipt.input->>'outputKind' = 'direct-issue-implementation'
    AND task."payloadJson"#>>'{issueAutomation,intent}' = 'implementation'
    AND task."issueIid"::text = receipt.input->>'issueIid'
    AND task."payloadJson"->>'substrateIssueBranch' = receipt.input->>'targetBranch'))`;
const approvedReceiptMatches = Prisma.sql`
  AND (task.trigger IN ('SLASH_FIX', 'SLASH_BATCH', 'ISSUE_PLANNED_IMPLEMENTATION')) =
    COALESCE(receipt.input->>'outputKind' IN ('direct-mr-implementation', 'direct-issue-implementation'), FALSE)
  AND (task.trigger NOT IN ('SLASH_FIX', 'SLASH_BATCH', 'ISSUE_PLANNED_IMPLEMENTATION') OR (${directReceipt}))
  AND (task.trigger = 'MR_REVIEW_VIEW_COMPARE') = COALESCE(receipt.input->>'outputKind' = 'view-explanation', FALSE)
  AND (task.trigger <> 'MR_REVIEW_VIEW_COMPARE' OR (${savedExplanationScope}))
  AND (task.trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION') = COALESCE(receipt.input->>'outputKind' = 'approved-mr-implementation', FALSE)
  AND (task.trigger <> 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION' OR (${approvedMrReceipt}))
  AND (task.trigger = 'ISSUE_PLAN_APPROVED_IMPLEMENTATION') = COALESCE(receipt.input->>'outputKind' = 'approved-issue-implementation', FALSE)
  AND (task.trigger <> 'ISSUE_PLAN_APPROVED_IMPLEMENTATION' OR (${approvedIssueReceipt}))`;
const candidateReceiptMatches = Prisma.sql`((${rebaseReceipt}) OR (${commitsReceipt}) OR (${approvedMrReceipt}) OR (${approvedIssueReceipt}) OR (${directReceipt}))`;

function viewRoundScope(task: Prisma.Sql, viewId: Prisma.Sql, baseSha: Prisma.Sql) {
  return Prisma.sql`${task}.trigger = 'MR_REVIEW_VIEW'
    AND ${task}."payloadJson"#>>'{reviewView,viewId}' = ${viewId}
    AND EXISTS (
      SELECT 1 FROM "ReviewView" AS generated_view
      WHERE generated_view.id = ${viewId} AND generated_view."viewTaskId" = ${task}.id AND generated_view.status = 'GENERATING'
        AND generated_view."reviewTaskId" = ${task}."payloadJson"#>>'{reviewView,reviewTaskId}'
        AND generated_view."projectId" = ${task}."projectId" AND generated_view."mergeRequestIid" = ${task}."mergeRequestIid"
        AND generated_view.generation = ${task}.generation AND generated_view."headSha" = ${task}."headSha"
        AND generated_view."baseSha" = ${baseSha}
    )`;
}
const savedViewRoundScope = viewRoundScope(Prisma.sql`task`, Prisma.sql`receipt.input#>>'{viewRound,viewId}'`,
  Prisma.sql`receipt.input->>'baseSha'`);
const receiptRunScope = Prisma.sql`(CASE WHEN receipt.input->>'outputKind' = 'view-round'
  THEN ${savedViewRoundScope} ELSE task."substrateReviewRunId" = receipt."runId" END)`;

const ordinaryReviewScope = Prisma.sql`(task."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
  AND task.trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW', 'MR_UPDATED_REVIEW')
  AND receipt.input->>'outputKind' IS NULL AND receipt.input->>'workspaceKind' IS NULL
  AND task."runOwner" IS NOT NULL AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC'))`;

const reviewOnlyScope = Prisma.sql`(task.agent = 'codex' AND ${ordinaryReviewScope})`;
// Model requests and pack checkout must agree on the addon's protocol and credential.
const agyProposalScope = Prisma.sql`(task.trigger = 'MR_FIX_PLAN' AND task."agentAddon" = 'addon-agy'
  AND task."payloadJson"->>'agyMrPatch' = 'plan' AND receipt.input->>'outputKind' = 'mr-fix-plan'
  AND task."mergeRequestIid" IS NOT NULL AND task."issueIid" IS NULL)`;
const agyIssuePlanScope = Prisma.sql`(task.trigger = 'ISSUE_ASSIGNED_PLAN' AND task."agentAddon" = 'addon-agy'
  AND task."commandJson"->>'kind' = 'issue-plan' AND task."commandJson"->>'agent' = 'addon-agy'
  AND task."payloadJson"->'providerRequest' = '{"agent":"addon-agy"}'::jsonb
  AND task."payloadJson"#>>'{providerResolved,gateway}' = 'agy-native-oauth'
  AND receipt.input->>'outputKind' = 'issue-plan' AND task."mergeRequestIid" IS NULL)`;
// Mirror the active and shared pool membership in credentialCandidatesForAgent inside the lease read.
function activeAddonRoute(binding: Prisma.Sql, agent: Prisma.Sql) {
  return Prisma.sql`(NOT (${agent} = ANY(${binding}."suspendedFor"))
    OR (${binding}."projectFallback" AND ${binding}."targetKind" IN ('project', 'group') AND ${binding}."runnerAgent" = ${agent}))`;
}

// Reviews and retained terminals must use the original grant, including after the same key is rebound.
export function savedAddonBinding(task: Prisma.Sql, credential: Prisma.Sql) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "CredentialBinding" AS binding
    WHERE binding.id = ${task}."payloadJson"#>>'{providerResolved,addonBindingId}'
      AND binding."credentialId" = ${credential}.id AND binding."boundByUserId" = ${credential}."ownerGitlabUserId"
      AND (binding."runnerAgent" IS NULL OR binding."runnerAgent" = ${task}."agentAddon")
      AND (${activeAddonRoute(Prisma.sql`binding`, Prisma.sql`${task}."agentAddon"`)}
        OR (NOT binding."projectFallback" AND binding."runnerAgent" = ${task}."agentAddon" AND EXISTS (
          SELECT 1 FROM "CredentialBinding" AS route
          JOIN "AgentCredential" AS owner_key ON owner_key.id = route."credentialId"
          WHERE binding.id = ANY(route."fallbackIds")
            AND route."targetKind" = binding."targetKind" AND route."targetRef" IS NOT DISTINCT FROM binding."targetRef"
            AND route."runnerAgent" = binding."runnerAgent" AND owner_key.agent = binding."runnerAgent"
            AND owner_key."ownerGitlabUserId" = ${credential}."ownerGitlabUserId"
            AND ${activeAddonRoute(Prisma.sql`route`, Prisma.sql`binding."runnerAgent"`)})))
      AND (binding."targetKind" = 'system'
        OR (binding."targetKind" = 'project' AND binding."targetRef" = ${task}."projectId"::text)
        OR (binding."targetKind" = 'group' AND binding."targetRef" <> ''
          AND starts_with(${task}."projectPath", binding."targetRef" || '/'))))`;
}
// Checkout, model access and terminal boot all use the method pinned by the original review.
export function savedAgyGateway(task: Prisma.Sql, credential: Prisma.Sql) {
  return Prisma.sql`((${credential}.method = 'apikey' AND ${task}."payloadJson"#>>'{providerResolved,gateway}' = 'gemini-apikey')
    OR (${credential}.method = 'oauth' AND ${credential}."addonLoginMethod" = 'interactive'
      AND ${task}."payloadJson"#>>'{providerResolved,gateway}' = 'agy-native-oauth'))`;
}
const addonCredentialScope = Prisma.sql`(task.agent = 'addon' AND credential.agent = task."agentAddon"
  AND ${savedAddonBinding(Prisma.sql`task`, Prisma.sql`credential`)}
  AND (task.trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW') OR ${agyProposalScope} OR ${agyIssuePlanScope})
  AND ((task."agentAddon" = 'addon-agy' AND ${savedAgyGateway(Prisma.sql`task`, Prisma.sql`credential`)})
    OR (task."agentAddon" <> 'addon-agy' AND credential.method IN ('apikey', 'oauth')
      AND task."payloadJson"#>>'{providerResolved,gateway}' = 'claude-apikey')))`;
const activityScope = Prisma.sql`(task."runOwner" IS NOT NULL
  AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC'))`;

// Both callers join matchingReceipt, which also verifies the approved artifact, hash, actor and implementation task.
function scopedMrReceipt(scope: ScopedMrImplementation) {
  return Prisma.sql`(task.agent = 'codex' AND task."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
    AND task."projectId" = ${scope.project.id} AND task."projectPath" = ${scope.project.pathWithNamespace}
    AND task."mergeRequestIid" = ${scope.mergeRequestIid} AND task."sourceBranch" = ${scope.sourceBranch}
    AND task."headSha" = ${scope.headSha} AND task."issueIid" IS NULL AND NOT task."privateReviewQuestion"
    AND ((task.trigger IN ('MR_FIX_PLAN', 'MR_FIX_PLAN_REVISED')
        AND task."triggerActorJson"->'gitlabUserId' = to_jsonb(${scope.gitlabUserId}::bigint))
      OR (task.trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION'
        AND task."approvalActorJson"->'gitlabUserId' = to_jsonb(${scope.gitlabUserId}::bigint))))`;
}

function matchingReceipt(actor: SubstrateActorIdentity, runId?: string, media = false, mrHandoff = false) {
  return Prisma.sql`FROM "SubstrateReviewReceipt" AS receipt
    JOIN "Task" AS task ON task.id = receipt."taskId" AND ${receiptRunScope}
    JOIN "SubstrateActorRun" AS run ON run."runId" = receipt."runId"
      AND run."taskId" = task.id AND run."targetSha" = receipt."targetSha"
    WHERE run.atespace = ${actor.atespace} AND run."actorName" = ${actor.name}
      AND run."actorUid" = ${actor.uid} AND run.state IN ('starting', 'running')
      AND ${actor.epoch === undefined ? Prisma.sql`run."reviewScope" IS NULL` : Prisma.sql`run."runId" = ${actor.epoch}`}
      AND (task.status = 'RUNNING' ${media ? Prisma.sql`OR (${cancelledUpload})` : Prisma.empty}
        ${mrHandoff ? Prisma.sql`OR (task.status = 'CANCELLED' AND task.trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION'
          AND task."completedAt" > (clock_timestamp() AT TIME ZONE 'UTC') - interval '60 seconds')` : Prisma.empty})
      AND task."headSha" = receipt."targetSha"
      AND (task.trigger = 'SESSION_ASK') = COALESCE(receipt.input->>'outputKind' = 'public-answer', FALSE)
      AND (task.trigger = 'MR_UPDATED_REVIEW') = COALESCE(receipt.input->>'reviewMode' = 'updated', FALSE)
      AND (task.trigger IN ('MR_FIX_PLAN', 'MR_FIX_PLAN_REVISED')) = COALESCE(receipt.input->>'outputKind' = 'mr-fix-plan', FALSE)
      AND (task.trigger = 'CI_REBASE') = COALESCE(receipt.input->>'outputKind' = 'rebase', FALSE)
      AND (task.trigger <> 'CI_REBASE' OR (${rebaseReceipt}))
      AND (task.trigger = 'CI_COMMITS') = COALESCE(receipt.input->>'outputKind' = 'commits', FALSE)
      AND (task.trigger <> 'CI_COMMITS' OR (${commitsReceipt}))
      ${approvedReceiptMatches}
      AND (task.trigger IN ('PROFILE_CHANGE_NOTICE', 'PROFILE_HARVEST')) = COALESCE(receipt.input->>'workspaceKind' = 'project-reference', FALSE)
      AND CASE WHEN task.trigger = 'PROFILE_HARVEST' THEN task."projectDefaultBranch" = receipt.input->>'targetBranch'
        AND task."projectId"::text = receipt.input#>>'{profileHarvest,projectId}'
        AND task."projectPath" = receipt.input#>>'{profileHarvest,projectPath}'
        AND jsonb_typeof(task."payloadJson"#>'{profileHarvest,manual}') = 'boolean'
      WHEN task.trigger = 'PROFILE_CHANGE_NOTICE' THEN task."projectDefaultBranch" = receipt.input->>'targetBranch'
        AND task."projectId"::text = receipt.input#>>'{changeNotice,projectId}'
        AND task."projectPath" = receipt.input#>>'{changeNotice,projectPath}'
        AND task."payloadJson"#>>'{changeNotice,mergeRequestIid}' = receipt.input#>>'{changeNotice,mergeRequestIid}'
        WHEN receipt.input->>'outputKind' IN ('approved-issue-implementation', 'direct-issue-implementation') THEN TRUE
        WHEN receipt.input->>'outputKind' = 'issue-plan'
        THEN task.trigger IN ('ISSUE_ASSIGNED_PLAN', 'ISSUE_PLAN_REVISED') AND task."issueIid"::text = receipt.input->>'issueIid'
          AND task."payloadJson"->>'substrateIssueBranch' = receipt.input->>'targetBranch'
        ELSE task."targetBranch" = receipt.input->>'targetBranch' END
      ${runId === undefined ? Prisma.empty : Prisma.sql`AND receipt."runId" = ${runId}`}`;
}

type BrowserBinding = { runId: string; taskId: string; targetSha: string; managerKey: string | null; runOwner: string };
type BrowserOutcome = "accepted" | "conflict" | "missing" | "unverified" | "invalid" | "storage";

export type ReadReviewEnvironment = (projectId: number) => Promise<{
  revision: string;
  values: Record<string, string>;
} | undefined>;

const preparation = z.union([
  z.object({ state: z.enum(["unmounted", "unavailable", "skipped", "scratch"]) }).strict(),
  z.object({ state: z.literal("exit"), exitCode: z.number().int().min(0).max(255) }).strict(),
]);
export const activityRequest = z.union([
  z.object({ targetSha: sha, activity: liveActivity }).strict(),
  z.object({ targetSha: sha, reviewStore: preparation }).strict(),
]);

function preparationMessage(result: z.infer<typeof preparation>) {
  if (result.state === "exit") return result.exitCode === 0 ? "离线安装成功（退出码 0）"
    : `离线安装失败（退出码 ${result.exitCode}），继续评审`;
  return {
    unmounted: "未挂载缓存，未执行离线安装",
    unavailable: "缓存目录不可用，未执行离线安装",
    skipped: "已有依赖目录或缺少可用清单，未执行离线安装",
    scratch: "无法创建临时目录，未执行离线安装",
  }[result.state];
}

// The caller holds the receipt lock. One id per ordinal and lifecycle phase
// prevents duplicate snapshots and stale starts after completion.
async function appendActivity(tx: Prisma.TransactionClient, taskId: string, runId: string,
  activity: z.infer<typeof reviewActivity>) {
  const prefix = "review:" + runId + ":";
  const seen = new Set((await tx.agentLog.findMany({ where: { taskId, id: { startsWith: prefix } },
    select: { id: true } })).map(row => row.id));
  const fresh = activityLogs(taskId, activity).flatMap((log, index) => {
    const ordinal = index - 1;
    const step = activity.steps[ordinal];
    if (step && seen.has(prefix + ordinal + ":done")) return [];
    const key = step ? ordinal + (step.status === "running" ? ":start" : ":done")
      : log.stream === "stdout" ? "usage" : index === 0 ? "header" : "limit";
    const id = prefix + key;
    return seen.has(id) ? [] : [{ ...log, id }];
  });
  if (fresh.length) await tx.agentLog.createMany({ data: fresh });
}

export class SubstrateReviewReceipts {
  constructor(private readonly db: ReceiptDb, private readonly browserArtifactRoot?: string,
    private readonly scopedMrImplementation?: ScopedMrImplementation) {}

  async modelBinding(actor: SubstrateActorIdentity, project: { id: number; pathWithNamespace: string },
    gateway: SubstrateReviewGateway = "codex-native-oauth",
    additional?: readonly AdditionalReviewProject[], allowAgyProposal = false): Promise<SubstrateReviewModelBinding | undefined> {
    const state = await this.readModelState(actor, project, gateway, false, additional, allowAgyProposal);
    if (!state || state.detached) return;
    const { runId, taskId, model, credentialId } = state;
    return { runId, taskId, model, credentialId, ...(state.agentAddon ? { agentAddon: state.agentAddon } : {}) };
  }

  /** A detached observation is not an authorization. No upstream call may use it. */
  codexModelState(actor: SubstrateActorIdentity, project: { id: number; pathWithNamespace: string },
    additional?: readonly AdditionalReviewProject[]) {
    return this.readModelState(actor, project, "codex-native-oauth", true, additional);
  }

  private async readModelState(actor: SubstrateActorIdentity, project: { id: number; pathWithNamespace: string },
    gateway: SubstrateReviewGateway, allowHandoff: boolean, additional: readonly AdditionalReviewProject[] = [],
    allowAgyProposal = false): Promise<CodexModelState | undefined> {
    const codex = gateway === "codex-native-oauth";
    const builtinCredential = codex
      ? Prisma.sql`task.agent = 'codex' AND credential.agent = 'codex' AND credential.method = 'oauth'`
      : gateway === "claude-apikey"
        ? Prisma.sql`task.agent = 'claude' AND credential.agent = 'claude' AND credential.method = 'apikey'`
        : Prisma.sql`FALSE`;
    const triggerScope = !codex
      ? Prisma.sql`(task.trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW') OR (${allowAgyProposal} AND ${agyProposalScope})
          OR ${agyIssuePlanScope})`
      : Prisma.sql`(
        task.trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW', 'MR_UPDATED_REVIEW', 'PROFILE_CHANGE_NOTICE', 'PROFILE_HARVEST')
        OR receipt.input->>'outputKind' = 'view-round'
        OR (receipt.input->>'outputKind' = 'view-explanation'  AND (${savedExplanationScope}))
        OR (task.trigger = 'SESSION_ASK' AND task."payloadJson"#>>'{axPublicMrQuestion,credentialId}' = task."payloadJson"#>>'{providerResolved,credentialId}')
        OR (task.trigger IN ('MR_FIX_PLAN', 'MR_FIX_PLAN_REVISED') AND receipt.input->>'outputKind' = 'mr-fix-plan')
        OR (task.trigger IN ('ISSUE_ASSIGNED_PLAN', 'ISSUE_PLAN_REVISED') AND receipt.input->>'outputKind' = 'issue-plan')
        OR (${candidateReceiptMatches})
      )`;
    const native = Prisma.sql`COALESCE(task."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb, FALSE)`;
    const live = Prisma.sql`task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')`;
    const lease = allowHandoff ? Prisma.sql`(
      (${live} AND task."runOwner" IS NOT NULL)
      OR (${native} AND run.state = 'running' AND task."runOwner" IS NULL AND task."runClaimUntil" IS NULL
        AND task."workerPhase" IS NULL AND task."processAfter" IS NULL)
    )` : live;
    // Only a pinned ordinary MR review can use a secondary deployment binding.
    const additionalScope = additional.length ? Prisma.sql`OR (
      (${codex} OR task.agent = 'addon') AND
      ${native} AND receipt.input->>'outputKind' IS NULL AND (${Prisma.join(additional.map(row => Prisma.sql`
        (task."projectId" = ${row.id} AND task."projectPath" = ${row.pathWithNamespace}
          AND (task.trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW')
            OR (${row.allowUpdatedReview === true} AND task.trigger = 'MR_UPDATED_REVIEW')))`), " OR ")})
    )` : Prisma.empty;
    const scoped = codex && this.scopedMrImplementation ? Prisma.sql`OR ${scopedMrReceipt(this.scopedMrImplementation)}` : Prisma.empty;
    const rows = await this.db.$queryRaw<CodexModelState[]>(Prisma.sql`
      SELECT receipt."runId", task.id AS "taskId", task."agentAddon", task."payloadJson"#>>'{providerResolved,model}' AS model,
        task."payloadJson"#>>'{providerResolved,credentialId}' AS "credentialId", receipt."targetSha", receipt."managerKey",
        jsonb_build_object('id', task."projectId", 'pathWithNamespace', task."projectPath") AS project,
        ${native} AS native, task."runClaimUntil" IS NULL AS detached
      ${matchingReceipt(actor)} AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL AND receipt."managerKey" IS NOT NULL
        AND ${lease}
        AND ((task."projectId" = ${project.id} AND task."projectPath" = ${project.pathWithNamespace}) ${additionalScope} ${scoped})
        AND ${triggerScope}
        AND task."payloadJson"#>>'{providerResolved,actual}' = 'custom'
        AND task."payloadJson"#>>'{providerResolved,gateway}' = ${gateway}
        AND task."payloadJson"#>>'{providerResolved,model}' <> ''
        AND EXISTS (
          SELECT 1 FROM "AgentCredential" AS credential
          WHERE credential.id = task."payloadJson"#>>'{providerResolved,credentialId}'
            AND credential."disabledReason" IS NULL
            AND ((task."agentAddon" IS NULL AND ${builtinCredential})
              OR (${native} AND ${addonCredentialScope}))
        )
    `);
    return rows.length === 1 ? rows[0] : undefined;
  }

  stageInput(taskId: string, runOwner: string, runId: string, value: SubstrateReviewInput): Promise<boolean> {
    const input = reviewInput.parse(value);
    if (input.projectEnvironmentRevision && (input.workspaceKind || input.outputKind)) return Promise.resolve(false);
    if (input.browserArtifactsVersion && (input.workspaceKind
      || (input.outputKind && input.outputKind !== "approved-issue-implementation" && input.outputKind !== "direct-issue-implementation"))) return Promise.resolve(false);
    const round = input.viewRound;
    if (round && runId !== substrateViewRoundRunId(taskId, round.attempt)) return Promise.resolve(false);
    const notice = input.changeNotice;
    const harvest = input.profileHarvest;
    const target = harvest ? Prisma.sql`trigger = 'PROFILE_HARVEST' AND "projectDefaultBranch" = ${input.targetBranch}
      AND "projectId" = ${harvest.projectId} AND "projectPath" = ${harvest.projectPath}
      AND jsonb_typeof("payloadJson"#>'{profileHarvest,manual}') = 'boolean'`
      : notice ? Prisma.sql`trigger = 'PROFILE_CHANGE_NOTICE' AND "projectDefaultBranch" = ${input.targetBranch}
      AND "projectId" = ${notice.projectId} AND "projectPath" = ${notice.projectPath}
      AND "payloadJson"#>>'{changeNotice,mergeRequestIid}' = ${String(notice.mergeRequestIid)}`
      : input.outputKind === "direct-issue-implementation"
      ? Prisma.sql`trigger = 'ISSUE_PLANNED_IMPLEMENTATION' AND "issueIid" = ${input.issueIid!}
        AND "payloadJson"->>'substrateIssueBranch' = ${input.targetBranch}
        AND "payloadJson"#>>'{issueAutomation,intent}' = 'implementation'
        AND "triggerActorJson"->'gitlabUserId' = to_jsonb(${input.directActorId!}::bigint)`
      : input.outputKind === "direct-mr-implementation"
      ? Prisma.sql`trigger IN ('SLASH_FIX', 'SLASH_BATCH') AND "targetBranch" = ${input.targetBranch}
        AND "sourceBranch" = ${input.sourceBranch!} AND "payloadJson"#>>'{noPlan,noteId}' = ${input.directNoteId!}
        AND "payloadJson"#>>'{noPlan,headSha}' = "headSha" AND "payloadJson"#>>'{noPlan,generation}' = generation::text
        AND "approvalActorJson"->'gitlabUserId' = to_jsonb(${input.directActorId!}::bigint)
        AND "triggerActorJson"->'gitlabUserId' = to_jsonb(${input.directActorId!}::bigint)`
      : input.outputKind === "approved-issue-implementation"
      ? Prisma.sql`trigger = 'ISSUE_PLAN_APPROVED_IMPLEMENTATION' AND "issueIid" = ${input.issueIid!}
        AND "payloadJson"->>'substrateIssueBranch' = ${input.targetBranch}
        AND "payloadJson"#>>'{approvedPlan,artifactId}' = ${input.approvedPlan!.artifactId}
        AND "payloadJson"#>>'{approvedPlan,planHash}' = ${input.approvedPlan!.planHash}
        AND "payloadJson"#>>'{approvedPlan,approvalNoteId}' = ${input.approvedPlan!.approvalNoteId}
        AND "approvalActorJson"->'gitlabUserId' = to_jsonb(${input.approvedPlan!.approverUserId}::bigint)
        AND EXISTS (
          SELECT 1 FROM "IssuePlanArtifact" AS artifact WHERE artifact.id = ${input.approvedPlan!.artifactId}
            AND artifact."planHash" = ${input.approvedPlan!.planHash} AND artifact."implementationTaskId" = "Task".id
            AND artifact."approvalNoteId" = ${input.approvedPlan!.approvalNoteId}
            AND artifact."approvalActorJson"->'gitlabUserId' = to_jsonb(${input.approvedPlan!.approverUserId}::bigint)
            AND artifact."approvedAt" IS NOT NULL
            AND artifact."approvalStatus" = 'APPROVED' AND artifact."projectId" = "Task"."projectId"
            AND artifact."issueIid" = "Task"."issueIid"
        )`
      : input.outputKind === "issue-plan"
      ? Prisma.sql`trigger IN ('ISSUE_ASSIGNED_PLAN', 'ISSUE_PLAN_REVISED') AND "issueIid" = ${input.issueIid!}
        AND "payloadJson"->>'substrateIssueBranch' = ${input.targetBranch}`
      : Prisma.sql`"targetBranch" = ${input.targetBranch}
        AND ${input.outputKind === "rebase"
          ? Prisma.sql`trigger = 'CI_REBASE' AND "sourceBranch" = ${input.sourceBranch!}
            AND "payloadJson"#>>'{ciRebase,targetHeadSha}' = ${input.baseSha}
            AND "payloadJson"#>>'{ciRebase,targetProjectId}' = "projectId"::text`
          : input.outputKind === "commits"
            ? Prisma.sql`trigger = 'CI_COMMITS' AND "sourceBranch" = ${input.sourceBranch!}
              AND "payloadJson"#>>'{ciCommits,targetHeadSha}' = ${input.baseSha}
              AND "payloadJson"#>>'{ciCommits,targetProjectId}' = "projectId"::text`
            : input.outputKind === "approved-mr-implementation"
            ? Prisma.sql`trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION' AND "sourceBranch" = ${input.sourceBranch!}
              AND "payloadJson"#>>'{approvedPlan,artifactId}' = ${input.approvedPlan!.artifactId}
              AND "payloadJson"#>>'{approvedPlan,planHash}' = ${input.approvedPlan!.planHash}
              AND "payloadJson"#>>'{approvedPlan,approvalNoteId}' = ${input.approvedPlan!.approvalNoteId}
              AND "approvalActorJson"->'gitlabUserId' = to_jsonb(${input.approvedPlan!.approverUserId}::bigint)
              AND EXISTS (
                SELECT 1 FROM "MergeRequestPlanArtifact" AS artifact WHERE artifact.id = ${input.approvedPlan!.artifactId}
                  AND artifact."planHash" = ${input.approvedPlan!.planHash} AND artifact."implementationTaskId" = "Task".id
                  AND artifact."approvalNoteId" = ${input.approvedPlan!.approvalNoteId}
                  AND artifact."approvalActorJson"->'gitlabUserId' = to_jsonb(${input.approvedPlan!.approverUserId}::bigint)
                  AND artifact."approvedAt" IS NOT NULL
                  AND artifact."approvalStatus" = 'APPROVED' AND artifact."projectId" = "Task"."projectId"
                  AND artifact."mergeRequestIid" = "Task"."mergeRequestIid" AND artifact."headSha" = "Task"."headSha"
                  AND artifact.generation = "Task".generation AND artifact."sourceBranch" = "Task"."sourceBranch"
                  AND artifact."targetBranch" = "Task"."targetBranch"
              )`
          : round ? viewRoundScope(Prisma.sql`"Task"`, Prisma.sql`${round.viewId}`, Prisma.sql`${input.baseSha}`)
          : input.outputKind === "view-explanation"
            ? explanationScope(Prisma.sql`"Task"`, Prisma.sql`${input.viewExplanation!.fromId}`, Prisma.sql`${input.viewExplanation!.toId}`)
          : input.outputKind === "public-answer" ? Prisma.sql`trigger = 'SESSION_ASK' AND "payloadJson"->>'axPublicMrQuestionEvidenceHash' IS NOT NULL`
          : input.outputKind === "mr-fix-plan" ? Prisma.sql`trigger IN ('MR_FIX_PLAN', 'MR_FIX_PLAN_REVISED')`
          : input.reviewMode === "updated" ? Prisma.sql`trigger = 'MR_UPDATED_REVIEW'`
            : Prisma.sql`trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW')`}`;
    return this.db.$transaction(async tx => {
      const [task] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM "Task" WHERE id = ${taskId} AND "headSha" = ${input.targetSha}
          AND status = 'RUNNING' AND "runOwner" = ${runOwner}
          AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
          AND ${target}
          ${input.projectEnvironmentRevision ? Prisma.sql`AND agent = 'codex' AND "payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
            AND trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW', 'MR_UPDATED_REVIEW')` : Prisma.empty}
          ${input.browserArtifactsVersion ? Prisma.sql`AND agent = 'codex' AND "payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
            AND (trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW', 'MR_UPDATED_REVIEW', 'ISSUE_PLAN_APPROVED_IMPLEMENTATION')
              OR (trigger = 'ISSUE_PLANNED_IMPLEMENTATION' AND "payloadJson"->>'substrateVisualVerification' = 'enabled'
                AND "payloadJson"->>'substrateVisualVerificationTrigger' = 'issueLabels'))` : Prisma.empty}
          ${round ? Prisma.empty : Prisma.sql`AND ("substrateReviewRunId" IS NULL OR "substrateReviewRunId" = ${substrateRunId.parse(runId)})`} FOR UPDATE
      `);
      if (!task) return false;
      const existing = await tx.substrateReviewReceipt.findUnique({ where: { runId } });
      if (existing && (existing.taskId !== taskId || !isDeepStrictEqual(existing.input, input))) return false;
      if (!existing) await tx.substrateReviewReceipt.create({ data: { runId, taskId, input, targetSha: input.targetSha } });
      if (!round) await tx.task.update({ where: { id: taskId }, data: { substrateReviewRunId: runId } });
      return true;
    });
  }

  async input(actor: SubstrateActorIdentity, runId?: string, toolsEnabled?: (taskId: string, owner: string) => boolean): Promise<SubstrateReviewDiscovery | undefined> {
    const [row] = await this.db.$queryRaw<{ runId: string; taskId: string; runOwner: string; input: SubstrateReviewInput; activity: boolean; agyIssuePlan: boolean }[]>(Prisma.sql`
      SELECT receipt."runId", receipt."taskId", task."runOwner", receipt.input, ${activityScope} AS activity,
        ${agyIssuePlanScope} AS "agyIssuePlan" ${matchingReceipt(actor, runId)} AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL
        AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
    `);
    if (!row) return undefined;
    const { approvedPlan, directActorId: _actor, directNoteId: _note, projectToolSettings, ...input } = row.input;
    return { ...input, runId: row.runId, actorUid: actor.uid,
      // The Manager can discover its input while a replacement Worker is still binding the new owner.
      ...(toolsEnabled && (projectToolSettings || toolsEnabled(row.taskId, row.runOwner)) && { supportsProjectTools: true as const }),
      ...(row.activity ? { supportsReviewActivity: true as const, supportsLiveReviewActivity: true as const } : {}),
      ...(row.agyIssuePlan && { supportsAgyPlanFailure: true as const }),
      ...(approvedPlan ? { approvedPlan: { artifactId: approvedPlan.artifactId, planHash: approvedPlan.planHash } } : {}) };
  }

  async projectToolBinding(runId: string, actor: SubstrateActorIdentity, proof: ManagerProof) {
    const [row] = await this.db.$queryRaw<{ taskId: string; runOwner: string; managerKey: string; targetSha: string }[]>(Prisma.sql`
      SELECT receipt."taskId", task."runOwner", receipt."managerKey", receipt."targetSha" ${matchingReceipt(actor, runId)}
        AND task."runOwner" IS NOT NULL AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND receipt."managerKey" IS NOT NULL AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL`);
    if (!row || !verifyManagerProof(row.managerKey, runId, actor.uid, proof, "project-tools")) return;
    const schema = z.object({ nonce: z.string().uuid(), targetSha: z.literal(row.targetSha), command: z.unknown() }).strict();
    try {
      const { nonce, command } = schema.parse(JSON.parse(proof.rawBody.toString("utf8")));
      return { taskId: row.taskId, owner: row.runOwner, nonce, command };
    } catch { return; }
  }

  async mrWorkspace(runId: string, actor: SubstrateActorIdentity, proof: ManagerProof, live: () => Promise<boolean>) {
    const input = z.discriminatedUnion("op", [
      z.object({ op: z.enum(["open", "status", "restart"]), targetSha: sha }).strict(),
      z.object({ op: z.literal("save"), targetSha: sha, digest: z.string().regex(/^[a-f0-9]{64}$/),
        changes: z.string().max(12 * 1024 * 1024) }).strict(),
    ]);
    let body: z.infer<typeof input>;
    try { body = input.parse(JSON.parse(proof.rawBody.toString("utf8"))); } catch { return; }
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<Array<{ id: string; managerKey: string; status: string; mode: string | null;
        previous: string | null; recovery: { automatic?: boolean; actorUid?: string } | null; saved: string | null }>>(Prisma.sql`
        SELECT task.id, receipt."managerKey", task.status, task."payloadJson"->>'mrWorkspaceMode' AS mode,
          task."payloadJson"#>>'{approvedPlan,retryOfTaskId}' AS previous,
          task."payloadJson"->'mrRecovery' AS recovery, receipt."mrWorkspace"->>'digest' AS saved
        ${matchingReceipt(actor, runId, false, true)}
          AND ${approvedMrReceipt} AND receipt."targetSha" = ${body.targetSha}
          AND task.agent = 'codex' AND task."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
          AND receipt."managerKey" IS NOT NULL AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL
          AND NOT (task."payloadJson" ? 'substrateApprovedMrPublication')
          AND (task.status = 'CANCELLED' OR ${activityScope}) FOR UPDATE OF task, run, receipt`);
      if (!row || !verifyManagerProof(row.managerKey, runId, actor.uid, proof, "mr-workspace") || !await live()) return;
      if (body.op === "save") {
        if (createHash("sha256").update(body.changes).digest("hex") !== body.digest || (row.saved && row.saved !== body.digest)) return;
        if (!row.saved) await tx.substrateReviewReceipt.update({ where: { runId }, data: { mrWorkspace: body } });
        return { saved: true };
      }
      if (row.status === "CANCELLED" || body.op === "status") return { cancelled: row.status === "CANCELLED" };
      if (body.op === "restart") {
        if (row.recovery?.automatic) return row.recovery.actorUid === actor.uid ? { recover: true } : undefined;
        // The live Worker checks the approver's current grant and the source ref before authorizing the retry.
        await tx.$executeRaw`UPDATE "Task" SET "payloadJson" = jsonb_set("payloadJson", '{mrRestartRequest}', to_jsonb(${actor.uid}::text))
          WHERE id = ${row.id} AND NOT ("payloadJson" ? 'mrRestartRequest')`;
        return { waiting: true };
      }
      if (!row.mode || !row.previous) return {};
      const [source] = await tx.$queryRaw<Array<{ workspace: { digest: string; changes: string } | null; released: boolean }>>`
        SELECT prior."mrWorkspace" AS workspace, (actor."runId" IS NULL OR actor.state = 'released') AS released
        FROM "Task" previous JOIN "Task" current_task ON current_task.id = ${row.id}
        LEFT JOIN "SubstrateReviewReceipt" prior ON prior."runId" = previous."substrateReviewRunId" AND prior."taskId" = previous.id
        LEFT JOIN "SubstrateActorRun" actor ON actor."taskId" = previous.id AND actor."runId" = prior."runId"
        WHERE previous.id = ${row.previous} AND previous.status IN ('FAILED', 'CANCELLED')
          AND previous.trigger = current_task.trigger AND previous."projectId" = current_task."projectId"
          AND previous."mergeRequestIid" = current_task."mergeRequestIid" AND previous.generation = current_task.generation
          AND previous."headSha" = current_task."headSha" AND prior."gitCandidate" IS NULL
          AND previous."payloadJson"#>>'{approvedPlan,artifactId}' = current_task."payloadJson"#>>'{approvedPlan,artifactId}'
          AND previous."payloadJson"#>>'{approvedPlan,planHash}' = current_task."payloadJson"#>>'{approvedPlan,planHash}'
          AND previous."payloadJson"#>>'{approvedPlan,approvalNoteId}' = current_task."payloadJson"#>>'{approvedPlan,approvalNoteId}'
          AND previous."approvalActorJson"->'gitlabUserId' = current_task."approvalActorJson"->'gitlabUserId'
          AND NOT (previous."payloadJson" ? 'substrateApprovedMrPublication')`;
      if (!source || (!source.workspace && !source.released)) return;
      const inherited = row.mode === "inherit" ? source.workspace : null;
      if (inherited && createHash("sha256").update(inherited.changes).digest("hex") !== inherited.digest) return;
      if (!row.recovery) {
        const mode = { mode: inherited ? "inherit" : "fresh", automatic: false, missing: !inherited && row.mode === "inherit" };
        await tx.$executeRaw`UPDATE "Task" SET "payloadJson" = jsonb_set("payloadJson", '{mrRecovery}', ${JSON.stringify(mode)}::jsonb)
          WHERE id = ${row.id}`;
      }
      return { workspace: inherited };
    });
  }

  /** Read the project from the live claim, never from the caller. Only an opaque
   * revision is durable. Recheck after reading it in case the claim changed. */
  async taskEnvironment(runId: string, actor: SubstrateActorIdentity, proof: ManagerProof,
    read: ReadReviewEnvironment, authenticated: () => Promise<boolean>) {
    const request = z.object({ targetSha: sha, revision: z.string().uuid() }).strict();
    let body: z.infer<typeof request>;
    try { body = request.parse(JSON.parse(proof.rawBody.toString("utf8"))); } catch { return; }
    const binding = async () => {
      const [row] = await this.db.$queryRaw<{ projectId: number; managerKey: string; runOwner: string }[]>(Prisma.sql`
        SELECT task."projectId", receipt."managerKey", task."runOwner" ${matchingReceipt(actor, runId)}
          AND receipt."targetSha" = ${body.targetSha}
          AND receipt.input->>'projectEnvironmentRevision' = ${body.revision}
          AND receipt.input->>'workspaceKind' IS NULL AND receipt.input->>'outputKind' IS NULL
          AND task.agent = 'codex' AND task."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
          AND task.trigger IN ('MR_ASSIGNED_REVIEW','SLASH_REVIEW','MR_UPDATED_REVIEW')
          AND task."runOwner" IS NOT NULL AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
          AND receipt."managerKey" IS NOT NULL AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL`);
      return row;
    };
    const before = await binding();
    if (!before || !verifyManagerProof(before.managerKey, runId, actor.uid, proof, "task-env")) return;
    const current = await read(before.projectId);
    if (!current || current.revision !== body.revision || !await authenticated() ||
        !isDeepStrictEqual(before, await binding())) return;
    return { revision: current.revision, values: current.values };
  }

  async stagedInput(taskId: string, runOwner: string, runId: string): Promise<SubstrateReviewInput | undefined> {
    const [row] = await this.db.$queryRaw<{ input: SubstrateReviewInput }[]>(Prisma.sql`
      SELECT receipt.input FROM "SubstrateReviewReceipt" AS receipt
      JOIN "Task" AS task ON task.id = receipt."taskId" AND ${receiptRunScope}
      WHERE receipt."taskId" = ${taskId} AND receipt."runId" = ${runId} AND task."runOwner" = ${runOwner}
        AND task.status = 'RUNNING' AND task."headSha" = receipt."targetSha"
        AND (task.trigger = 'CI_REBASE') = COALESCE(receipt.input->>'outputKind' = 'rebase', FALSE)
        AND (task.trigger <> 'CI_REBASE' OR (${rebaseReceipt}))
        AND (task.trigger = 'CI_COMMITS') = COALESCE(receipt.input->>'outputKind' = 'commits', FALSE)
        AND (task.trigger <> 'CI_COMMITS' OR (${commitsReceipt}))
        ${approvedReceiptMatches}
        AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
    `);
    return row?.input;
  }

  bindManagerKey(runId: string, actor: SubstrateActorIdentity, key: string, revision?: string): Promise<"accepted" | "conflict" | "missing"> {
    if (!isManagerPublicKey(key)) return Promise.resolve("conflict");
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ managerKey: string | null; revision: string | null }[]>(Prisma.sql`
        SELECT receipt."managerKey", receipt.input->>'projectEnvironmentRevision' AS revision ${matchingReceipt(actor, runId)}
        AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        FOR UPDATE OF task, run, receipt
      `);
      if (!row) return "missing";
      // An older Manager must not silently start an unconfigured process for a pinned review.
      if ((row.revision ?? undefined) !== revision) return "conflict";
      if (row.managerKey !== null) return row.managerKey === key ? "accepted" : "conflict";
      await tx.substrateReviewReceipt.update({ where: { runId }, data: { managerKey: key } });
      return "accepted";
    });
  }

  recordActivity(runId: string, actor: SubstrateActorIdentity, data: z.infer<typeof activityRequest>, proof: ManagerProof) {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ taskId: string; managerKey: string | null }[]>(Prisma.sql`
        SELECT receipt."taskId", receipt."managerKey" ${matchingReceipt(actor, runId)}
        AND ${activityScope} AND receipt."targetSha" = ${data.targetSha}
        ${"reviewStore" in data ? Prisma.sql`AND receipt.input->'browserArtifactsVersion' = '1'::jsonb` : Prisma.empty}
        AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL FOR UPDATE OF task, run, receipt`);
      if (!row) return "missing";
      if (!row.managerKey || !verifyManagerProof(row.managerKey, runId, actor.uid, proof, "activity")) return "unverified";
      if ("reviewStore" in data) {
        await tx.agentLog.createMany({ skipDuplicates: true, data: [{
          id: "review-store:" + runId, taskId: row.taskId, stream: "system",
          message: "系统预处理 · 浏览器评审依赖：" + preparationMessage(data.reviewStore),
        }] });
      } else await appendActivity(tx, row.taskId, runId, data.activity);
      return "accepted";
    });
  }

  recordResult(runId: string, actor: SubstrateActorIdentity, result: SubstrateReviewResult,
    proof: ManagerProof): Promise<"accepted" | "conflict" | "missing" | "unverified"> {
    return this.db.$transaction(async tx => {
      // Keep stored results readable by older Workers. The optional reason is
      // diagnostic only and is emitted once under the receipt lock.
      let storedResult = result;
      let declineReason: z.infer<typeof implementationDeclineReason> | undefined;
      if (result.status === "failed") {
        const { declineReason: reason, ...failure } = result;
        declineReason = reason;
        storedResult = failure;
      }
      const activity = "activity" in result ? result.activity : undefined;
      if (activity) {
        storedResult = { ...storedResult, activity: summary(activity) };
      }
      const [row] = await tx.$queryRaw<{ taskId: string; result: Prisma.JsonValue | null; managerKey: string | null; outputKind: string | null; trigger: string; gitCandidate: Prisma.JsonValue | null; agyIssuePlan: boolean }[]>(Prisma.sql`
        SELECT receipt."taskId", receipt.result, receipt."managerKey", receipt."gitCandidate", receipt.input->>'outputKind' AS "outputKind", task.trigger,
          ${agyIssuePlanScope} AS "agyIssuePlan"
        ${matchingReceipt(actor, runId)} AND receipt."targetSha" = ${result.targetSha}
        ${activity ? Prisma.sql`AND ${activityScope}` : Prisma.empty}
        AND (task.trigger NOT IN ('MR_REVIEW_VIEW', 'MR_REVIEW_VIEW_COMPARE', 'SLASH_FIX', 'SLASH_BATCH', 'ISSUE_PLANNED_IMPLEMENTATION', 'MR_UPDATED_REVIEW', 'ISSUE_ASSIGNED_PLAN', 'ISSUE_PLAN_REVISED', 'MR_FIX_PLAN_REVISED', 'PROFILE_CHANGE_NOTICE', 'PROFILE_HARVEST', 'CI_REBASE', 'CI_COMMITS', 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION', 'ISSUE_PLAN_APPROVED_IMPLEMENTATION')
          OR task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC'))
        FOR UPDATE OF task, run, receipt
      `);
      if (!row) return "missing";
      if (!row.managerKey || !verifyManagerProof(row.managerKey, runId, actor.uid, proof)) return "unverified";
      const implementation = isImplementationOutputKind(row.outputKind);
      if (row.gitCandidate || (result.status !== "failed" && (row.outputKind === "rebase" || row.outputKind === "commits" || implementation))) return "conflict";
      if (result.status === "failed" && result.finalAnswerFailure && !implementation) return "conflict";
      if (result.status === "failed" && isAgyPlanFailure(result.stage) && (!row.agyIssuePlan || !result.exitCode)) return "conflict";
      if (result.status === "failed" && (result.stage === "model-access" || result.stage === "model-unavailable")
          && row.outputKind !== "view-round" && row.outputKind !== "view-explanation") return "conflict";
      if (declineReason && !implementation) return "conflict";
      if (result.status !== "failed" && (row.trigger === "PROFILE_HARVEST") !== (result.status === "profile-harvest")) return "conflict";
      if (result.status !== "failed" && (row.trigger === "PROFILE_CHANGE_NOTICE") !== (result.status === "profile-draft")) return "conflict";
      if (result.status !== "failed" && (result.status === "view-round-completed") !== (row.outputKind === "view-round")) return "conflict";
      if (result.status !== "failed" && (result.status === "explained") !== (row.outputKind === "view-explanation")) return "conflict";
      if (result.status !== "failed" && (result.status === "answered") !== (row.outputKind === "public-answer")) return "conflict";
      if (result.status !== "failed" && (result.status === "planned") !== (row.outputKind === "mr-fix-plan" || row.outputKind === "issue-plan")) return "conflict";
      if (result.status === "completed" && result.review.resolvedDiscussions?.length
        && row.trigger !== "MR_UPDATED_REVIEW") return "conflict";
      if (row.result !== null) return isDeepStrictEqual(row.result, storedResult) ? "accepted" : "conflict";
      if (activity) {
        // The Worker records AGY Issue totals and top-level usage as turn.completed.
        // Retain the signed totals without also displaying a second transcript sample.
        const workerUsage = ("usage" in result && result.usage) || (row.agyIssuePlan && result.status === "planned");
        const transcript = workerUsage ? { ...activity, usage: undefined } : activity;
        await appendActivity(tx, row.taskId, runId, transcript);
      }
      if (declineReason) await tx.agentLog.create({ data: {
        taskId: row.taskId, stream: "system", message: `Agent 报告未完成实施（${implementationDeclineReasons[declineReason]}）`,
      } });
      await tx.substrateReviewReceipt.update({ where: { runId }, data: { result: storedResult } });
      return "accepted";
    });
  }

  recordGitCandidate(runId: string, actor: SubstrateActorIdentity, input: SubstrateGitCandidateReceipt,
    proof: ManagerProof): Promise<"accepted" | "invalid" | "conflict" | "missing" | "unverified"> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ managerKey: string | null; gitCandidate: Prisma.JsonValue | null;
        result: Prisma.JsonValue | null; kind: string }[]>(Prisma.sql`
        SELECT receipt."managerKey", receipt."gitCandidate", receipt.result, receipt.input->>'outputKind' AS kind ${matchingReceipt(actor, runId)}
          AND ${candidateReceiptMatches}
          AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
          AND receipt."targetSha" = ${input.targetSha} AND receipt.input->>'baseSha' = ${input.baseSha}
        FOR UPDATE OF task, run, receipt
      `);
      if (!row) return "missing";
      if (!row.managerKey || !verifyManagerProof(row.managerKey, runId, actor.uid, proof, "git-candidate")) return "unverified";
      if (row.result !== null) return "conflict";
      const { bundle, ...candidate } = input;
      const bytes = Buffer.from(bundle, "base64url");
      if ((!bytes.length && ((row.kind !== "rebase" && row.kind !== "commits") || (candidate.candidateSha !== candidate.targetSha && candidate.candidateSha !== candidate.baseSha)))
        || bytes.length > bundleLimit || bytes.toString("base64url") !== bundle ||
        createHash("sha256").update(bytes).digest("hex") !== candidate.bundleSha256) return "invalid";
      if (row.gitCandidate !== null) return isDeepStrictEqual(row.gitCandidate, candidate) ? "accepted" : "conflict";
      await tx.substrateReviewReceipt.update({ where: { runId },
        data: { gitCandidate: candidate, gitCandidateBundle: Uint8Array.from(bytes) } });
      return "accepted";
    });
  }

  async checkoutLease(runId: string, actor: SubstrateActorIdentity) {
    const scoped = this.scopedMrImplementation
      ? Prisma.sql`OR (${scopedMrReceipt(this.scopedMrImplementation)} AND ${activityScope})` : Prisma.empty;
    type Lease = { projectId: number; projectPath: string; mergeRequestIid: number; generation: number | null;
      runOwner: string; targetBranch: string; headSha: string; baseSha: string; templateVersion: string;
      credentialId: string; managerKey: string; repositoryUrl: string };
    const [lease] = await this.db.$queryRaw<Lease[]>(Prisma.sql`
      SELECT task."projectId", task."projectPath", task."mergeRequestIid", task.generation, task."runOwner",
        task."targetBranch", task."headSha", receipt.input->>'baseSha' AS "baseSha", run."templateVersion",
        task."payloadJson"#>>'{providerResolved,credentialId}' AS "credentialId", receipt."managerKey",
        receipt.input->>'repositoryUrl' AS "repositoryUrl"
      ${matchingReceipt(actor, runId)}
        AND (${ordinaryReviewScope} ${scoped}) AND task.id = receipt."runId" AND NOT task."privateReviewQuestion"
        AND task."mergeRequestIid" IS NOT NULL AND task."issueIid" IS NULL
        AND (task."sourceProjectId" IS NULL OR task."sourceProjectId" = task."projectId")
        AND (task."sourceProjectPath" IS NULL OR task."sourceProjectPath" = task."projectPath")
        AND run."historyKey" = '' AND run."sessionId" IS NULL
        AND receipt."managerKey" IS NOT NULL AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL
        AND receipt.input->>'targetSha' = task."headSha"
        AND task."payloadJson"#>>'{providerResolved,actual}' = 'custom'
        AND task."payloadJson"#>>'{providerResolved,model}' <> ''
        AND EXISTS (SELECT 1 FROM "AgentCredential" AS credential
          WHERE credential.id = task."payloadJson"#>>'{providerResolved,credentialId}'
            AND credential."disabledReason" IS NULL AND (
              (task.agent = 'codex' AND credential.agent = 'codex' AND credential.method = 'oauth'
                AND task."payloadJson"#>>'{providerResolved,gateway}' = 'codex-native-oauth')
              OR ${addonCredentialScope}))
    `);
    return lease;
  }

  async browserPreviewBinding(runId: string, actor: SubstrateActorIdentity,
    previewReviews: readonly AdditionalReviewProject[] = [], testIp = false): Promise<NativePreviewBinding | undefined> {
    const scope = previewReviews.length ? Prisma.sql`(${Prisma.join(previewReviews.map(row => Prisma.sql`
      (task."projectId" = ${row.id} AND task."projectPath" = ${row.pathWithNamespace})`), " OR ")})` : Prisma.sql`FALSE`;
    const [binding] = await this.db.$queryRaw<NativePreviewBinding[]>(Prisma.sql`
      SELECT task.id AS "taskId", COALESCE(task.generation, 1) AS generation, task."runOwner",
        receipt."targetSha", receipt."managerKey", run.state = 'running' AS running
      ${matchingReceipt(actor, runId)}
        ${testIp ? Prisma.sql`AND task.id = receipt."runId" AND run.state = 'running'
          AND task."mergeRequestIid" IS NOT NULL AND ${reviewOnlyScope}
          AND (task."sourceProjectId" IS NULL OR task."sourceProjectId" = task."projectId")
          AND (task."sourceProjectPath" IS NULL OR task."sourceProjectPath" = task."projectPath")` : Prisma.empty}
        AND NOT task."privateReviewQuestion" AND task.agent = 'codex'
        AND (task.trigger = 'ISSUE_PLAN_APPROVED_IMPLEMENTATION' OR (
          ${scope} AND ${reviewOnlyScope} AND task."mergeRequestIid" IS NOT NULL AND task."issueIid" IS NULL
          AND task."payloadJson"->>'substrateVisualVerification' = 'enabled'
          AND task."payloadJson"->>'substrateVisualVerificationTrigger' IN ('all', 'promptKeywords', 'mrKeywords', 'mrLabels', 'issueLabels')
          AND task."payloadJson"#>>'{providerResolved,actual}' = 'custom'
          AND task."payloadJson"#>>'{providerResolved,gateway}' = 'codex-native-oauth'
          AND task."payloadJson"#>>'{providerResolved,model}' <> ''
          AND task."payloadJson"#>>'{providerResolved,credentialId}' <> ''
        ))
        AND task."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
        AND receipt.input->'browserArtifactsVersion' = '1'::jsonb
        AND receipt."managerKey" IS NOT NULL AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL
        AND run."sessionId" IS NULL AND run."reviewScope" IS NULL
        AND task."runOwner" IS NOT NULL AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')`);
    return binding;
  }

  async browserSeal(runId: string, actor: SubstrateActorIdentity, proof: ManagerProof,
    stillAuthenticated: () => Promise<boolean>): Promise<"missing" | "unverified" | "invalid" | number> {
    if (!this.browserArtifactRoot) return "missing";
    let body: unknown;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(proof.rawBody)); }
    catch { return "invalid"; }
    const data = z.object({ targetSha: sha, started: z.boolean() }).strict().safeParse(body);
    if (!data.success) return "invalid";
    const query = Prisma.sql`
      SELECT receipt."managerKey", task.status,
        run."browserSeal" = ${sealIdentity} AS armed,
        floor(extract(epoch FROM run."browserSealUntil" - (clock_timestamp() AT TIME ZONE 'UTC')) * 1000)::int AS remaining
      ${matchingReceipt(actor, runId, true)} AND ${approvedBrowser}
        AND task."headSha" = ${data.data.targetSha}
        AND (task.status = 'CANCELLED' OR (task."runOwner" IS NOT NULL
          AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')))`;
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ managerKey: string; status: string; armed: boolean | null; remaining: number | null }[]>(
        Prisma.sql`${query} FOR UPDATE OF task, run, receipt`);
      if (!row) return "missing" as const;
      if (!verifyManagerProof(row.managerKey, runId, actor.uid, proof, "browser-seal")) return "unverified" as const;
      if (!await stillAuthenticated()) return "missing" as const;
      if (row.status === "CANCELLED") {
        const [now] = await tx.$queryRaw<{ remaining: number }[]>(query);
        return now && now.remaining > 0 ? Math.min(30_000, now.remaining) : "missing" as const;
      }
      if (data.data.started && !row.armed) {
        await tx.$executeRaw`UPDATE "SubstrateActorRun" run SET "browserSeal" = ${sealIdentity}
          FROM "Task" task, "SubstrateReviewReceipt" receipt WHERE run."runId" = ${runId}
            AND receipt."runId" = run."runId" AND task.id = run."taskId"`;
      }
      return 0;
    });
  }

  private browserScope(runId: string, actor: SubstrateActorIdentity) {
    return Prisma.sql`
      SELECT receipt."runId", receipt."taskId", receipt."targetSha", receipt."managerKey", COALESCE(task."runOwner", run."browserSeal"->>'owner') AS "runOwner"
      ${matchingReceipt(actor, runId, true)}
        AND task.agent = 'codex' AND task."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
        AND receipt.input->'browserArtifactsVersion' = '1'::jsonb
        AND receipt.input->>'workspaceKind' IS NULL
        AND ((task.trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW', 'MR_UPDATED_REVIEW') AND receipt.input->>'outputKind' IS NULL)
          OR (task.trigger = 'ISSUE_PLANNED_IMPLEMENTATION' AND receipt.input->>'outputKind' = 'direct-issue-implementation'
            AND task."payloadJson"->>'substrateVisualVerification' = 'enabled'
            AND task."payloadJson"->>'substrateVisualVerificationTrigger' = 'issueLabels')
          OR (task.trigger = 'ISSUE_PLAN_APPROVED_IMPLEMENTATION' AND receipt.input->>'outputKind' = 'approved-issue-implementation'))
        AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL
        AND (task.status = 'CANCELLED' OR (task."runOwner" IS NOT NULL AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')))`;
  }

  // Capture the actual owner and receipt before Fastify buffers the media.
  // A renewed lease by this owner is fine; a different claimant must reauthorize.
  async authorizeBrowserRecording(runId: string, actor: SubstrateActorIdentity) {
    if (!this.browserArtifactRoot) return;
    const active = this.browserScope(runId, actor);
    const [binding] = await this.db.$queryRaw<BrowserBinding[]>(active);
    const root = this.browserArtifactRoot;
    if (!binding?.managerKey) return;
    return async (proof: ManagerProof, stillAuthenticated: () => Promise<boolean>): Promise<BrowserOutcome> => {
      if (!binding.managerKey || !verifyManagerProof(binding.managerKey, runId, actor.uid, proof, "browser-recording")) return "unverified";
      let staged: Awaited<ReturnType<typeof stageBrowserRecording>>;
      try {
        staged = await stageBrowserRecording(root, { taskId: binding.taskId, runId, actorUid: actor.uid,
          targetSha: binding.targetSha }, proof.rawBody);
      } catch { return "storage"; }
      if (typeof staged === "string") return staged;
      return this.commitBrowserUpload(active, binding, staged, stillAuthenticated);
    };
  }

  async recordBrowserArtifacts(runId: string, actor: SubstrateActorIdentity, proof: ManagerProof,
    stillAuthenticated: () => Promise<boolean>): Promise<"accepted" | "conflict" | "missing" | "unverified" | "invalid" | "storage"> {
    if (!this.browserArtifactRoot) return "missing";
    const active = this.browserScope(runId, actor);
    const [binding] = await this.db.$queryRaw<BrowserBinding[]>(active);
    if (!binding) return "missing";
    if (!binding.managerKey || !verifyManagerProof(binding.managerKey, runId, actor.uid, proof, "browser-artifacts")) return "unverified";
    let body: unknown;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(proof.rawBody)); }
    catch { return "invalid"; }
    const bundle = parseBrowserBundle(body);
    if (!bundle) return "invalid";
    if (bundle.targetSha !== binding.targetSha) return "missing";
    let staged: Awaited<ReturnType<typeof stageBrowserBundle>>;
    try {
      staged = await stageBrowserBundle(this.browserArtifactRoot, { taskId: binding.taskId, runId, actorUid: actor.uid }, bundle);
    } catch { return "storage"; }
    return this.commitBrowserUpload(active, binding, staged, stillAuthenticated, { runId, actorUid: actor.uid, bundle });
  }

  private async commitBrowserUpload(active: Prisma.Sql, binding: BrowserBinding,
    staged: { commit(): Promise<"accepted" | "conflict" | "missing">; dispose(): Promise<void> },
    stillAuthenticated: () => Promise<boolean>, timeline?: { runId: string; actorUid: string; bundle: BrowserBundle }): Promise<BrowserOutcome> {
    try {
      return await this.db.$transaction(async tx => {
        // An upload can outlive a claim. Recheck the clock after waiting for all three row locks.
        const [locked] = await tx.$queryRaw<BrowserBinding[]>(Prisma.sql`${active} FOR UPDATE OF task, run, receipt`);
        if (!locked || !await stillAuthenticated()) return "missing" as const;
        const [current] = await tx.$queryRaw<BrowserBinding[]>(active);
        if (!isDeepStrictEqual(current, binding)) return "missing" as const;
        let outcome: Awaited<ReturnType<typeof staged.commit>>;
        try { outcome = await staged.commit(); }
        catch { return "storage" as const; }
        if (outcome !== "accepted") return outcome;
        if (!timeline || timeline.bundle.version !== 2 || !timeline.bundle.recording) {
          // Final recording (or a terminal bundle without video). Never extend the deadline.
          await tx.$executeRaw`UPDATE "SubstrateActorRun" SET "browserSealUntil" = (clock_timestamp() AT TIME ZONE 'UTC')
            WHERE "runId" = ${binding.runId} AND "browserSealUntil" > (clock_timestamp() AT TIME ZONE 'UTC')`;
        }
        if (!timeline) return outcome;
        const { runId, actorUid, bundle } = timeline;
        // Only committed, signed sidecar operations are evidence of browser actions.
        // The filesystem rename can outlive a DB rollback or lost ACK. A replay
        // repairs missing rows without re-emitting an accepted operation.
        const data = bundle.operations.map(({ action, status, timestamp }, index) => {
          const operationId = String(index + 1);
          const id = createHash("sha256").update(JSON.stringify([binding.taskId, runId, actorUid, operationId])).digest("hex");
          return {
            id: "browser-action-" + id, taskId: binding.taskId, stream: "stdout", timestamp: new Date(timestamp),
            message: JSON.stringify({ type: "item.completed", item: {
              type: "browser_action", operationId, action, status,
            } }),
          };
        });
        if (data.length) await tx.agentLog.createMany({ data, skipDuplicates: true });
        return outcome;
      });
    } finally { await staged.dispose(); }
  }

  async gitCandidate(taskId: string, runOwner: string, runId: string):
    Promise<(Omit<SubstrateGitCandidateReceipt, "bundle"> & { bytes: Uint8Array }) | undefined> {
    const [row] = await this.db.$queryRaw<{ gitCandidate: Omit<SubstrateGitCandidateReceipt, "bundle">; gitCandidateBundle: Uint8Array }[]>(Prisma.sql`
      SELECT receipt."gitCandidate", receipt."gitCandidateBundle" FROM "SubstrateReviewReceipt" AS receipt
        JOIN "Task" AS task ON task.id = receipt."taskId" AND task."substrateReviewRunId" = receipt."runId"
      WHERE task.id = ${taskId} AND task."runOwner" = ${runOwner} AND receipt."runId" = ${runId}
        AND task.status = 'RUNNING' AND task."headSha" = receipt."targetSha"
        AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND ${candidateReceiptMatches}
        AND receipt."gitCandidate" IS NOT NULL AND receipt."gitCandidateBundle" IS NOT NULL
    `);
    return row && { ...row.gitCandidate, bytes: row.gitCandidateBundle };
  }

  async result(taskId: string, runId: string): Promise<SubstrateReviewResult | undefined> {
    const row = await this.db.substrateReviewReceipt.findUnique({ where: { runId }, select: { result: true, taskId: true } });
    if (row?.taskId !== taskId) return undefined;
    const value = substrateReviewResult.safeParse(row.result);
    return value.success ? value.data : undefined;
  }

  async waitDiagnostics(taskId: string, runId: string): Promise<{ managerReady: boolean; lastActivityAt?: Date } | undefined> {
    const [row] = await this.db.$queryRaw<{ managerReady: boolean; lastActivityAt: Date | null }[]>(Prisma.sql`
      SELECT receipt."managerKey" IS NOT NULL AS "managerReady",
        (SELECT MAX(log."timestamp") FROM "AgentLog" AS log
          WHERE log."taskId" = ${taskId} AND log.id LIKE ${"review:" + runId + ":%"}) AS "lastActivityAt"
      FROM "SubstrateReviewReceipt" AS receipt
      WHERE receipt."runId" = ${runId} AND receipt."taskId" = ${taskId}
    `);
    if (!row) return undefined;
    return { managerReady: row.managerReady, ...(row.lastActivityAt ? { lastActivityAt: row.lastActivityAt } : {}) };
  }
}

// The public status and GitLab note must never include Manager exceptions, stderr or model output.
export function substrateFailureMessage(result: Extract<SubstrateReviewResult, { status: "failed" }>): string {
  if (isAgyPlanFailure(result.stage)) return agyPlanFailureMessages[result.stage];
  if (result.stage === "model-access" || result.stage === "model-unavailable") return reviewModelFailureMessages[result.stage];
  const stages = {
    checkout: "准备工作区", "runner-start": "启动 Runner", "runner-receipt": "核对 Runner 回执",
    "browser-start": "启动浏览器", "browser-artifacts": "保存浏览器操作记录与截图",
    process: "运行 Agent 进程", model: "调用模型", "final-answer": "读取最终答复",
    "review-json": "解析评审 JSON 数据", "review-schema": "校验评审结果格式", candidate: "生成或校验候选提交",
  };
  const finalAnswerFailures = {
    missing: "未提供最终答复",
    unreadable: "无法读取最终答复",
    declined: "Agent 未产出可提交的修改",
    "unexpected-format": "最终答复缺少约定的完成标记",
  };
  const stage = result.stage ? stages[result.stage] : undefined;
  const reason = result.finalAnswerFailure ? `Substrate 实施失败（${finalAnswerFailures[result.finalAnswerFailure]}）`
    : stage ? `Substrate 在${stage}时失败` : "Substrate 任务失败，未记录失败阶段";
  return result.exitCode === undefined ? reason : `${reason}（Runner 退出码 ${result.exitCode}）`;
}
