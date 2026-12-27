import type { FastifyInstance } from "fastify";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { substrateActorVerifier } from "./review-intake.ts";
import { SUBSTRATE_SESSION_AUDIENCE } from "./session-boot-intake.ts";
import type { SubstrateActorIdentity } from "./review-receipt.ts";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const checkoutSource = z.object({
  targetSha: sha, baseSha: sha, targetBranch: z.string().min(1).max(255), repositoryUrl: z.string().url(),
});

export class SubstrateSessionCheckoutStore {
  constructor(private readonly db: Pick<PrismaClient, "$queryRaw">) {}

  async input(actor: SubstrateActorIdentity) {
    const [source] = await this.db.$queryRaw<{ runId: string; headSha: string; input: unknown }[]>(Prisma.sql`
      SELECT run."sessionId" AS "runId", task."headSha", review.input
      FROM "SubstrateActorRun" AS run
      JOIN "AgentSession" AS opening ON opening.id = run."sessionId" AND opening."taskId" = run."taskId"
      JOIN "Task" AS task ON task.id = run."taskId" AND task."headSha" = run."targetSha"
      JOIN "SubstrateReviewReceipt" AS review ON review."runId" = task."substrateReviewRunId"
        AND review."taskId" = task.id AND review."targetSha" = task."headSha"
      WHERE run."actorUid" = ${actor.uid} AND run."actorName" = ${actor.name} AND run.atespace = ${actor.atespace}
        AND opening.agent = task.agent AND opening."agentAddon" IS NOT DISTINCT FROM task."agentAddon"
        AND run.state IN ('starting', 'running') AND opening.status = 'OPEN' AND opening."gitlabUserId" > 0
        AND opening."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND review."managerKey" IS NOT NULL AND review.result->>'status' = 'completed'
    `);
    const input = checkoutSource.safeParse(source?.input);
    if (!source || !input.success || input.data.targetSha !== source.headSha) return;
    return { ...input.data, runId: source.runId, actorUid: actor.uid };
  }
}

export function registerSubstrateSessionCheckout(app: FastifyInstance, store: SubstrateSessionCheckoutStore, issuer: string): void {
  const verify = substrateActorVerifier(issuer, undefined, SUBSTRATE_SESSION_AUDIENCE);
  app.get("/internal/substrate/session/checkout", async (request, reply) => {
    const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
    const actor = token && await verify(token, reply.raw);
    if (!actor) return reply.code(401).send();
    const input = await store.input(actor);
    if (!input) return reply.code(404).send();
    return reply.header("cache-control", "no-store").send(input);
  });
}
