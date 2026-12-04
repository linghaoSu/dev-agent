import { describe, expect, it } from "vitest";

import {
  cosineSimilarity,
  InMemoryProfileEmbeddingStore,
  PgProfileEmbeddingStore,
  PROFILE_EMBEDDING_DDL,
  vectorLiteral,
  type ProfileEmbeddingSqlClient,
} from "../apps/server/src/store-profile-embeddings.ts";

/** project-profile-design §2.2.10: the pgvector readiness check and the vector store contract. */

interface Recorded {
  sql: string;
  values: unknown[];
}

/** A raw-SQL double: answers `pg_available_extensions` from `available`, records everything, throws on `failOn`. */
function sqlClient(options: { available: boolean; failOn?: RegExp }): ProfileEmbeddingSqlClient & { calls: Recorded[] } {
  const calls: Recorded[] = [];
  const run = async (query: unknown) => {
    const sql = (query as { sql?: string; strings?: string[] }).sql ?? String(query);
    const values = (query as { values?: unknown[] }).values ?? [];
    calls.push({ sql, values });
    if (options.failOn?.test(sql)) throw new Error("permission denied to create extension \"vector\"");
    if (sql.includes("pg_available_extensions")) return options.available ? [{ available: 1 }] : [];
    return [];
  };
  return {
    calls,
    $queryRaw: (async (query: unknown) => run(query)) as ProfileEmbeddingSqlClient["$queryRaw"],
    $executeRaw: (async (query: unknown) => {
      await run(query);
      return 0;
    }) as NonNullable<ProfileEmbeddingSqlClient["$executeRaw"]>,
  };
}

describe("PgProfileEmbeddingStore readiness check", () => {
  it("creates the extension, the table and the index when pgvector is available, and caches ready", async () => {
    const client = sqlClient({ available: true });
    const store = new PgProfileEmbeddingStore(client);

    const state = await store.ensureReady();

    expect(state.status).toBe("ready");
    expect(client.calls.map((call) => call.sql)).toEqual([
      PROFILE_EMBEDDING_DDL.extensionAvailable,
      PROFILE_EMBEDDING_DDL.createExtension,
      PROFILE_EMBEDDING_DDL.createTable,
      PROFILE_EMBEDDING_DDL.createIndex,
    ]);
    // Idempotent DDL, and a ready store is not re-checked unless forced.
    expect(PROFILE_EMBEDDING_DDL.createTable).toContain("CREATE TABLE IF NOT EXISTS \"ProfileEmbedding\"");
    expect(PROFILE_EMBEDDING_DDL.createTable).toContain("UNIQUE (\"sourceKind\", \"sourceId\", \"model\")");
    await store.ensureReady();
    expect(client.calls).toHaveLength(4);
    await store.ensureReady({ force: true });
    expect(client.calls).toHaveLength(8);
  });

  it("reports extension_missing without any DDL on a Postgres without pgvector", async () => {
    const client = sqlClient({ available: false });
    const state = await new PgProfileEmbeddingStore(client).ensureReady();
    expect(state).toMatchObject({ status: "extension_missing", detail: "数据库未安装 pgvector 扩展" });
    expect(client.calls).toHaveLength(1);
  });

  it("reports error (and never throws) when the check itself fails", async () => {
    const store = new PgProfileEmbeddingStore(sqlClient({ available: true, failOn: /CREATE EXTENSION/ }));
    const state = await store.ensureReady();
    expect(state.status).toBe("error");
    expect(state.detail).toContain("permission denied");
    await expect(store.search(7, "m", [1, 0])).rejects.toThrow("未就绪");
  });

  it("binds the vector as a parameter cast to ::vector, never spliced into the SQL", async () => {
    const client = sqlClient({ available: true });
    const store = new PgProfileEmbeddingStore(client);
    await store.ensureReady();
    await store.search(7, "text-embedding-3-small", [0.5, -0.25]).catch(() => undefined);
    const search = client.calls.at(-1)!;
    expect(search.sql).toContain("1 - (\"embedding\" <=> ");
    expect(search.sql).toContain("::vector");
    expect(search.sql).not.toContain("0.5,-0.25");
    expect(search.values).toContain("[0.5,-0.25]");
    expect(search.values).toEqual(expect.arrayContaining([7, "text-embedding-3-small", 0.25, 2]));
  });
});

describe("InMemoryProfileEmbeddingStore", () => {
  it("reports unavailable for the in-memory task store and refuses reads and writes", async () => {
    const store = new InMemoryProfileEmbeddingStore("unavailable");
    expect((await store.ensureReady()).status).toBe("unavailable");
    await expect(store.list(1)).rejects.toThrow("未就绪");
  });

  it("returns the nearest samples of the same project, model and dimension with weight ≥ 0.25", async () => {
    const store = new InMemoryProfileEmbeddingStore();
    const put = (sourceId: string, embedding: number[], extra: { projectId?: number; model?: string } = {}) =>
      store.upsert({ projectId: extra.projectId ?? 7, sourceKind: "rejected_finding", sourceId, text: sourceId, pathScope: ["src/a.ts"], model: extra.model ?? "m", embedding });
    await put("near", [1, 0.1]);
    await put("far", [0, 1]);
    await put("other-project", [1, 0.1], { projectId: 8 });
    await put("other-model", [1, 0.1], { model: "n" });
    await put("other-dims", [1, 0.1, 0]);
    await put("weak", [1, 0.05]);
    await store.halveWeight(7, "rejected_finding", "weak");
    expect(await store.halveWeight(7, "rejected_finding", "weak")).toBe(0.25);
    await store.halveWeight(7, "rejected_finding", "weak");

    const matches = await store.search(7, "m", [1, 0]);

    expect(matches.map((match) => match.sample.sourceId)).toEqual(["near", "far"]);
    expect(matches[0]!.similarity).toBeCloseTo(cosineSimilarity([1, 0.1], [1, 0]), 6);
  });

  it("keeps a sample's weight when its vector is recomputed, and deletes by source or model", async () => {
    const store = new InMemoryProfileEmbeddingStore();
    const input = { projectId: 7, sourceKind: "avoid_rule" as const, sourceId: "rule-1", text: "不要提格式", pathScope: [], model: "m", embedding: [1, 0] };
    await store.upsert(input);
    await store.halveWeight(7, "avoid_rule", "rule-1");
    await store.upsert({ ...input, text: "不要提格式意见", embedding: [0.9, 0.1] });
    expect(await store.list(7)).toEqual([expect.objectContaining({ text: "不要提格式意见", weight: 0.5 })]);
    await store.upsert({ ...input, model: "n" });
    expect(await store.models(7)).toEqual([{ model: "m", count: 1 }, { model: "n", count: 1 }]);
    expect(await store.deleteModel(7, "m")).toBe(1);
    expect(await store.deleteSources(7, "avoid_rule", ["rule-1"])).toBe(1);
    expect(await store.list(7)).toEqual([]);
  });
});

describe("vector helpers", () => {
  it("writes pgvector's text form and rejects empty or non-finite vectors", () => {
    expect(vectorLiteral([0.1, -2, 3])).toBe("[0.1,-2,3]");
    expect(() => vectorLiteral([])).toThrow();
    expect(() => vectorLiteral([1, Number.NaN])).toThrow();
  });

  it("computes cosine similarity, 0 for mismatched or zero vectors", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
  });
});
