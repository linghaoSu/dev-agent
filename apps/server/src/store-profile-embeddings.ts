/**
 * The output filter's sample vectors (docs/design/project-profile-design.md
 * §2.2.10, §3.2 `ProfileEmbedding`).
 *
 * The table is NOT in `schema.prisma` and has no Prisma migration: a
 * deployment whose Postgres has no pgvector must still start, and switching
 * to an image with pgvector must not need any migration replayed. The server
 * runs an idempotent readiness check instead — at startup and whenever a
 * Maintainer turns the filter on:
 *
 *   1. `pg_available_extensions` lists `vector`? otherwise `extension_missing`;
 *   2. `CREATE EXTENSION IF NOT EXISTS vector`;
 *   3. `CREATE TABLE IF NOT EXISTS "ProfileEmbedding" (…)` and its index.
 *
 * Every read and write is `$queryRaw` / `$executeRaw` with bound parameters;
 * a vector travels as its text literal (`'[0.1,0.2]'::vector`), never spliced
 * into the SQL. The vector column has no fixed dimension (decision 3A): rows
 * carry `model` and `dims`, a search is an exact cosine scan of one project's
 * rows of one model, and there is no ANN index.
 *
 * `InMemoryProfileEmbeddingStore` implements the same contract in plain JS
 * (cosine in a loop) for tests; the in-memory task store hands out one that
 * reports `unavailable`, so the filter cannot be turned on without Postgres.
 */
import { randomUUID } from "node:crypto";

import { Prisma } from "@prisma/client";
import {
  PROFILE_EMBEDDING_MIN_WEIGHT,
  type ProfileEmbeddingReadiness,
  type ProfileEmbeddingSourceKind,
} from "@ci-agent/shared";

/** Longest text kept with a sample (§3.2: ≤ 1 000 chars). */
export const PROFILE_EMBEDDING_TEXT_LIMIT = 1000;
/** Neighbours a search returns (§2.2.10: top 3). */
export const PROFILE_EMBEDDING_KNN = 3;

export interface ProfileEmbeddingSample {
  id: string;
  projectId: number;
  sourceKind: ProfileEmbeddingSourceKind;
  sourceId: string;
  text: string;
  /** Paths (a rejected finding's file) or globs (an avoid rule's); empty = the whole project. */
  pathScope: string[];
  model: string;
  dims: number;
  weight: number;
  createdAt: string;
}

export interface ProfileEmbeddingInput {
  projectId: number;
  sourceKind: ProfileEmbeddingSourceKind;
  sourceId: string;
  text: string;
  pathScope: readonly string[];
  model: string;
  embedding: readonly number[];
}

export interface ProfileEmbeddingMatch {
  sample: ProfileEmbeddingSample;
  /** Cosine similarity, 1 = same direction. */
  similarity: number;
}

export interface ProfileEmbeddingReadinessState {
  status: ProfileEmbeddingReadiness;
  detail?: string;
  checkedAt?: string;
}

export interface ProfileEmbeddingStore {
  /** The cached readiness; `ensureReady` refreshes it. */
  readiness(): ProfileEmbeddingReadinessState;
  /** Runs the check unless it is already `ready` (or `force`); never throws. */
  ensureReady(options?: { force?: boolean }): Promise<ProfileEmbeddingReadinessState>;
  /** Inserts or replaces the vector of (sourceKind, sourceId, model). The weight of an existing row is kept. */
  upsert(input: ProfileEmbeddingInput): Promise<void>;
  /** Every sample of a project, newest first; `model` narrows to one model. Vectors are not read. */
  list(projectId: number, options?: { model?: string }): Promise<ProfileEmbeddingSample[]>;
  /** Models with at least one sample in the project, with their row counts. */
  models(projectId: number): Promise<Array<{ model: string; count: number }>>;
  /** The `limit` nearest samples of weight ≥ 0.25, same project / model / dimension. */
  search(projectId: number, model: string, embedding: readonly number[], limit?: number): Promise<ProfileEmbeddingMatch[]>;
  /** Deletes the rows of these sources (every model). Returns rows deleted. */
  deleteSources(projectId: number, sourceKind: ProfileEmbeddingSourceKind, sourceIds: readonly string[]): Promise<number>;
  /** Deletes a project's rows of one model (an old model once the new one caught up). */
  deleteModel(projectId: number, model: string): Promise<number>;
  /** Halves the weight of one sample (every model's row of that source). Returns the new weight, if any row. */
  halveWeight(projectId: number, sourceKind: ProfileEmbeddingSourceKind, sourceId: string): Promise<number | undefined>;
}

/** `[0.1,0.2]`: pgvector's text form; non-finite values would make the cast fail, so they are rejected first. */
export function vectorLiteral(embedding: readonly number[]): string {
  if (embedding.length === 0) throw new Error("embedding is empty");
  for (const value of embedding) {
    if (!Number.isFinite(value)) throw new Error("embedding has a non-finite value");
  }
  return `[${embedding.join(",")}]`;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index]! * b[index]!;
    normA += a[index]! * a[index]!;
    normB += b[index]! * b[index]!;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function clipEmbeddingText(text: string): string {
  const chars = [...text.trim()];
  return chars.length > PROFILE_EMBEDDING_TEXT_LIMIT ? `${chars.slice(0, PROFILE_EMBEDDING_TEXT_LIMIT - 1).join("")}…` : chars.join("");
}

// ---------------------------------------------------------------------------
// pgvector
// ---------------------------------------------------------------------------

/** The two raw entry points of a Prisma client; `$executeRaw` is optional on test doubles of the task store's client. */
export interface ProfileEmbeddingSqlClient {
  $queryRaw<T = unknown>(query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]): Promise<T>;
  $executeRaw?(query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]): Promise<number>;
}

/** The statements of the readiness check, exported so a test can assert their exact shape. */
export const PROFILE_EMBEDDING_DDL = {
  extensionAvailable: `SELECT 1 AS "available" FROM pg_available_extensions WHERE name = 'vector'`,
  createExtension: `CREATE EXTENSION IF NOT EXISTS vector`,
  createTable: `CREATE TABLE IF NOT EXISTS "ProfileEmbedding" (
  "id" TEXT PRIMARY KEY,
  "projectId" INTEGER NOT NULL,
  "sourceKind" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "pathScope" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "model" TEXT NOT NULL,
  "dims" INTEGER NOT NULL,
  "embedding" vector NOT NULL,
  "weight" DOUBLE PRECISION NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE ("sourceKind", "sourceId", "model")
)`,
  createIndex: `CREATE INDEX IF NOT EXISTS "ProfileEmbedding_projectId_model_idx" ON "ProfileEmbedding" ("projectId", "model")`,
} as const;

interface SampleRow {
  id: string;
  projectId: number;
  sourceKind: string;
  sourceId: string;
  text: string;
  pathScope: unknown;
  model: string;
  dims: number;
  weight: number;
  createdAt: Date | string;
}

export class PgProfileEmbeddingStore implements ProfileEmbeddingStore {
  private state: ProfileEmbeddingReadinessState = { status: "error", detail: "就绪检查尚未运行" };
  private checking?: Promise<ProfileEmbeddingReadinessState>;

  constructor(private readonly client: ProfileEmbeddingSqlClient) {}

  readiness(): ProfileEmbeddingReadinessState {
    return { ...this.state };
  }

  async ensureReady(options: { force?: boolean } = {}): Promise<ProfileEmbeddingReadinessState> {
    if (this.state.status === "ready" && !options.force) return this.readiness();
    // One check at a time: a startup check and a Maintainer's toggle must not race their DDL.
    this.checking ??= this.check().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  private async check(): Promise<ProfileEmbeddingReadinessState> {
    const checkedAt = new Date().toISOString();
    try {
      const available = await this.client.$queryRaw<Array<{ available: number }>>(Prisma.raw(PROFILE_EMBEDDING_DDL.extensionAvailable));
      if (available.length === 0) {
        this.state = { status: "extension_missing", detail: "数据库未安装 pgvector 扩展", checkedAt };
        return this.readiness();
      }
      await this.execute(Prisma.raw(PROFILE_EMBEDDING_DDL.createExtension));
      await this.execute(Prisma.raw(PROFILE_EMBEDDING_DDL.createTable));
      await this.execute(Prisma.raw(PROFILE_EMBEDDING_DDL.createIndex));
      this.state = { status: "ready", checkedAt };
    } catch (error) {
      this.state = { status: "error", detail: messageOf(error).slice(0, 300), checkedAt };
    }
    return this.readiness();
  }

  private async execute(query: Prisma.Sql): Promise<number> {
    if (this.client.$executeRaw) return this.client.$executeRaw(query);
    await this.client.$queryRaw(query);
    return 0;
  }

  private assertReady(): void {
    if (this.state.status !== "ready") throw new Error(`ProfileEmbedding 未就绪：${this.state.detail ?? this.state.status}`);
  }

  async upsert(input: ProfileEmbeddingInput): Promise<void> {
    this.assertReady();
    const literal = vectorLiteral(input.embedding);
    await this.execute(Prisma.sql`
      INSERT INTO "ProfileEmbedding" ("id", "projectId", "sourceKind", "sourceId", "text", "pathScope", "model", "dims", "embedding")
      VALUES (${randomUUID()}, ${input.projectId}, ${input.sourceKind}, ${input.sourceId}, ${clipEmbeddingText(input.text)},
        ${JSON.stringify([...input.pathScope])}::jsonb, ${input.model}, ${input.embedding.length}, ${literal}::vector)
      ON CONFLICT ("sourceKind", "sourceId", "model") DO UPDATE SET
        "projectId" = EXCLUDED."projectId",
        "text" = EXCLUDED."text",
        "pathScope" = EXCLUDED."pathScope",
        "dims" = EXCLUDED."dims",
        "embedding" = EXCLUDED."embedding"
    `);
  }

  async list(projectId: number, options: { model?: string } = {}): Promise<ProfileEmbeddingSample[]> {
    this.assertReady();
    const rows = options.model
      ? await this.client.$queryRaw<SampleRow[]>(Prisma.sql`
        SELECT "id", "projectId", "sourceKind", "sourceId", "text", "pathScope", "model", "dims", "weight", "createdAt"
        FROM "ProfileEmbedding" WHERE "projectId" = ${projectId} AND "model" = ${options.model}
        ORDER BY "createdAt" DESC, "id" ASC`)
      : await this.client.$queryRaw<SampleRow[]>(Prisma.sql`
        SELECT "id", "projectId", "sourceKind", "sourceId", "text", "pathScope", "model", "dims", "weight", "createdAt"
        FROM "ProfileEmbedding" WHERE "projectId" = ${projectId}
        ORDER BY "createdAt" DESC, "id" ASC`);
    return rows.map(sampleFromRow);
  }

  async models(projectId: number): Promise<Array<{ model: string; count: number }>> {
    this.assertReady();
    const rows = await this.client.$queryRaw<Array<{ model: string; count: bigint | number }>>(Prisma.sql`
      SELECT "model", COUNT(*) AS "count" FROM "ProfileEmbedding" WHERE "projectId" = ${projectId} GROUP BY "model" ORDER BY "model"`);
    return rows.map((row) => ({ model: row.model, count: Number(row.count) }));
  }

  async search(projectId: number, model: string, embedding: readonly number[], limit = PROFILE_EMBEDDING_KNN): Promise<ProfileEmbeddingMatch[]> {
    this.assertReady();
    const literal = vectorLiteral(embedding);
    const rows = await this.client.$queryRaw<Array<SampleRow & { similarity: number }>>(Prisma.sql`
      SELECT "id", "projectId", "sourceKind", "sourceId", "text", "pathScope", "model", "dims", "weight", "createdAt",
        1 - ("embedding" <=> ${literal}::vector) AS "similarity"
      FROM "ProfileEmbedding"
      WHERE "projectId" = ${projectId} AND "model" = ${model} AND "weight" >= ${PROFILE_EMBEDDING_MIN_WEIGHT} AND "dims" = ${embedding.length}
      ORDER BY "embedding" <=> ${literal}::vector ASC
      LIMIT ${Math.max(1, Math.min(limit, 20))}`);
    return rows.map((row) => ({ sample: sampleFromRow(row), similarity: Number(row.similarity) }));
  }

  async deleteSources(projectId: number, sourceKind: ProfileEmbeddingSourceKind, sourceIds: readonly string[]): Promise<number> {
    this.assertReady();
    if (sourceIds.length === 0) return 0;
    return this.execute(Prisma.sql`
      DELETE FROM "ProfileEmbedding" WHERE "projectId" = ${projectId} AND "sourceKind" = ${sourceKind} AND "sourceId" IN (${Prisma.join([...sourceIds])})`);
  }

  async deleteModel(projectId: number, model: string): Promise<number> {
    this.assertReady();
    return this.execute(Prisma.sql`DELETE FROM "ProfileEmbedding" WHERE "projectId" = ${projectId} AND "model" = ${model}`);
  }

  async halveWeight(projectId: number, sourceKind: ProfileEmbeddingSourceKind, sourceId: string): Promise<number | undefined> {
    this.assertReady();
    const rows = await this.client.$queryRaw<Array<{ weight: number }>>(Prisma.sql`
      UPDATE "ProfileEmbedding" SET "weight" = "weight" / 2
      WHERE "projectId" = ${projectId} AND "sourceKind" = ${sourceKind} AND "sourceId" = ${sourceId}
      RETURNING "weight"`);
    return rows.length > 0 ? Math.min(...rows.map((row) => Number(row.weight))) : undefined;
  }
}

function sampleFromRow(row: SampleRow): ProfileEmbeddingSample {
  const scope = typeof row.pathScope === "string" ? safeJson(row.pathScope) : row.pathScope;
  return {
    id: row.id,
    projectId: Number(row.projectId),
    sourceKind: row.sourceKind === "avoid_rule" ? "avoid_rule" : "rejected_finding",
    sourceId: row.sourceId,
    text: row.text,
    pathScope: Array.isArray(scope) ? scope.filter((item): item is string => typeof item === "string") : [],
    model: row.model,
    dims: Number(row.dims),
    weight: Number(row.weight),
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// In memory
// ---------------------------------------------------------------------------

interface MemoryRow extends ProfileEmbeddingSample {
  embedding: number[];
}

export class InMemoryProfileEmbeddingStore implements ProfileEmbeddingStore {
  private readonly rows = new Map<string, MemoryRow>();
  private state: ProfileEmbeddingReadinessState;

  /** `status`: what the readiness check reports; the in-memory task store passes `unavailable`. */
  constructor(status: ProfileEmbeddingReadiness = "ready", private readonly now: () => Date = () => new Date()) {
    this.state = status === "ready" ? { status } : { status, detail: status === "unavailable" ? "内存存储模式不支持输出侧过滤" : undefined };
  }

  readiness(): ProfileEmbeddingReadinessState {
    return { ...this.state };
  }

  async ensureReady(): Promise<ProfileEmbeddingReadinessState> {
    return this.readiness();
  }

  /** Test seam: what a later readiness check would find. */
  setReadiness(state: ProfileEmbeddingReadinessState): void {
    this.state = { ...state };
  }

  private assertReady(): void {
    if (this.state.status !== "ready") throw new Error(`ProfileEmbedding 未就绪：${this.state.detail ?? this.state.status}`);
  }

  private key(sourceKind: string, sourceId: string, model: string): string {
    return `${sourceKind}\0${sourceId}\0${model}`;
  }

  async upsert(input: ProfileEmbeddingInput): Promise<void> {
    this.assertReady();
    vectorLiteral(input.embedding);
    const key = this.key(input.sourceKind, input.sourceId, input.model);
    const existing = this.rows.get(key);
    this.rows.set(key, {
      id: existing?.id ?? randomUUID(),
      projectId: input.projectId,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      text: clipEmbeddingText(input.text),
      pathScope: [...input.pathScope],
      model: input.model,
      dims: input.embedding.length,
      weight: existing?.weight ?? 1,
      createdAt: existing?.createdAt ?? this.now().toISOString(),
      embedding: [...input.embedding],
    });
  }

  async list(projectId: number, options: { model?: string } = {}): Promise<ProfileEmbeddingSample[]> {
    this.assertReady();
    return [...this.rows.values()]
      .filter((row) => row.projectId === projectId && (!options.model || row.model === options.model))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      .map(({ embedding: _embedding, ...sample }) => ({ ...sample, pathScope: [...sample.pathScope] }));
  }

  async models(projectId: number): Promise<Array<{ model: string; count: number }>> {
    this.assertReady();
    const counts = new Map<string, number>();
    for (const row of this.rows.values()) {
      if (row.projectId === projectId) counts.set(row.model, (counts.get(row.model) ?? 0) + 1);
    }
    return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([model, count]) => ({ model, count }));
  }

  async search(projectId: number, model: string, embedding: readonly number[], limit = PROFILE_EMBEDDING_KNN): Promise<ProfileEmbeddingMatch[]> {
    this.assertReady();
    vectorLiteral(embedding);
    return [...this.rows.values()]
      .filter((row) => row.projectId === projectId && row.model === model && row.weight >= PROFILE_EMBEDDING_MIN_WEIGHT && row.dims === embedding.length)
      .map((row) => ({ row, similarity: cosineSimilarity(row.embedding, embedding) }))
      .sort((a, b) => b.similarity - a.similarity || a.row.id.localeCompare(b.row.id))
      .slice(0, Math.max(1, Math.min(limit, 20)))
      .map(({ row: { embedding: _embedding, ...sample }, similarity }) => ({ sample: { ...sample, pathScope: [...sample.pathScope] }, similarity }));
  }

  async deleteSources(projectId: number, sourceKind: ProfileEmbeddingSourceKind, sourceIds: readonly string[]): Promise<number> {
    this.assertReady();
    const ids = new Set(sourceIds);
    let deleted = 0;
    for (const [key, row] of this.rows) {
      if (row.projectId === projectId && row.sourceKind === sourceKind && ids.has(row.sourceId)) {
        this.rows.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  async deleteModel(projectId: number, model: string): Promise<number> {
    this.assertReady();
    let deleted = 0;
    for (const [key, row] of this.rows) {
      if (row.projectId === projectId && row.model === model) {
        this.rows.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  async halveWeight(projectId: number, sourceKind: ProfileEmbeddingSourceKind, sourceId: string): Promise<number | undefined> {
    this.assertReady();
    let weight: number | undefined;
    for (const row of this.rows.values()) {
      if (row.projectId === projectId && row.sourceKind === sourceKind && row.sourceId === sourceId) {
        row.weight /= 2;
        weight = weight === undefined ? row.weight : Math.min(weight, row.weight);
      }
    }
    return weight;
  }
}
