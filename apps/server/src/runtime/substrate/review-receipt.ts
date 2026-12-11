import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { isManagerPublicKey, verifyManagerProof, type ManagerProof } from "./review-manager-proof.ts";

export const substrateRunId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const text = z.string().min(1).max(64 * 1024);
const runnerRequestBytes = 1024 * 1024;
const reviewInput = z.object({
  targetSha: sha, baseSha: sha, targetBranch: z.string().min(1).max(255),
  prompt: z.string().min(1).max(runnerRequestBytes),
  outputKind: z.enum(["mr-fix-plan", "issue-plan", "rebase", "approved-mr-implementation"]).optional(),
  issueIid: z.number().int().positive().max(2147483647).optional(),
  sourceBranch: z.string().min(1).max(255).optional(),
  approvedPlan: z.object({ artifactId: z.string().min(1).max(128), planHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
  gitIdentity: z.object({
    name: z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/),
    email: z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/),
  }).strict().optional(),
  repositoryUrl: z.string().max(2048).refine(value => {
    const url = URL.parse(value);
    return !!url && url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  }),
}).strict().refine(({ outputKind, issueIid, baseSha, targetSha }) =>
  outputKind === "issue-plan" ? issueIid !== undefined && baseSha === targetSha : issueIid === undefined,
  "Issue plans must identify the issue and the exact single base commit").refine(({ outputKind, sourceBranch, gitIdentity, approvedPlan, baseSha, targetSha }) => {
  if (outputKind === "rebase") return Boolean(sourceBranch && gitIdentity && !approvedPlan);
  if (outputKind === "approved-mr-implementation") return Boolean(sourceBranch && approvedPlan && !gitIdentity && baseSha === targetSha);
  return !sourceBranch && !gitIdentity && !approvedPlan;
}, "Git candidate inputs require their original branch and task authorization scope").refine(({ targetSha, prompt, outputKind, baseSha, sourceBranch }) =>
  Buffer.byteLength(JSON.stringify({ targetSha, prompt,
    ...(outputKind === "rebase" ? { rebase: { baseSha, sourceRef: `refs/heads/${sourceBranch}` } } : {}),
    ...(outputKind === "approved-mr-implementation" ? { implementation: true } : {}),
  })) <= runnerRequestBytes, "Input exceeds the Coding Runner request limit");

export const substrateReviewResult = z.discriminatedUnion("status", [
  z.object({ targetSha: sha, status: z.literal("completed"), review: z.object({
    changeSummary: text.optional(),
    comments: z.array(z.object({
      title: text.optional(), body: text, category: text.optional(), severity: text.optional(),
      path: text.optional(), line: z.number().int().positive().optional(),
    }).strict()).max(200),
  }).strict() }).strict(),
  z.object({ targetSha: sha, status: z.literal("planned"), markdown: z.string().trim().min(1).max(256 * 1024) }).strict(),
  z.object({ targetSha: sha, status: z.literal("failed"), exitCode: z.number().int().min(1).max(255).optional() }).strict(),
]);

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
export type SubstrateReviewDiscovery = SubstrateReviewInput & { runId: string; actorUid: string };
export type SubstrateReviewResult = z.infer<typeof substrateReviewResult>;
export interface SubstrateActorIdentity { atespace: string; name: string; uid: string; }
export interface SubstrateReviewModelBinding { runId: string; model: string; credentialId: string; }
type ReceiptDb = Pick<PrismaClient, "$transaction" | "$queryRaw" | "substrateReviewReceipt">;

const approvedMrReceipt = Prisma.sql`task.trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION'
  AND receipt.input->>'outputKind' = 'approved-mr-implementation'
  AND receipt.input#>>'{approvedPlan,artifactId}' = task."payloadJson"#>>'{approvedPlan,artifactId}'
  AND receipt.input#>>'{approvedPlan,planHash}' = task."payloadJson"#>>'{approvedPlan,planHash}'
  AND EXISTS (
    SELECT 1 FROM "MergeRequestPlanArtifact" AS artifact
    WHERE artifact.id = receipt.input#>>'{approvedPlan,artifactId}'
      AND artifact."planHash" = receipt.input#>>'{approvedPlan,planHash}'
      AND artifact."implementationTaskId" = task.id AND artifact."approvalStatus" = 'APPROVED'
      AND artifact."projectId" = task."projectId" AND artifact."mergeRequestIid" = task."mergeRequestIid"
      AND artifact."headSha" = task."headSha" AND artifact.generation = task.generation
      AND artifact."sourceBranch" = task."sourceBranch" AND artifact."targetBranch" = task."targetBranch"
  )`;
const rebaseReceipt = Prisma.sql`task.trigger = 'CI_REBASE' AND receipt.input->>'outputKind' = 'rebase'
  AND task."payloadJson"#>>'{ciRebase,targetHeadSha}' = receipt.input->>'baseSha'`;

function matchingReceipt(actor: SubstrateActorIdentity, runId?: string) {
  return Prisma.sql`FROM "SubstrateReviewReceipt" AS receipt
    JOIN "Task" AS task ON task.id = receipt."taskId" AND task."substrateReviewRunId" = receipt."runId"
    JOIN "SubstrateActorRun" AS run ON run."runId" = receipt."runId"
      AND run."taskId" = task.id AND run."targetSha" = receipt."targetSha"
    WHERE run.atespace = ${actor.atespace} AND run."actorName" = ${actor.name}
      AND run."actorUid" = ${actor.uid} AND run.state IN ('starting', 'running')
      AND task.status = 'RUNNING' AND task."headSha" = receipt."targetSha"
      AND CASE WHEN receipt.input->>'outputKind' = 'issue-plan'
        THEN task.trigger IN ('ISSUE_ASSIGNED_PLAN', 'ISSUE_PLAN_REVISED') AND task."issueIid"::text = receipt.input->>'issueIid'
          AND task."payloadJson"->>'substrateIssueBranch' = receipt.input->>'targetBranch'
        ELSE task."targetBranch" = receipt.input->>'targetBranch' END
      AND (receipt.input->>'outputKind' IS DISTINCT FROM 'approved-mr-implementation' OR (${approvedMrReceipt}))
      ${runId === undefined ? Prisma.empty : Prisma.sql`AND receipt."runId" = ${runId}`}`;
}

export class SubstrateReviewReceipts {
  constructor(private readonly db: ReceiptDb) {}

  async modelBinding(actor: SubstrateActorIdentity, project: { id: number; pathWithNamespace: string }): Promise<SubstrateReviewModelBinding | undefined> {
    const [row] = await this.db.$queryRaw<SubstrateReviewModelBinding[]>(Prisma.sql`
      SELECT receipt."runId", task."payloadJson"#>>'{providerResolved,model}' AS model,
        task."payloadJson"#>>'{providerResolved,credentialId}' AS "credentialId"
      ${matchingReceipt(actor)} AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL AND receipt."managerKey" IS NOT NULL
        AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND task."projectId" = ${project.id} AND task."projectPath" = ${project.pathWithNamespace}
        AND task.agent = 'codex' AND (
          task.trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW')
          OR (task.trigger IN ('MR_FIX_PLAN', 'MR_FIX_PLAN_REVISED') AND receipt.input->>'outputKind' = 'mr-fix-plan')
          OR (task.trigger IN ('ISSUE_ASSIGNED_PLAN', 'ISSUE_PLAN_REVISED') AND receipt.input->>'outputKind' = 'issue-plan')
          OR (${rebaseReceipt}) OR (${approvedMrReceipt})
        )
        AND task."payloadJson"#>>'{providerResolved,actual}' = 'custom'
        AND task."payloadJson"#>>'{providerResolved,gateway}' = 'codex-native-oauth'
        AND task."payloadJson"#>>'{providerResolved,model}' <> ''
        AND EXISTS (
          SELECT 1 FROM "AgentCredential" AS credential
          WHERE credential.id = task."payloadJson"#>>'{providerResolved,credentialId}'
            AND credential.agent = 'codex' AND credential.method = 'oauth' AND credential."disabledReason" IS NULL
        )
    `);
    return row;
  }

  stageInput(taskId: string, runOwner: string, runId: string, value: SubstrateReviewInput): Promise<boolean> {
    const input = reviewInput.parse(value);
    return this.db.$transaction(async tx => {
      const [task] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM "Task" WHERE id = ${taskId} AND "headSha" = ${input.targetSha}
          AND status = 'RUNNING' AND "runOwner" = ${runOwner}
          AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
          AND ${input.outputKind === "issue-plan"
            ? Prisma.sql`trigger IN ('ISSUE_ASSIGNED_PLAN', 'ISSUE_PLAN_REVISED') AND "issueIid" = ${input.issueIid!}
              AND "payloadJson"->>'substrateIssueBranch' = ${input.targetBranch}`
            : Prisma.sql`"targetBranch" = ${input.targetBranch} AND ${input.outputKind === "rebase"
              ? Prisma.sql`trigger = 'CI_REBASE' AND "payloadJson"#>>'{ciRebase,targetHeadSha}' = ${input.baseSha}
                AND "payloadJson"#>>'{ciRebase,targetProjectId}' = "projectId"::text AND "sourceBranch" = ${input.sourceBranch!}`
              : input.outputKind === "approved-mr-implementation"
                ? Prisma.sql`trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION' AND "sourceBranch" = ${input.sourceBranch!}
                  AND "payloadJson"#>>'{approvedPlan,artifactId}' = ${input.approvedPlan!.artifactId}
                  AND "payloadJson"#>>'{approvedPlan,planHash}' = ${input.approvedPlan!.planHash}
                  AND EXISTS (
                    SELECT 1 FROM "MergeRequestPlanArtifact" AS artifact WHERE artifact.id = ${input.approvedPlan!.artifactId}
                      AND artifact."planHash" = ${input.approvedPlan!.planHash} AND artifact."implementationTaskId" = "Task".id
                      AND artifact."approvalStatus" = 'APPROVED' AND artifact."projectId" = "Task"."projectId"
                      AND artifact."mergeRequestIid" = "Task"."mergeRequestIid" AND artifact."headSha" = "Task"."headSha"
                      AND artifact.generation = "Task".generation AND artifact."sourceBranch" = "Task"."sourceBranch"
                      AND artifact."targetBranch" = "Task"."targetBranch"
                  )`
                : input.outputKind === "mr-fix-plan" ? Prisma.sql`trigger IN ('MR_FIX_PLAN', 'MR_FIX_PLAN_REVISED')`
                  : Prisma.sql`trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW')`}`}
          AND ("substrateReviewRunId" IS NULL OR "substrateReviewRunId" = ${substrateRunId.parse(runId)}) FOR UPDATE
      `);
      if (!task) return false;
      const existing = await tx.substrateReviewReceipt.findUnique({ where: { runId } });
      if (existing && (existing.taskId !== taskId || !isDeepStrictEqual(existing.input, input))) return false;
      if (!existing) await tx.substrateReviewReceipt.create({ data: { runId, taskId, input, targetSha: input.targetSha } });
      await tx.task.update({ where: { id: taskId }, data: { substrateReviewRunId: runId } });
      return true;
    });
  }

  async input(actor: SubstrateActorIdentity, runId?: string): Promise<SubstrateReviewDiscovery | undefined> {
    const [row] = await this.db.$queryRaw<{ runId: string; input: SubstrateReviewInput }[]>(Prisma.sql`
      SELECT receipt."runId", receipt.input ${matchingReceipt(actor, runId)} AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL
        AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
    `);
    return row && { ...row.input, runId: row.runId, actorUid: actor.uid };
  }

  async stagedInput(taskId: string, runOwner: string, runId: string): Promise<SubstrateReviewInput | undefined> {
    const [row] = await this.db.$queryRaw<{ input: SubstrateReviewInput }[]>(Prisma.sql`
      SELECT receipt.input FROM "SubstrateReviewReceipt" AS receipt
      JOIN "Task" AS task ON task.id = receipt."taskId" AND task."substrateReviewRunId" = receipt."runId"
      WHERE receipt."taskId" = ${taskId} AND receipt."runId" = ${runId} AND task."runOwner" = ${runOwner}
        AND task.status = 'RUNNING' AND task."headSha" = receipt."targetSha"
        AND (receipt.input->>'outputKind' IS DISTINCT FROM 'approved-mr-implementation' OR (${approvedMrReceipt}))
        AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
    `);
    return row?.input;
  }

  bindManagerKey(runId: string, actor: SubstrateActorIdentity, key: string): Promise<"accepted" | "conflict" | "missing"> {
    if (!isManagerPublicKey(key)) return Promise.resolve("conflict");
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ managerKey: string | null }[]>(Prisma.sql`
        SELECT receipt."managerKey" ${matchingReceipt(actor, runId)}
        AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        FOR UPDATE OF task, run, receipt
      `);
      if (!row) return "missing";
      if (row.managerKey !== null) return row.managerKey === key ? "accepted" : "conflict";
      await tx.substrateReviewReceipt.update({ where: { runId }, data: { managerKey: key } });
      return "accepted";
    });
  }

  recordResult(runId: string, actor: SubstrateActorIdentity, result: SubstrateReviewResult,
    proof: ManagerProof): Promise<"accepted" | "conflict" | "missing" | "unverified"> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ result: Prisma.JsonValue | null; managerKey: string | null; outputKind: string | null; gitCandidate: Prisma.JsonValue | null }[]>(Prisma.sql`
        SELECT receipt.result, receipt."managerKey", receipt."gitCandidate", receipt.input->>'outputKind' AS "outputKind" ${matchingReceipt(actor, runId)} AND receipt."targetSha" = ${result.targetSha}
        FOR UPDATE OF task, run, receipt
      `);
      if (!row) return "missing";
      if (!row.managerKey || !verifyManagerProof(row.managerKey, runId, actor.uid, proof)) return "unverified";
      if (result.status !== "failed" && (["rebase", "approved-mr-implementation"].includes(row.outputKind ?? "") ||
        (result.status === "planned") !== (row.outputKind === "mr-fix-plan" || row.outputKind === "issue-plan"))) return "conflict";
      if (row.gitCandidate) return "conflict";
      if (row.result !== null) return isDeepStrictEqual(row.result, result) ? "accepted" : "conflict";
      await tx.substrateReviewReceipt.update({ where: { runId }, data: { result } });
      return "accepted";
    });
  }

  recordGitCandidate(runId: string, actor: SubstrateActorIdentity, input: SubstrateGitCandidateReceipt,
    proof: ManagerProof): Promise<"accepted" | "invalid" | "conflict" | "missing" | "unverified"> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ managerKey: string | null; gitCandidate: Prisma.JsonValue | null;
        result: Prisma.JsonValue | null; kind: string }[]>(Prisma.sql`
        SELECT receipt."managerKey", receipt."gitCandidate", receipt.result, receipt.input->>'outputKind' AS kind ${matchingReceipt(actor, runId)}
          AND ((${rebaseReceipt}) OR (${approvedMrReceipt}))
          AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
          AND receipt."targetSha" = ${input.targetSha} AND receipt.input->>'baseSha' = ${input.baseSha}
          AND task."sourceBranch" = receipt.input->>'sourceBranch'
        FOR UPDATE OF task, run, receipt
      `);
      if (!row) return "missing";
      if (!row.managerKey || !verifyManagerProof(row.managerKey, runId, actor.uid, proof, "git-candidate")) return "unverified";
      if (row.result !== null) return "conflict";
      const { bundle, ...candidate } = input;
      const bytes = Buffer.from(bundle, "base64url");
      if ((!bytes.length && (row.kind !== "rebase" ||
        (candidate.candidateSha !== candidate.targetSha && candidate.candidateSha !== candidate.baseSha)))
        || bytes.length > bundleLimit || bytes.toString("base64url") !== bundle ||
        createHash("sha256").update(bytes).digest("hex") !== candidate.bundleSha256) return "invalid";
      if (row.gitCandidate !== null) return isDeepStrictEqual(row.gitCandidate, candidate) ? "accepted" : "conflict";
      await tx.substrateReviewReceipt.update({ where: { runId },
        data: { gitCandidate: candidate, gitCandidateBundle: Uint8Array.from(bytes) } });
      return "accepted";
    });
  }

  async gitCandidate(taskId: string, runOwner: string, runId: string) {
    const [row] = await this.db.$queryRaw<{ gitCandidate: Omit<SubstrateGitCandidateReceipt, "bundle">; gitCandidateBundle: Uint8Array }[]>(Prisma.sql`
      SELECT receipt."gitCandidate", receipt."gitCandidateBundle" FROM "SubstrateReviewReceipt" AS receipt
        JOIN "Task" AS task ON task.id = receipt."taskId" AND task."substrateReviewRunId" = receipt."runId"
      WHERE task.id = ${taskId} AND task."runOwner" = ${runOwner} AND receipt."runId" = ${runId}
        AND task.status = 'RUNNING' AND task."headSha" = receipt."targetSha"
        AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND ((${rebaseReceipt}) OR (${approvedMrReceipt}))
        AND task."sourceBranch" = receipt.input->>'sourceBranch' AND task."targetBranch" = receipt.input->>'targetBranch'
        AND receipt."gitCandidate" IS NOT NULL AND receipt."gitCandidateBundle" IS NOT NULL
    `);
    return row ? { ...row.gitCandidate, bytes: row.gitCandidateBundle } : undefined;
  }

  async result(taskId: string, runId: string): Promise<SubstrateReviewResult | undefined> {
    const row = await this.db.substrateReviewReceipt.findUnique({ where: { runId }, select: { result: true, taskId: true } });
    if (row?.taskId !== taskId) return undefined;
    const value = substrateReviewResult.safeParse(row.result);
    return value.success ? value.data : undefined;
  }
}
