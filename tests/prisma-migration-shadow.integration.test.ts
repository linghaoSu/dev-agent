import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { beforeAll, describe, expect, it } from "vitest";

import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl } from "./helpers/test-database.ts";

/**
 * Migration acceptance by shadow database (consolidation plan 1.4, M1):
 * scripts/check-prisma-migration-shadow.sh applies every migration to a real
 * PostgreSQL and diffs the result against schema.prisma.
 *
 * It replaced scripts/check-prisma-migration.sh, a text projection of the
 * migrations, which ran beside it until M2 (consolidation plan 1.4). The
 * rejection cases below were the agreement evidence, fed to both scripts;
 * since M2 they run against this script alone.
 */

const execFileAsync = promisify(execFile);
const describePrisma = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const rootDir = process.cwd();
const migrationDir = path.join(rootDir, "apps/server/prisma/migrations");
const shadowScript = path.join(rootDir, "scripts/check-prisma-migration-shadow.sh");

// Each run applies all migrations twice (reset, then Prisma's own shadow
// replay); about 10 s per run on CI.
const SHADOW_CASE_TIMEOUT_MS = 300_000;

function shadowDatabaseUrl(): string {
  return deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "migration_shadow");
}

interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function run(script: string, migrations: string, extraEnv: Record<string, string> = {}): Promise<RunResult> {
  try {
    const { stdout, stderr } = await execFileAsync("sh", [script], {
      cwd: rootDir,
      env: { ...process.env, PRISMA_MIGRATIONS_DIR: migrations, ...extraEnv },
      maxBuffer: 32 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string };
    return { ok: false, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

const runShadow = (migrations: string) => run(shadowScript, migrations, { SHADOW_DATABASE_URL: shadowDatabaseUrl() });

/** A copy of the migrations with one file rewritten; removed afterwards. */
async function withBrokenMigrations(
  migration: string,
  rewrite: (sql: string) => string,
  body: (migrations: string) => Promise<void>,
): Promise<void> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-shadow-migrations-"));
  try {
    const copy = path.join(tempDir, "migrations");
    await cp(migrationDir, copy, { recursive: true });
    const file = path.join(copy, migration, "migration.sql");
    const original = await readFile(file, "utf8");
    const rewritten = rewrite(original);
    expect(rewritten, `the rewrite of ${migration} must change it`).not.toBe(original);
    await writeFile(file, rewritten, "utf8");
    await body(copy);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

describePrisma("Prisma migration acceptance by shadow database", () => {
  // Every rejection below only means something if the unchanged migrations
  // pass first: against a baseline that already fails, "rejects the broken
  // copy" would pass for any reason at all. The check runs once on the
  // committed migrations; every case starts by requiring that baseline.
  let baseline: { shadow: RunResult } | undefined;
  beforeAll(async () => {
    baseline = { shadow: await runShadow(migrationDir) };
  }, SHADOW_CASE_TIMEOUT_MS);

  function expectBaselinePasses(...checks: Array<"shadow">): void {
    for (const check of checks) {
      const result = baseline?.[check];
      expect(result?.ok, `baseline does not pass (${check} check on the committed migrations), so no rejection in this file is evidence:\n${result?.stderr ?? "not run"}`).toBe(true);
    }
  }

  it("accepts the committed migrations", () => {
    expectBaselinePasses("shadow");
    expect(baseline?.shadow.stdout).toContain("Prisma shadow migration check passed");
  });

  describe("rejects broken migrations", () => {
    it("a column missing from the initial migration", async () => {
      expectBaselinePasses("shadow");
      await withBrokenMigrations("20260525184500_init_task_store", (sql) => sql.replace('    "errorMessage" TEXT,\n', ""), async (migrations) => {
        const shadow = await runShadow(migrations);
        expect(shadow.ok).toBe(false);
        expect(shadow.stderr).toContain("schema drift between the migrations and schema.prisma");
        expect(shadow.stderr).toMatch(/not in the allow-list: ALTER TABLE "Task" ADD COLUMN "errorMessage"/);
      });
    }, SHADOW_CASE_TIMEOUT_MS);

    it("a renamed partial index", async () => {
      expectBaselinePasses("shadow");
      await withBrokenMigrations("20260910100000_credential_scope", (sql) => sql.replace(
        '"RunPreference_scopeKind_system_key" ON "RunPreference"("scopeKind")',
        '"RunPreference_scopeKind_renamed_key" ON "RunPreference"("scopeKind")',
      ), async (migrations) => {
        const shadow = await runShadow(migrations);
        expect(shadow.ok).toBe(false);
        expect(shadow.stderr).toContain("not in the allow-list: index::RunPreference_scopeKind_renamed_key");
        expect(shadow.stderr).toContain("listed but not created by the migrations: index::RunPreference_scopeKind_system_key");
      });
    }, SHADOW_CASE_TIMEOUT_MS);

    it("a weakened CHECK constraint", async () => {
      expectBaselinePasses("shadow");
      await withBrokenMigrations("20261005120000_task_control", (sql) => sql.replace(
        'CHECK ("revision" >= 0)',
        'CHECK ("revision" >= -1)',
      ), async (migrations) => {
        const shadow = await runShadow(migrations);
        expect(shadow.ok).toBe(false);
        expect(shadow.stderr).toContain("definition changed: check:TaskControl:TaskControl_revision_check");
      });
    }, SHADOW_CASE_TIMEOUT_MS);
  });

  describe("the shadow check alone", () => {
    it("rejects an index the schema does not declare", async () => {
      expectBaselinePasses("shadow");
      await withBrokenMigrations("20261120100000_project_task_groups", (sql) => `${sql}\nCREATE INDEX "Task_shadow_extra_idx" ON "Task"("trigger");\n`, async (migrations) => {
        const shadow = await runShadow(migrations);
        expect(shadow.ok).toBe(false);
        expect(shadow.stderr).toContain('not in the allow-list: DROP INDEX "Task_shadow_extra_idx";');
      });
    }, SHADOW_CASE_TIMEOUT_MS);

    // migrate diff never reports CHECK constraints or partial indexes; only
    // the catalog check against pinnedDefinitions can see a new one.
    it("rejects a CHECK constraint the allow-list does not pin", async () => {
      expectBaselinePasses("shadow");
      await withBrokenMigrations("20261120100000_project_task_groups", (sql) => `${sql}\nALTER TABLE "Task" ADD CONSTRAINT "Task_shadow_extra_check" CHECK ("projectId" > 0);\n`, async (migrations) => {
        const shadow = await runShadow(migrations);
        expect(shadow.ok).toBe(false);
        expect(shadow.stderr).toContain("not in the allow-list: check:Task:Task_shadow_extra_check");
      });
    }, SHADOW_CASE_TIMEOUT_MS);

    it("rejects a partial index the allow-list does not pin", async () => {
      expectBaselinePasses("shadow");
      await withBrokenMigrations("20261120100000_project_task_groups", (sql) => `${sql}\nCREATE UNIQUE INDEX "Task_shadow_extra_partial_key" ON "Task"("dedupeKey") WHERE "status" = 'PENDING';\n`, async (migrations) => {
        const shadow = await runShadow(migrations);
        expect(shadow.ok).toBe(false);
        expect(shadow.stderr).toContain("not in the allow-list: index::Task_shadow_extra_partial_key");
      });
    }, SHADOW_CASE_TIMEOUT_MS);

    it("rejects a migration PostgreSQL cannot execute", async () => {
      expectBaselinePasses("shadow");
      await withBrokenMigrations("20261120100000_project_task_groups", (sql) => `${sql}\nALTER TABLE "NoSuchTable" ADD COLUMN "x" TEXT;\n`, async (migrations) => {
        const shadow = await runShadow(migrations);
        expect(shadow.ok).toBe(false);
        expect(shadow.stderr).toContain("could not apply the migrations");
        expect(shadow.stderr).toContain("NoSuchTable");
      });
    }, SHADOW_CASE_TIMEOUT_MS);
  });

  describe("static checks carried over from the removed text check", () => {
    it("rejects a migration lock that is not for PostgreSQL", async () => {
      expectBaselinePasses("shadow");
      const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-shadow-migrations-"));
      try {
        const copy = path.join(tempDir, "migrations");
        await cp(migrationDir, copy, { recursive: true });
        const lock = path.join(copy, "migration_lock.toml");
        const original = await readFile(lock, "utf8");
        const rewritten = original.replace('provider = "postgresql"', 'provider = "mysql"');
        expect(rewritten).not.toBe(original);
        await writeFile(lock, rewritten, "utf8");
        const shadow = await runShadow(copy);
        expect(shadow.ok).toBe(false);
        expect(shadow.stderr).toContain('migration lock must declare provider = "postgresql"');
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe("the reset guard reads only the database name", () => {
    const refusal = 'must name a database containing "shadow" in its path';

    it("refuses a database name without \"shadow\"", async () => {
      const result = await run(shadowScript, migrationDir, { SHADOW_DATABASE_URL: requireSafeTestDatabaseUrl() });
      expect(result.ok).toBe(false);
      expect(result.stderr).toContain(refusal);
    });

    it("refuses when \"shadow\" appears only in the user, password, host or query", async () => {
      const url = new URL(requireSafeTestDatabaseUrl());
      url.username = "shadow_user";
      url.password = "shadow";
      url.searchParams.set("application_name", "shadow");
      url.searchParams.set("host", "shadow.invalid");
      const result = await run(shadowScript, migrationDir, { SHADOW_DATABASE_URL: url.toString() });
      expect(result.ok).toBe(false);
      expect(result.stderr).toContain(refusal);
      expect(result.stderr).toContain('database name: "ci_agent_test"');
    });

    it("refuses a URL it cannot parse even when it says \"shadow\"", async () => {
      const result = await run(shadowScript, migrationDir, { SHADOW_DATABASE_URL: "not a url shadow" });
      expect(result.ok).toBe(false);
      expect(result.stderr).toContain(refusal);
    });

    it("lets a database whose name contains \"shadow\" through", () => {
      // The baseline ran against shadowDatabaseUrl() and got past the guard.
      expect(new URL(shadowDatabaseUrl()).pathname).toContain("shadow");
      expect(baseline?.shadow.stderr ?? "").not.toContain(refusal);
      expectBaselinePasses("shadow");
    });
  });
});
