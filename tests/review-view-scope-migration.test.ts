import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase } from "./helpers/test-database.ts";

/**
 * review-view-design §14.8: the migration that turns the project's boolean
 * into a three-state mode and adds the group / system layers. Production had
 * no project switched on, and the mapping must not change any project's
 * behaviour: true → `on`, false (or no row) → `inherit`, and the system layer
 * starts at `default_off`, which is what "no row" meant before.
 */

const migrationsDir = path.join(process.cwd(), "apps/server/prisma/migrations");
const MIGRATION = "20261109140000_review_view_scope_settings";
const PROJECT_SETTING_MIGRATION = "20261109120000_project_setting";

async function migrationSql(name: string): Promise<string> {
  return readFile(path.join(migrationsDir, name, "migration.sql"), "utf8");
}

/** One statement per call: Prisma's raw execution does not take a script. */
function statements(sql: string): string[] {
  return sql
    .replace(/^--[^\n]*\n/gm, "")
    .split(/;\s*\n/)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
}

describe("review view scope settings migration (text)", () => {
  it("runs after the review view baseline migration and is the latest one", async () => {
    const names = (await readdir(migrationsDir)).filter((name) => /^\d{14}_/.test(name)).sort();
    expect(names.indexOf(MIGRATION)).toBeGreaterThan(names.indexOf("20261109130000_review_view_baseline"));
    expect(names.indexOf(MIGRATION)).toBeGreaterThan(names.indexOf(PROJECT_SETTING_MIGRATION));
  });

  it("maps true to on, leaves every other project at inherit, then drops the boolean", async () => {
    const sql = await migrationSql(MIGRATION);
    const ordered = [
      `ALTER TABLE "ProjectSetting" ADD COLUMN "reviewViewMode" TEXT NOT NULL DEFAULT 'inherit';`,
      `UPDATE "ProjectSetting" SET "reviewViewMode" = 'on' WHERE "reviewViewEnabled" = true;`,
      `ALTER TABLE "ProjectSetting" DROP COLUMN "reviewViewEnabled";`,
    ];
    let cursor = -1;
    for (const statement of ordered) {
      const at = sql.indexOf(statement);
      expect(at, statement).toBeGreaterThan(cursor);
      cursor = at;
    }
    // Nothing else rewrites existing rows.
    expect(sql.match(/^UPDATE /gm)).toHaveLength(1);
  });

  it("starts groups at inherit and the system at default_off", async () => {
    const sql = await migrationSql(MIGRATION);
    expect(sql).toMatch(/CREATE TABLE "GroupSetting" \([\s\S]*"reviewViewMode" TEXT NOT NULL DEFAULT 'inherit'/);
    expect(sql).toMatch(/CREATE TABLE "SystemSetting" \([\s\S]*"reviewViewMode" TEXT NOT NULL DEFAULT 'default_off'/);
    // No row is inserted: a missing system row reads as default_off.
    expect(sql).not.toContain("INSERT INTO");
  });
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const describePrisma = testDatabaseUrl ? describe : describe.skip;
const prismaClientModule = "../apps/server/node_modules/@prisma/client/index.js";

interface RawClient {
  $executeRawUnsafe(query: string): Promise<number>;
  $queryRawUnsafe<T = unknown>(query: string): Promise<T>;
  $disconnect(): Promise<void>;
}

describePrisma("review view scope settings migration on Postgres", () => {
  let prisma: RawClient;

  beforeAll(async () => {
    const databaseUrl = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "review_view_scope");
    await resetPrismaDatabase(databaseUrl);
    const { PrismaClient } = await import(prismaClientModule) as {
      PrismaClient: new (options: { datasources: { db: { url: string } } }) => RawClient;
    };
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    // Back to the state before this migration: the pushed schema already has
    // the new tables and column.
    for (const table of ["ProjectSetting", "GroupSetting", "SystemSetting"]) {
      await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${table}"`);
    }
    for (const statement of statements(await migrationSql(PROJECT_SETTING_MIGRATION))) {
      await prisma.$executeRawUnsafe(statement);
    }
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("keeps an enabled project on and every other project inheriting the default_off system", async () => {
    await prisma.$executeRawUnsafe(`INSERT INTO "ProjectSetting" ("projectId", "reviewViewEnabled", "updatedByUserId", "updatedAt")
      VALUES (1, true, 7, CURRENT_TIMESTAMP), (2, false, 8, CURRENT_TIMESTAMP)`);

    for (const statement of statements(await migrationSql(MIGRATION))) {
      await prisma.$executeRawUnsafe(statement);
    }

    const rows = await prisma.$queryRawUnsafe<Array<{ projectId: number; reviewViewMode: string; updatedByUserId: number }>>(
      `SELECT "projectId", "reviewViewMode", "updatedByUserId" FROM "ProjectSetting" ORDER BY "projectId"`,
    );
    expect(rows).toEqual([
      { projectId: 1, reviewViewMode: "on", updatedByUserId: 7 },
      { projectId: 2, reviewViewMode: "inherit", updatedByUserId: 8 },
    ]);
    const columns = await prisma.$queryRawUnsafe<Array<{ column_name: string }>>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'ProjectSetting' ORDER BY column_name`,
    );
    expect(columns.map((column) => column.column_name)).not.toContain("reviewViewEnabled");
    expect(await prisma.$queryRawUnsafe(`SELECT count(*)::int AS count FROM "SystemSetting"`)).toEqual([{ count: 0 }]);
  });
});
