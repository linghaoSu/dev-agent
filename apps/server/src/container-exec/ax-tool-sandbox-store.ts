import { randomUUID } from "node:crypto";

import type { PrismaClient } from "@prisma/client";
import { validateAxTaskRef, type AxClient, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";

type Database = Pick<PrismaClient, "$queryRaw" | "axToolSandbox">;

export interface AxToolSandboxScope {
  atespace: string;
  /** Stable digest of the GitLab instance, project, full commit and normalized launch config. */
  scopeKey: string;
}

export interface AxToolSandboxGeneration extends AxToolSandboxScope {
  name: string;
}

export interface AxToolSandboxUse extends AxToolSandboxGeneration {
  owner: string;
}

function freshSandboxName(atespace: string): string {
  const name = "ci-agent-tool-" + randomUUID().replaceAll("-", "");
  validateAxTaskRef({ atespace, name });
  return name;
}

function scopeFilter({ atespace, scopeKey }: AxToolSandboxScope) {
  return { atespace, scopeKey };
}

function generationFilter({ name, ...scope }: AxToolSandboxGeneration) {
  return { ...scopeFilter(scope), name };
}

/**
 * Shared PostgreSQL contract. Persist the use before sending any Guest or
 * control-plane RPC. Unknown starts or finishes keep their ownership across
 * restarts. Future recovery must prove the exact process is no longer active.
 */
export class AxToolSandboxStore {
  constructor(private readonly db: Database) {}

  async tryAcquire(scope: AxToolSandboxScope): Promise<AxToolSandboxUse | undefined> {
    const { atespace, scopeKey } = scope;
    if (!/^[a-f0-9]{64}$/.test(scopeKey)) throw new Error("Invalid AX tool scope key");
    const candidate = freshSandboxName(atespace);
    const owner = randomUUID();
    const [claim] = await this.db.$queryRaw<AxToolSandboxUse[]>`
      INSERT INTO "AxToolSandbox" ("atespace", "scopeKey", "name", "phase", "owner")
        VALUES (${atespace}, ${scopeKey}, ${candidate}, 'IN_USE', ${owner})
      ON CONFLICT ("atespace", "scopeKey") DO UPDATE
        SET "name" = CASE WHEN "AxToolSandbox"."phase" = 'RETIRED' THEN EXCLUDED."name" ELSE "AxToolSandbox"."name" END,
          "owner" = EXCLUDED."owner", "phase" = 'IN_USE', "idleSince" = NULL
        WHERE "AxToolSandbox"."phase" IN ('IDLE', 'RETIRED')
      RETURNING "atespace", "scopeKey", "name", "owner"
    `;
    return claim;
  }

  /**
   * The owner releases only when provisioning effects, process termination and
   * scratch cleanup are confirmed, or when no RPC was sent. A durable tool
   * invocation always requires physical retirement before the next use.
   */
  async release(use: AxToolSandboxUse): Promise<boolean> {
    const [released] = await this.db.$queryRaw<Array<{ released: boolean }>>`
      UPDATE "AxToolSandbox" SET "phase" = 'IDLE', "owner" = NULL, "invocationJson" = NULL, "probeAfter" = NULL,
        "idleSince" = clock_timestamp() AT TIME ZONE 'UTC'
      WHERE "atespace" = ${use.atespace} AND "scopeKey" = ${use.scopeKey} AND "name" = ${use.name}
        AND "owner" = ${use.owner} AND "phase" = 'IN_USE'
        AND "invocationJson" IS NULL
      RETURNING true AS "released"
    `;
    return released?.released ?? false;
  }

  /**
   * Fresh and retried retirements have separate budgets. Unavailable AX Tasks
   * cannot consume the slots reserved for idle scopes, even after a restart.
   */
  async retirementCandidates(atespace: string, before: Date, limits: { fresh: number; retry: number }): Promise<{
    fresh: AxToolSandboxGeneration[]; retry: AxToolSandboxGeneration[];
  }> {
    if ([limits.fresh, limits.retry].some(limit => !Number.isSafeInteger(limit) || limit <= 0)) {
      throw new Error("Invalid AX tool retirement batch size");
    }
    const [fresh, retry] = await Promise.all([
      this.db.axToolSandbox.findMany({
        where: { atespace, phase: "IDLE", idleSince: { lt: before } },
        orderBy: [{ idleSince: "asc" }, { atespace: "asc" }, { scopeKey: "asc" }],
        select: { atespace: true, scopeKey: true, name: true },
        take: limits.fresh,
      }),
      this.db.$queryRaw<AxToolSandboxGeneration[]>`
        SELECT "atespace", "scopeKey", "name" FROM "AxToolSandbox"
        WHERE "atespace" = ${atespace}
          AND (("phase" = 'RETIRING' AND ("probeAfter" IS NULL OR "probeAfter" <= (clock_timestamp() AT TIME ZONE 'UTC')))
            OR ("phase" = 'IN_USE' AND "invocationJson" IS NULL AND "probeAfter" <= (clock_timestamp() AT TIME ZONE 'UTC')))
        ORDER BY "probeAfter" ASC NULLS FIRST, "atespace", "scopeKey" LIMIT ${limits.retry}
      `,
    ]);
    return { fresh, retry };
  }

  /**
   * Claim a probe of the same immutable generation, then defer its next probe
   * using the database clock. An old remote completion cannot affect a new name.
   */
  async claimRetirement(generation: AxToolSandboxGeneration, before: Date, retryDelayMs: number): Promise<boolean> {
    if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs <= 0 || retryDelayMs > 2_147_483_647) {
      throw new Error("Invalid AX tool retirement probe delay");
    }
    const [claimed] = await this.db.$queryRaw<Array<{ claimed: boolean }>>`
      UPDATE "AxToolSandbox" SET "phase" = 'RETIRING', "owner" = NULL,
        "probeAfter" = (clock_timestamp() AT TIME ZONE 'UTC') + ${retryDelayMs} * INTERVAL '1 millisecond'
      WHERE "atespace" = ${generation.atespace} AND "scopeKey" = ${generation.scopeKey} AND "name" = ${generation.name}
        AND (("phase" = 'IDLE' AND "idleSince" < ${before}) OR
          ("phase" = 'RETIRING' AND ("probeAfter" IS NULL OR "probeAfter" <= (clock_timestamp() AT TIME ZONE 'UTC'))) OR
          ("phase" = 'IN_USE' AND "invocationJson" IS NULL AND "probeAfter" <= (clock_timestamp() AT TIME ZONE 'UTC')))
      RETURNING true AS "claimed"
    `;
    return claimed?.claimed ?? false;
  }

  /** A failed lookup and an existing actor both leave the retirement fence in place. */
  async confirmRetirement(generation: AxToolSandboxGeneration, client: Pick<AxClient, "getTask">): Promise<boolean> {
    const where = { ...generationFilter(generation), phase: "RETIRING" as const };
    if (!await this.db.axToolSandbox.findFirst({ where, select: { name: true } })) return false;
    const ref: AxTaskRef = { atespace: generation.atespace, name: generation.name };
    if (await client.getTask(ref) !== undefined) return false;
    const settled = await this.db.axToolSandbox.updateMany({ where, data: { phase: "RETIRED", idleSince: null, probeAfter: null } });
    return settled.count === 1;
  }
}
