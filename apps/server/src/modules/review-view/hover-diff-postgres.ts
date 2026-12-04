import { Prisma, type PrismaClient } from "@prisma/client";
import type { DiffSnapshot } from "@ci-agent/shared";

import type { RetentionRule } from "../../ports/settings-retention.ts";
import type { ReviewViewHoverDiffRef } from "./hover-diff-store.ts";

const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_PROJECT_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 512;
const SWEEP_LIMIT = 128;

type HoverDiffDb = Pick<PrismaClient, "$queryRaw" | "$executeRaw" | "$transaction">;
type HandoffWrite = "stored" | "capacity" | "stale";

function viewScope(ref: ReviewViewHoverDiffRef) {
  return Prisma.sql`v.id = ${ref.viewId} AND v."projectId" = ${ref.projectId}
    AND v."mergeRequestIid" = ${ref.mergeRequestIid}
    AND v.generation = ${ref.generation} AND v."headSha" = ${ref.headSha}`;
}

// A pending dispatch or a recovering consumer still needs the row across replicas.
const activeHandoff = Prisma.sql`
  v."viewTaskId" = h."viewTaskId" AND EXISTS (
    SELECT 1 FROM "Task" t WHERE t.status IN ('PENDING', 'RUNNING') AND (
      t.id = h."viewTaskId" OR (t."projectId" = v."projectId" AND t."mergeRequestIid" = v."mergeRequestIid"
        AND t.generation = v.generation AND t."headSha" = v."headSha" AND t.trigger = 'MR_REVIEW_VIEW_HOVER'
        AND t."payloadJson"#>>'{reviewViewHover,viewId}' = h."viewId"
        AND t."payloadJson"#>>'{reviewViewHover,viewTaskId}' = h."viewTaskId"
        AND t."payloadJson"#>>'{reviewViewHover,handoff}' = 'postgres')
    )
  )`;

export function postgresReviewViewHoverDiffStore(db: HoverDiffDb) {
  return {
    async write(ref: ReviewViewHoverDiffRef, diff: DiffSnapshot): Promise<HandoffWrite> {
      if (!ref.viewTaskId) return "stale";
      const json = JSON.stringify(diff);
      const bytes = Buffer.byteLength(json);
      return db.$transaction(async (tx) => {
        // Serialize budget decisions across replicas. The count has a hard bound.
        await tx.$queryRaw(Prisma.sql`SELECT 1::int FROM pg_advisory_xact_lock(hashtext('ci-agent:review-view-hover-handoff'))`);
        const scoped = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT v.id FROM "ReviewView" v WHERE ${viewScope(ref)}
            AND v."viewTaskId" = ${ref.viewTaskId} AND v.status = 'GENERATING'
          FOR SHARE`);
        if (!scoped.length) return "stale";
        // Reclaim stale producer rows before charging the budget, including superseded queued work that never settled.
        await tx.$executeRaw(Prisma.sql`DELETE FROM "ReviewViewHoverHandoff" h USING "ReviewView" v
          WHERE h."viewId" = v.id AND (
            (v.id = ${ref.viewId} AND h."viewTaskId" <> ${ref.viewTaskId}) OR
            (NOT COALESCE((${activeHandoff}), false) AND v.id <> ${ref.viewId} AND EXISTS (
              SELECT 1 FROM "MergeRequestLifecycle" l WHERE l."projectId" = v."projectId"
                AND l."mergeRequestIid" = v."mergeRequestIid"
                AND (l.status <> 'OPEN' OR l.generation <> v.generation OR l."headSha" <> v."headSha")
            ))
          )`);
        if (bytes > MAX_ENTRY_BYTES) return "capacity";
        const [size] = await tx.$queryRaw<Array<{ entries: number; bytes: number; projectBytes: number }>>(Prisma.sql`
          SELECT count(*)::int AS entries, COALESCE(sum(h."byteSize"), 0)::int AS bytes,
            COALESCE(sum(h."byteSize") FILTER (WHERE v."projectId" = ${ref.projectId}), 0)::int AS "projectBytes"
          FROM "ReviewViewHoverHandoff" h JOIN "ReviewView" v ON v.id = h."viewId"
          WHERE (h."viewId", h."viewTaskId") <> (${ref.viewId}, ${ref.viewTaskId})`);
        if (!size || size.entries >= MAX_ROWS || size.bytes + bytes > MAX_TOTAL_BYTES ||
          size.projectBytes + bytes > MAX_PROJECT_BYTES) return "capacity";
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO "ReviewViewHoverHandoff" ("viewId", "viewTaskId", "diffJson", "byteSize", "expiresAt")
          VALUES (${ref.viewId}, ${ref.viewTaskId}, CAST(${json} AS jsonb), ${bytes},
            (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '24 hours')
          ON CONFLICT ("viewId", "viewTaskId") DO UPDATE SET
            "diffJson" = excluded."diffJson", "byteSize" = excluded."byteSize", "expiresAt" = excluded."expiresAt"`);
        return "stored";
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    },

    async read(ref: ReviewViewHoverDiffRef): Promise<DiffSnapshot | undefined> {
      if (!ref.viewTaskId) return undefined;
      const [row] = await db.$queryRaw<Array<{ diffJson: DiffSnapshot }>>(Prisma.sql`
        SELECT h."diffJson" FROM "ReviewViewHoverHandoff" h JOIN "ReviewView" v ON v.id = h."viewId"
        WHERE ${viewScope(ref)} AND h."viewTaskId" = ${ref.viewTaskId} AND v."viewTaskId" = h."viewTaskId"
          AND (h."expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') OR (${activeHandoff}))`);
      return row?.diffJson;
    },

    async remove(ref: ReviewViewHoverDiffRef): Promise<void> {
      if (!ref.viewTaskId) return;
      await db.$executeRaw(Prisma.sql`
        DELETE FROM "ReviewViewHoverHandoff" h USING "ReviewView" v
        WHERE ${viewScope(ref)} AND v.id = h."viewId" AND h."viewTaskId" = ${ref.viewTaskId}`);
    },

    retention: {
      key: "reviewView.hoverHandoffs",
      owner: "reviewView",
      async sweep() {
        const removed = await db.$executeRaw(Prisma.sql`
          DELETE FROM "ReviewViewHoverHandoff" WHERE ("viewId", "viewTaskId") IN (
            SELECT h."viewId", h."viewTaskId" FROM "ReviewViewHoverHandoff" h JOIN "ReviewView" v ON v.id = h."viewId"
            WHERE h."expiresAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AND NOT COALESCE((${activeHandoff}), false)
            ORDER BY h."expiresAt", h."viewId", h."viewTaskId" LIMIT ${SWEEP_LIMIT} FOR UPDATE OF h SKIP LOCKED
          )`);
        return { removed };
      },
    } satisfies RetentionRule,
  };
}

export type PostgresReviewViewHoverDiffStore = ReturnType<typeof postgresReviewViewHoverDiffStore>;
