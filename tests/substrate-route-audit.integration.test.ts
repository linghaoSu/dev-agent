import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase } from "./helpers/test-database.ts";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration("Substrate route audit", () => {
  it("counts each recent task once and keeps unproven routes separate", async () => {
    const url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "route_audit");
    await resetPrismaDatabase(url);
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    const db = new PrismaClient({ datasources: { db: { url } } });
    try {
      const task = { projectId: 1, projectPath: "test/audit", trigger: "SLASH_REVIEW", status: "COMPLETED",
        payloadJson: {}, dedupeKey: "audit", errorMessage: "private" };
      const pinned = { runnerSubstrateReview: true };
      await db.task.createMany({ data: [
        { ...task, id: "one", substrateReviewRunId: "main" },
        { ...task, id: "two", payloadJson: pinned, status: "FAILED" },
        { ...task, id: "three", containerId: "unidentified" },
        { ...task, id: "four", payloadJson: { runnerRoute: "ax" } },
        { ...task, id: "five", payloadJson: { runnerRoute: "docker" } },
        { ...task, id: "six", payloadJson: { ...pinned, runnerRoute: "docker" } },
        { ...task, id: "seven", payloadJson: pinned, status: "PENDING" },
        { ...task, id: "eight", projectId: 2, trigger: "CI_REBASE" },
        { ...task, id: "nine", projectId: 2, trigger: "CI_REBASE" },
        { ...task, id: "hover", trigger: "MR_REVIEW_VIEW_HOVER", payloadJson: {
          substrateViewPrewarmGo: { input: { runId: "go" } }, substrateViewPrewarmVue: { input: { runId: "vue" } },
        } },
        { ...task, id: "old", createdAt: new Date(0) },
      ] });
      const actor = { atespace: "test", templateSpace: "test", templateName: "t", templateVersion: "1",
        targetSha: "a".repeat(40), planHash: "test", state: "released" };
      await db.substrateActorRun.createMany({ data: [
        { ...actor, taskId: "one", runId: "main", actorUid: "a", actorName: "a" },
        { ...actor, taskId: "one", runId: "other", actorUid: "b", actorName: "b" },
        { ...actor, taskId: "hover", runId: "go", actorUid: "g", actorName: "g" },
        { ...actor, taskId: "hover", runId: "vue", actorUid: "v", actorName: "v" },
        { ...actor, taskId: "nine", runId: "aux", actorUid: "c", actorName: "c" },
      ] });
      const sql = readFileSync(new URL("../scripts/substrate-route-audit.sql", import.meta.url), "utf8");
      const rows = await db.$queryRawUnsafe(sql);
      const row = { projectId: 1, trigger: "SLASH_REVIEW", agent: "codex", status: "COMPLETED", tasks: 1n };
      expect(rows).toHaveLength(9);
      expect(rows).toEqual(expect.arrayContaining([
        ...["substrate_actor", "container_only", "legacy_ax", "docker_marker", "mixed"].map(evidence => ({ ...row, evidence })),
        { ...row, trigger: "MR_REVIEW_VIEW_HOVER", evidence: "substrate_actor" },
        { ...row, status: "PENDING", evidence: "pending" },
        { ...row, status: "FAILED", evidence: "substrate_marker" },
        { ...row, projectId: 2, trigger: "CI_REBASE", evidence: "no_evidence", tasks: 2n },
      ]));
    } finally {
      await db.$disconnect();
    }
  }, 120_000);
});
