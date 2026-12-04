#!/bin/sh
# Migration acceptance by shadow database (consolidation plan 1.4, M1/M2).
#
# Applies every migration to a disposable PostgreSQL database and compares the
# result with schema.prisma. Run by tests/prisma-migration-shadow.integration.test.ts
# in test:integration. It replaced scripts/check-prisma-migration.sh (a text
# projection of the migrations, removed in M2 after an observation period in
# which both always agreed).
#
#   SHADOW_DATABASE_URL    required; a disposable database this script resets.
#                          Its database name (the URL path, not the user,
#                          host, password or query) must contain "shadow".
#   PRISMA_MIGRATIONS_DIR  optional; defaults to apps/server/prisma/migrations
#                          (tests point it at a broken copy).
#
# Three checks, each a failure on its own; checks 2 and 3 both run before the
# script exits, so one run reports every mismatch:
#   1. every migration applies cleanly (`prisma migrate reset`);
#   2. the objects schema.prisma cannot express (partial indexes, CHECK
#      constraints) match scripts/prisma-migration-shadow-allowlist.json
#      exactly, as PostgreSQL reports them;
#   3. `prisma migrate diff --from-migrations --to-schema-datamodel` prints
#      exactly the statements that allow-list expects, no more and no fewer.
#
# Key premise: `prisma migrate diff` says nothing at all about partial unique
# indexes and CHECK constraints that schema.prisma lacks (confirmed with Prisma
# 6.19 on CI). Check 2 is therefore their only guard: every such object the
# migrations create must be listed in pinnedDefinitions, and a new one must be
# added there in the same change, or check 2 rejects it as unlisted.
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
SERVER_DIR="$ROOT_DIR/apps/server"
SCHEMA_PATH="prisma/schema.prisma"
MIGRATIONS_DIR="${PRISMA_MIGRATIONS_DIR:-$SERVER_DIR/prisma/migrations}"
ALLOWLIST="$ROOT_DIR/scripts/prisma-migration-shadow-allowlist.json"

: "${SHADOW_DATABASE_URL:?SHADOW_DATABASE_URL must point at a disposable database}"
# Only the database name counts: "shadow" in the user, host, password or a
# query parameter must not let a database that is not disposable through.
SHADOW_DATABASE_NAME=$(node -e '
  try {
    const name = decodeURIComponent(new URL(process.argv[1]).pathname.replace(/^\//, ""));
    if (name && !name.includes("/")) process.stdout.write(name);
  } catch {}
' "$SHADOW_DATABASE_URL")
case "$SHADOW_DATABASE_NAME" in
  *shadow*) ;;
  *)
    echo "SHADOW_DATABASE_URL must name a database containing \"shadow\" in its path: this script resets it (database name: \"$SHADOW_DATABASE_NAME\")" >&2
    exit 1
    ;;
esac
if [ ! -f "$MIGRATIONS_DIR/migration_lock.toml" ]; then
  echo "Missing Prisma migration lock file: $MIGRATIONS_DIR/migration_lock.toml" >&2
  exit 1
fi
# Static checks carried over from the removed text check.
if ! grep -Fq 'provider = "postgresql"' "$MIGRATIONS_DIR/migration_lock.toml"; then
  echo "Prisma migration lock must declare provider = \"postgresql\"" >&2
  exit 1
fi
# The datasource must read DATABASE_URL: this script sets only that variable,
# and Prisma would not complain about any other unset one.
if ! grep -Fq 'env("DATABASE_URL")' "$SERVER_DIR/$SCHEMA_PATH"; then
  echo "Prisma datasource must read its url from env(\"DATABASE_URL\")" >&2
  exit 1
fi

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

# `migrate reset` reads migrations from the schema's directory, so a copy is
# applied through a temporary schema next to it.
APPLY_DIR="$TMP_DIR/prisma"
mkdir -p "$APPLY_DIR"
cp "$SERVER_DIR/$SCHEMA_PATH" "$APPLY_DIR/schema.prisma"
cp -R "$MIGRATIONS_DIR" "$APPLY_DIR/migrations"

# 1. Apply every migration.
if ! (cd "$SERVER_DIR" && DATABASE_URL="$SHADOW_DATABASE_URL" pnpm exec prisma migrate reset \
  --force --skip-generate --skip-seed --schema "$APPLY_DIR/schema.prisma") > "$TMP_DIR/apply.log" 2>&1; then
  echo "Prisma could not apply the migrations to the shadow database:" >&2
  cat "$TMP_DIR/apply.log" >&2
  exit 1
fi

FAILED=0

# 2. Objects schema.prisma cannot express, as PostgreSQL normalised them.
if ! (cd "$SERVER_DIR" && SHADOW_DATABASE_URL="$SHADOW_DATABASE_URL" node --input-type=module - "$ALLOWLIST") <<'NODE'
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(`${process.cwd()}/package.json`);
const { PrismaClient } = require("@prisma/client");
const allowlist = JSON.parse(readFileSync(process.argv[2], "utf8"));
const prisma = new PrismaClient({ datasources: { db: { url: process.env.SHADOW_DATABASE_URL } } });
try {
  const indexes = await prisma.$queryRawUnsafe(
    `SELECT indexname AS name, indexdef AS definition FROM pg_indexes
     WHERE schemaname = current_schema() AND indexdef LIKE '% WHERE %' ORDER BY indexname`,
  );
  const checks = await prisma.$queryRawUnsafe(
    `SELECT c.relname AS "table", con.conname AS name, pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid
     WHERE con.contype = 'c' AND con.connamespace = current_schema()::regnamespace
     ORDER BY c.relname, con.conname`,
  );
  const actual = [
    ...indexes.map((row) => ({ kind: "index", name: row.name, definition: row.definition })),
    ...checks.map((row) => ({ kind: "check", table: row.table, name: row.name, definition: row.definition })),
  ];
  const key = (entry) => `${entry.kind}:${entry.table ?? ""}:${entry.name}`;
  const expected = new Map(allowlist.pinnedDefinitions.map((entry) => [key(entry), entry]));
  const problems = [];
  for (const entry of actual) {
    const pinned = expected.get(key(entry));
    if (!pinned) problems.push(`not in the allow-list: ${key(entry)} ${entry.definition}`);
    else if (pinned.definition !== entry.definition) problems.push(`definition changed: ${key(entry)}\n  expected: ${pinned.definition}\n  actual:   ${entry.definition}`);
    expected.delete(key(entry));
  }
  for (const missing of expected.keys()) problems.push(`listed but not created by the migrations: ${missing}`);
  if (problems.length > 0) {
    console.error("Prisma shadow migration check: objects schema.prisma cannot express do not match the allow-list");
    for (const problem of problems) console.error(`- ${problem}`);
    console.error("Actual pinnedDefinitions:");
    console.error(JSON.stringify(actual, null, 2));
    process.exit(1);
  }
} finally {
  await prisma.$disconnect();
}
NODE
then
  FAILED=1
fi

# 3. Migrations versus schema.prisma.
if ! (cd "$SERVER_DIR" && DATABASE_URL="$SHADOW_DATABASE_URL" pnpm exec prisma migrate diff \
  --from-migrations "$APPLY_DIR/migrations" \
  --to-schema-datamodel "$SCHEMA_PATH" \
  --shadow-database-url "$SHADOW_DATABASE_URL" \
  --script) > "$TMP_DIR/diff.sql" 2> "$TMP_DIR/diff.log"; then
  echo "Prisma could not diff the migrations against schema.prisma:" >&2
  cat "$TMP_DIR/diff.log" >&2
  exit 1
fi

if ! node --input-type=module - "$TMP_DIR/diff.sql" "$ALLOWLIST" <<'NODE'
import { readFileSync } from "node:fs";

const normalise = (sql) => sql.replace(/\s+/g, " ").trim();
const statements = (sql) => sql
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n")
  .split(";")
  .map(normalise)
  .filter(Boolean)
  .map((statement) => `${statement};`);
const actual = statements(readFileSync(process.argv[2], "utf8"));
const allowlist = JSON.parse(readFileSync(process.argv[3], "utf8"));
const allowed = new Set(allowlist.allowedDiff.map((entry) => normalise(entry.sql)));
const unexpected = actual.filter((statement) => !allowed.has(statement));
const seen = new Set(actual);
const stale = [...allowed].filter((statement) => !seen.has(statement));
if (unexpected.length > 0 || stale.length > 0) {
  console.error("Prisma shadow migration check: schema drift between the migrations and schema.prisma");
  for (const statement of unexpected) console.error(`- not in the allow-list: ${statement}`);
  for (const statement of stale) console.error(`- in the allow-list but no longer printed by Prisma: ${statement}`);
  console.error("Full diff:");
  console.error(readFileSync(process.argv[2], "utf8"));
  process.exit(1);
}
NODE
then
  FAILED=1
fi

if [ "$FAILED" -ne 0 ]; then
  exit 1
fi
echo "Prisma shadow migration check passed"
