import { isDeepStrictEqual } from "node:util";
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { NativeTurnScope } from "./session-turn-attachment.ts";
import { sessionTurnScope, type SessionTurnApproval } from "./session-turn-selection.ts";

const uuid = z.string().uuid().refine(value => value !== "00000000-0000-0000-0000-000000000000");
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const approval = z.object({
  binding: sessionTurnScope, approvalId: uuid, threadId: uuid, turnId: uuid, digest,
}).strict();
const note = z.object({ noteId: z.number().int().safe().positive(), noteDigest: digest }).strict();
const stored = approval.extend({ note: note.optional() });
const slot = z.union([stored, z.object({ spent: uuid }).strict()]);
type Grant = z.infer<typeof stored>;
type Binding = SessionTurnApproval["binding"];
type Tx = Prisma.TransactionClient;
type Note = z.infer<typeof note>;

// Attachment and confirmation deadlines are checked by the issuing process.
// This slot uses the database clock for the separate, post-confirmation window.
async function lock(tx: Tx, binding: Binding) {
  const b = binding;
  await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${b.taskId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "AgentSession" WHERE id = ${b.sessionId} AND "taskId" = ${b.taskId} FOR UPDATE`;
  const [row] = await tx.$queryRaw<{ grant: unknown; claimUntil: Date }[]>`
    SELECT m."turnGrant" AS "grant", idle."runClaimUntil" AS "claimUntil"
    FROM "Task" t
    JOIN "MergeRequestLifecycle" mr ON mr."projectId" = t."projectId" AND mr."mergeRequestIid" = t."mergeRequestIid"
      AND mr.generation = t.generation AND mr.status = 'OPEN' AND mr."headSha" = t."headSha"
    JOIN "AgentSession" s ON s."taskId" = t.id AND s.status = 'OPEN' AND s.agent = 'codex'
    JOIN "SubstrateSessionModel" m ON m."sessionId" = s.id AND m."taskId" = t.id
      AND m."targetSha" = t."headSha" AND m."gitlabUserId" = s."gitlabUserId"
    JOIN "AgentCredential" c ON c.id = m."credentialId" AND c."ownerGitlabUserId" = s."gitlabUserId"
      AND c.agent = 'codex' AND c.method = 'oauth' AND c."disabledReason" IS NULL
    JOIN "SubstrateActorRun" r ON r."taskId" = t.id AND r."sessionId" = s.id AND r."runId" = s.id
      AND r."targetSha" = t."headSha" AND r.state = 'running' AND r."historyKey" = '' AND r."sessionTeardownUntil" IS NULL
    JOIN "SubstrateSessionIdle" idle ON idle."sessionId" = s.id AND idle."openedAt" = s."createdAt"
      AND idle."actorUid" = r."actorUid" AND idle."suspendReservation" IS NULL
    JOIN "SubstrateReviewReceipt" receipt ON receipt."taskId" = t.id AND receipt."runId" = t."substrateReviewRunId"
      AND receipt."targetSha" = t."headSha" AND receipt."managerKey" IS NOT NULL AND receipt.result->>'status' = 'completed'
    WHERE t.id = ${b.taskId} AND t."projectId" = ${b.projectId} AND t."mergeRequestIid" = ${b.mergeRequestIid}
      AND t.generation = ${b.generation} AND t."headSha" = ${b.headSha} AND t.agent = 'codex' AND t.status = 'COMPLETED'
      AND t.trigger IN ('SLASH_REVIEW', 'MR_ASSIGNED_REVIEW', 'MR_UPDATED_REVIEW')
      AND t."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb AND NOT t."privateReviewQuestion"
      AND s.id = ${b.sessionId} AND s."createdAt" = ${new Date(b.openedAt)} AND s."gitlabUserId" = ${b.gitlabUserId}
      AND s."expiresAt" = ${new Date(b.expiresAt)} AND m."authorizedUntil" = ${new Date(b.authorizedUntil)}
      AND m."credentialId" = ${b.credentialId} AND r."actorUid" = ${b.actorUid} AND r."sessionBootId" = ${b.bootId}
      AND idle."runOwner" = ${b.runOwner} AND idle."checkpointJson"->>'generation' = ${b.bootId}
      AND idle."checkpointJson"->'inputRevision' = to_jsonb(${b.inputRevision}::bigint)
    FOR UPDATE OF m FOR SHARE OF mr, c, r, idle, receipt`;
  if (!row) return;
  const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  if (!clock) return;
  const now = clock.now.getTime();
  if (Math.min(row.claimUntil.getTime(), b.authorizedUntil, b.expiresAt) <= now) return;
  return { previous: row.grant === null ? undefined : slot.parse(row.grant) };
}

/** Hold the foreground grant in the same transaction that claims a model
 * attempt or a public reply. A detached or replaced reservation is never
 * reconstructed from the task. The caller must also check the in-memory port. */
export async function lockBoundSessionTurn(tx: Tx, scope: NativeTurnScope): Promise<boolean> {
  const { approvalId, noteId, noteDigest, ...owner } = scope;
  const row = await tx.substrateSessionModel.findUnique({
    where: { sessionId: owner.sessionId }, select: { turnGrant: true },
  });
  const candidate = stored.safeParse(row?.turnGrant);
  if (!candidate.success || candidate.data.approvalId !== approvalId ||
      !isDeepStrictEqual(candidate.data.note, { noteId, noteDigest })) return false;
  const { binding } = candidate.data;
  for (const key of Object.keys(owner) as (keyof typeof owner)[]) {
    if (owner[key] !== binding[key]) return false;
  }
  const held = await lock(tx, binding);
  return isDeepStrictEqual(held?.previous, candidate.data);
}

/** Internal storage only. Caller must separately revalidate GitLab access,
 * the canonical public note and credential scope before attempting a bind. */
export class SessionTurnGrants {
  private readonly db: Pick<PrismaClient, "$transaction">;
  constructor(db: Pick<PrismaClient, "$transaction">) { this.db = db; }

  async current(binding: Binding): Promise<boolean> {
    const parsed = sessionTurnScope.safeParse(binding);
    return parsed.success && this.db.$transaction(async tx => !!await lock(tx, parsed.data));
  }

  async reserve(pin: SessionTurnApproval, signal: AbortSignal, replaceUnboundId?: string): Promise<boolean> {
    const { confirmBefore, ...input } = pin;
    const parsed = approval.safeParse(input);
    if (!parsed.success || signal.aborted || !(confirmBefore > Date.now())) return false;
    const { binding } = parsed.data;
    return this.db.$transaction(async tx => {
      const live = await lock(tx, binding);
      if (!live || signal.aborted || !(confirmBefore > Date.now())) return false;
      const { previous } = live;
      if (previous && "spent" in previous) {
        if (previous.spent === input.approvalId) return false;
      } else if (previous) {
        if (previous.approvalId === input.approvalId) return false;
        if (isDeepStrictEqual(previous.binding, binding) &&
            (previous.note || previous.approvalId !== replaceUnboundId)) return false;
      }
      await save(tx, parsed.data);
      signal.throwIfAborted();
      return true;
    });
  }

  async bind(binding: Binding, approvalId: string, identity: Note, signal: AbortSignal) {
    const owner = sessionTurnScope.safeParse(binding);
    const verified = note.safeParse(identity);
    if (!owner.success || !verified.success || !uuid.safeParse(approvalId).success || signal.aborted) return;
    return this.db.$transaction(async tx => {
      const live = await lock(tx, owner.data);
      const grant = live?.previous;
      if (!grant || "spent" in grant || grant.approvalId !== approvalId || !isDeepStrictEqual(grant.binding, owner.data) ||
          signal.aborted) return;
      if (grant.note && !isDeepStrictEqual(grant.note, verified.data)) return;
      if (!grant.note) await save(tx, { ...grant, note: verified.data });
      signal.throwIfAborted();
      return { threadId: grant.threadId, turnId: grant.turnId, digest: grant.digest };
    });
  }

  abandon(sessionId: string, approvalId: string) {
    return this.clear(sessionId, approvalId, true);
  }

  async clear(sessionId: string, approvalId: string, unboundOnly = false) {
    if (!uuid.safeParse(sessionId).success || !uuid.safeParse(approvalId).success) return false;
    return this.db.$transaction(async tx => {
      // A lost COMMIT reply can race this cleanup. Lock by the immutable key
      // before inspecting the UUID so a prior version cannot skip the CAS.
      await tx.$queryRaw`SELECT "sessionId" FROM "SubstrateSessionModel" WHERE "sessionId" = ${sessionId} FOR UPDATE`;
      return (await tx.$executeRaw`
        UPDATE "SubstrateSessionModel" SET "turnGrant" = jsonb_build_object('spent', ${approvalId}::text)
        WHERE "sessionId" = ${sessionId} AND "turnGrant"->>'approvalId' = ${approvalId}
          AND (NOT ${unboundOnly} OR "turnGrant"->'note' IS NULL)`) === 1;
    });
  }
}

async function save(tx: Tx, grant: Grant) {
  await tx.substrateSessionModel.update({ where: { sessionId: grant.binding.sessionId },
    data: { turnGrant: grant }, select: { sessionId: true } });
}
