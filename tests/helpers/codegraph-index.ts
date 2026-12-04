import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/** The slice of `node:sqlite` the tests use (@types/node 20 does not declare the module). */
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown; all(): Array<Record<string, unknown>> };
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

/**
 * Loaded through `require`, not `import()`: Vite (vitest 2) does not list
 * `node:sqlite` among Node built-ins, strips the prefix and fails to resolve a
 * file named `sqlite`.
 */
async function sqlite(): Promise<SqliteModule> {
  return createRequire(import.meta.url)("node:sqlite") as SqliteModule;
}

/**
 * A minimal CodeGraph-shaped index at `<workspace>/.codegraph/codegraph.db`
 * (the `files` table the seed check reads), in WAL mode like the real one.
 */
export async function writeCodegraphIndex(workspace: string, files: string[]): Promise<string> {
  const { DatabaseSync } = await sqlite();
  mkdirSync(path.join(workspace, ".codegraph"), { recursive: true });
  const file = path.join(workspace, ".codegraph", "codegraph.db");
  const db = new DatabaseSync(file);
  db.exec("pragma journal_mode = wal");
  db.exec("create table if not exists files (path text primary key, content_hash text not null)");
  const insert = db.prepare("insert or replace into files (path, content_hash) values (?, ?)");
  for (const name of files) insert.run(name, `hash-${name}`);
  db.close();
  return file;
}

/** The `files.path` rows of an index, sorted. */
export async function readCodegraphFiles(file: string): Promise<string[]> {
  const { DatabaseSync } = await sqlite();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("select path from files order by path").all().map((row) => String(row.path));
  } finally {
    db.close();
  }
}
