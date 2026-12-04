import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Every caller here force-resets the database it is handed, so the guards must
 * live in one place: a second copy inevitably drifts and the weaker one wins
 * whenever it is the file that runs.
 */
export function requireSafeTestDatabaseUrl({
  databaseUrl = process.env.TEST_DATABASE_URL,
  allowReset = process.env.ALLOW_TEST_DATABASE_RESET === "1",
  allowRemoteReset = process.env.ALLOW_REMOTE_TEST_DATABASE_RESET === "1",
}: {
  databaseUrl?: string;
  allowReset?: boolean;
  allowRemoteReset?: boolean;
} = {}): string {
  if (!databaseUrl) {
    throw new Error("TEST_DATABASE_URL is required for Prisma store parity tests");
  }
  const url = new URL(databaseUrl);
  const databaseName = url.pathname.replace(/^\//, "");
  if (!/^ci_agent_test(?:$|_)/.test(databaseName)) {
    throw new Error("TEST_DATABASE_URL must point at a database named ci_agent_test or ci_agent_test_*");
  }
  if (!allowReset) {
    throw new Error("ALLOW_TEST_DATABASE_RESET=1 is required because Prisma parity tests force-reset the database");
  }
  const effectiveHostnames = url.searchParams.getAll("host");
  const hostnamesToCheck = effectiveHostnames.length > 0 ? effectiveHostnames : [url.hostname];
  if (!allowRemoteReset && hostnamesToCheck.some((hostname) => !isLocalDatabaseHost(hostname))) {
    throw new Error("ALLOW_REMOTE_TEST_DATABASE_RESET=1 is required to force-reset a non-local database host");
  }
  return databaseUrl;
}

export function isLocalDatabaseHost(hostname: string): boolean {
  const normalizedHostname = hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  return (
    normalizedHostname === "localhost" ||
    normalizedHostname === "127.0.0.1" ||
    normalizedHostname === "::1" ||
    normalizedHostname.startsWith("/")
  );
}

/**
 * Test files that force-reset run in parallel with each other, so each one has
 * to own its database rather than share TEST_DATABASE_URL: a reset in one file
 * otherwise drops the tables another file is mid-assertion on.
 */
export function deriveTestDatabaseUrl(databaseUrl: string, suffix: string): string {
  const url = new URL(databaseUrl);
  url.pathname = `${url.pathname.replace(/\/$/, "")}_${suffix}`;
  return url.toString();
}

/**
 * Rebuilds the database from the migrations, the way production gets its
 * schema (`prisma migrate deploy`), not from schema.prisma: partial unique
 * indexes and other SQL-only constraints exist only in the migrations, and a
 * `db push` database silently lacks them. `migrate reset --force` drops the
 * database, recreates it and applies every migration.
 */
export async function resetPrismaDatabase(databaseUrl: string): Promise<void> {
  await execFileAsync(
    "pnpm",
    [
      "--filter",
      "@ci-agent/server",
      "exec",
      "prisma",
      "migrate",
      "reset",
      "--force",
      "--skip-generate",
      "--skip-seed",
      "--schema",
      "prisma/schema.prisma",
    ],
    {
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
      },
    },
  );
}

interface RawSqlClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

/**
 * Empties every table of the current schema and restarts its sequences, so
 * a database migrated once per file starts each case as if freshly reset.
 * The table list comes from information_schema, never a hand-written list
 * that a new table would silently escape; only Prisma's own migration record
 * is kept (the migrations stay applied).
 */
export async function truncateAllTables(client: RawSqlClient): Promise<void> {
  const tables = await client.$queryRawUnsafe<{ table_name: string }[]>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations'`,
  );
  if (tables.length === 0) return;
  const names = tables.map(({ table_name }) => `"${table_name.replace(/"/g, '""')}"`).join(", ");
  await client.$executeRawUnsafe(`TRUNCATE TABLE ${names} RESTART IDENTITY CASCADE`);
}
