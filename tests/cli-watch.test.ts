import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { codexUsageBaselineLog, createSecretRedactor, type AgentName } from "../packages/shared/src/index.ts";
import { InMemoryStore, type TaskStore } from "../apps/server/src/store.ts";
import { CLI_WATCH_MAX_BYTES, CLI_WATCH_MAX_SCAN_ROWS, parseCliWatchQuery, readCliWatchPage, registerCliWatchRoutes } from "../apps/server/src/http/cli-watch.ts";

async function seedTask(store: InMemoryStore, agent: AgentName = "codex") {
  const task = await store.createTask({
    trigger: "MR_ASSIGNED_REVIEW", project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
    agent, payload: { object_kind: "merge_request" },
  });
  return store.updateTask(task.id, { status: "RUNNING", runOwner: "original-worker" });
}

describe("read-only CLI task watch", () => {
  it("consumes private usage markers without disclosing the inherited counters or shifting public sequences", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "system", codexUsageBaselineLog("old-thread",
      { inputTokens: 10, outputTokens: 2, cachedInputTokens: 1, totalTokens: 12 }));
    await store.addLog(task.id, "system", "started");
    const page = await readCliWatchPage(store, task, {});
    expect(page).toMatchObject({ cursor: "2", logs: [{ sequence: "2", message: "started" }] });
    expect(JSON.stringify(page)).not.toContain("old-thread");
  });

  it("looks ahead over a page boundary to redact a whole split JSON frame", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    const secret = "glpat-private-watch-secret-123456789";
    const frame = JSON.stringify({ type: "item.completed", item: { type: "command_execution", aggregated_output: `output ${secret}`, exit_code: 0 } });
    const cut = frame.indexOf(secret) + 14;
    const start = await store.addLog(task.id, "stdout", frame.slice(0, cut));
    await store.addLog(task.id, "stdout", frame.slice(cut) + "\n");
    const page = await readCliWatchPage(store, task, { limit: 1 }, createSecretRedactor([secret]));
    expect(page.cursor).toBe("2");
    expect(page.logs[0]).toMatchObject({ id: start.id, sequence: "1" });
    expect(JSON.parse(page.logs[0]!.message).item.aggregated_output).toBe("output [REDACTED]");
    expect(JSON.stringify(page)).not.toContain(secret.slice(0, 14));
    expect((await readCliWatchPage(store, task, { after: page.cursor })).logs).toEqual([]);
  });

  it("defers unfinished stdout and interleaved stderr until the same raw rows can be consumed together", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "stdout", '{"message":"unfinished');
    await store.addLog(task.id, "stderr", "normal stderr\n");
    const pending = await readCliWatchPage(store, task, { limit: 1 });
    expect(pending).toMatchObject({ logs: [], cursor: "0", hasMore: false });
    await store.addLog(task.id, "stdout", ' complete"}\n');
    const complete = await readCliWatchPage(store, task, { after: pending.cursor, limit: 1 });
    expect(complete.cursor).toBe("3");
    expect(complete.logs.map((row) => row.message.trim())).toEqual(['{"message":"unfinished complete"}', "normal stderr", ""]);
  });

  it("consumes the complete prefix but leaves the unfinished frame's row before the cursor", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "system", "preparation finished");
    await store.addLog(task.id, "stdout", '{"message":"later');
    const page = await readCliWatchPage(store, task, { limit: 2 });
    expect(page).toMatchObject({ cursor: "1", hasMore: true });
    expect(page.logs.map((row) => row.message)).toEqual(["preparation finished"]);
    expect(await readCliWatchPage(store, task, { after: page.cursor, limit: 2 })).toMatchObject({ cursor: "1", logs: [], hasMore: false });
  });

  it("preserves complete generic exec lines and the shared parser's plain progress rule", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "stdout", "build started\n");
    await store.addLog(task.id, "stdout", "[INFO] waiting for test");
    const page = await readCliWatchPage(store, task);
    expect(page.logs.map((row) => row.message.trim())).toEqual(["build started", "[INFO] waiting for test"]);
    expect(page.cursor).toBe("2");
  });

  it("omits an unterminated terminal JSON frame instead of exposing a raw fragment", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "stdout", '{"message":"private-part');
    await store.addLog(task.id, "stderr", "process ended");
    const completed = await store.updateTask(task.id, { status: "COMPLETED" });
    const page = await readCliWatchPage(store, completed);
    expect(page.cursor).toBe("2");
    expect(page.logs[0]!.message).toContain("Incomplete stdout frame omitted");
    expect(JSON.stringify(page)).not.toContain("private-part");
    expect(page.logs[1]!.message).toBe("process ended");
  });

  it.each([
    ["one row", ['{"type":"done","text":"final answer"}\n{"message":"private-part']],
    ["across rows", ['{"type":"done","text":"final', ' answer"}\n{"message":"private-part']],
  ])("keeps complete frames that share rows with an unterminated final frame (%s)", async (_name, chunks) => {
    const store = new InMemoryStore(), task = await seedTask(store);
    for (const chunk of chunks) await store.addLog(task.id, "stdout", chunk);
    const completed = await store.updateTask(task.id, { status: "COMPLETED" });
    const page = await readCliWatchPage(store, completed);
    const text = JSON.stringify(page);
    expect(text).toContain("final answer");
    expect(text).toContain("Incomplete stdout frame omitted");
    expect(text).not.toContain("private-part");
  });

  it.each(["codex", "claude", "opencode"] as const)("only watches %s and retains the original worker and task state", async (agent) => {
    const store = new InMemoryStore(), task = await seedTask(store, agent);
    await store.addLog(task.id, "system", "still executing");
    const before = await store.getTask(task.id);
    const page = await readCliWatchPage(store, task);
    expect(page.control).toEqual({ mode: "AUTO", capabilities: { watch: true, takeover: false } });
    expect(await store.getTask(task.id)).toEqual(before);
    expect(await store.getSession(task.id)).toBeUndefined();
  });

  it("requires fresh injected authorization on every HTTP poll and never reads logs on denial", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "system", "authorized content");
    const getLogPage = vi.spyOn(store, "getLogPage");
    let allowed = true;
    const authorizeWatch = vi.fn(async (_request, reply, id: string) => {
      if (!allowed) { reply.code(404).send({ error: "Task not found" }); return undefined; }
      return store.getTask(id);
    });
    const app = Fastify();
    registerCliWatchRoutes(app, { store, authorizeWatch });
    try {
      expect((await app.inject(`/api/tasks/${task.id}/watch?limit=1`)).statusCode).toBe(200);
      allowed = false; getLogPage.mockClear();
      expect((await app.inject(`/api/tasks/${task.id}/watch?after=1`)).statusCode).toBe(404);
      expect(authorizeWatch).toHaveBeenCalledTimes(2);
      expect(getLogPage).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("waits on an unfinished oversized frame, then omits it and moves past it once it ends", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "stdout", `{"message":"${"x".repeat(CLI_WATCH_MAX_BYTES)}`);
    const app = Fastify();
    registerCliWatchRoutes(app, { store, authorizeWatch: async () => store.getTask(task.id) });
    try {
      const waiting = await app.inject(`/api/tasks/${task.id}/watch`);
      expect(waiting.statusCode).toBe(200);
      expect(waiting.json()).toMatchObject({ logs: [], cursor: "0", hasMore: false });
      await store.addLog(task.id, "stdout", '"}\n');
      await store.addLog(task.id, "stdout", '{"type":"done","text":"after the big frame"}\n');
      const skipped = await app.inject(`/api/tasks/${task.id}/watch`);
      expect(skipped.statusCode).toBe(200);
      const page = skipped.json() as { logs: Array<{ message: string }>; cursor: string; hasMore: boolean };
      expect(page).toMatchObject({ cursor: "3", hasMore: false });
      expect(page.logs[0]!.message).toContain("Oversized stdout frame omitted");
      expect(page.logs[2]!.message).toContain("after the big frame");
      expect(skipped.body).not.toContain("xxxxxxxx");
    } finally { await app.close(); }
  });

  it("returns complete rows before an oversized frame, then skips the frame on the next read", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "system", "before");
    const half = "y".repeat(CLI_WATCH_MAX_BYTES / 2);
    await store.addLog(task.id, "stdout", '{"type":"done","text":"kept"}\n{"message":"' + half);
    await store.addLog(task.id, "stderr", "interleaved stderr");
    await store.addLog(task.id, "stdout", half);
    await store.addLog(task.id, "stdout", '"}\n');
    await store.addLog(task.id, "system", "final conclusion");
    const completed = await store.updateTask(task.id, { status: "COMPLETED" });
    const first = await readCliWatchPage(store, completed);
    expect(first).toMatchObject({ cursor: "1", hasMore: true });
    expect(first.logs.map((row) => row.message)).toEqual(["before"]);
    const second = await readCliWatchPage(store, completed, { after: first.cursor });
    expect(second).toMatchObject({ cursor: "6", hasMore: false });
    const text = JSON.stringify(second);
    expect(text).toContain("kept");
    expect(text).toContain("Oversized stdout frame omitted");
    expect(text).toContain("interleaved stderr");
    expect(text).toContain("final conclusion");
    expect(text).not.toContain("yyyyyyyy");
  });

  it("skips a frame split over more than the 1024-row lookahead once it is terminated", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "stdout", '{"message":"');
    for (let i = 0; i < 1100; i++) await store.addLog(task.id, "stdout", "z");
    await store.addLog(task.id, "stdout", '"}\n');
    await store.addLog(task.id, "stderr", "still readable");
    const page = await readCliWatchPage(store, task);
    expect(page.cursor).toBe("1102");
    expect(page.logs[0]!.message).toContain("Oversized stdout frame omitted");
    expect(JSON.stringify(page)).not.toContain("zz");
    expect((await readCliWatchPage(store, task, { after: page.cursor })).logs.map((row) => row.message)).toEqual(["still readable"]);
  });

  it("keeps complete frames that follow the oversized frame inside the row that ends it", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "stdout", `{"message":"${"q".repeat(CLI_WATCH_MAX_BYTES)}`);
    await store.addLog(task.id, "stdout", 'q"}\n{"type":"item.started","id":"next"}\n{"type":"agent_message","text":"conclusion');
    await store.addLog(task.id, "stdout", ' part two"}\n');
    await store.addLog(task.id, "stderr", "after");
    const page = await readCliWatchPage(store, task);
    expect(page).toMatchObject({ cursor: "4", hasMore: false });
    const text = JSON.stringify(page);
    expect(text).toContain("Oversized stdout frame omitted");
    expect(text).toContain("item.started");
    expect(text).toContain("conclusion part two");
    expect(text).toContain("after");
    expect(text).not.toContain("qqqqqqqq");
  });

  it("skips a split oversized frame whose last chunk both completes it and crosses the byte limit", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    const half = "v".repeat(5 * 1024 * 1024);
    await store.addLog(task.id, "system", "before");
    await store.addLog(task.id, "stdout", `{"message":"${half}`);
    await store.addLog(task.id, "stdout", `${half}"}\n{"type":"done","text":"tail frame"}\n`);
    await store.addLog(task.id, "stderr", "after");
    const app = Fastify();
    registerCliWatchRoutes(app, { store, authorizeWatch: async () => store.getTask(task.id) });
    try {
      const first = await app.inject(`/api/tasks/${task.id}/watch`);
      expect(first.statusCode).toBe(200);
      expect(first.json()).toMatchObject({ cursor: "1", hasMore: true, logs: [{ message: "before" }] });
      const second = await app.inject(`/api/tasks/${task.id}/watch?after=1`);
      expect(second.statusCode).toBe(200);
      expect(second.json()).toMatchObject({ cursor: "4", hasMore: false });
      expect(second.body).toContain("Oversized stdout frame omitted");
      expect(second.body).toContain("tail frame");
      expect(second.body).toContain("after");
      expect(second.body).not.toContain("vvvvvvvv");
    } finally { await app.close(); }
  });

  it.each([
    ["split over two chunks", [`{"message":"${"u".repeat(5 * 1024 * 1024)}`, `${"u".repeat(5 * 1024 * 1024)}"}\n{"type":"agent_message","text":"done`]],
    ["in one chunk", [`{"message":"${"u".repeat(9 * 1024 * 1024)}"}\n{"type":"agent_message","text":"done`]],
  ])("keeps the next frame opened in the chunk that ends an oversized frame (%s)", async (_name, chunks) => {
    const store = new InMemoryStore(), task = await seedTask(store);
    for (const chunk of chunks) await store.addLog(task.id, "stdout", chunk);
    const waiting = await readCliWatchPage(store, task);
    expect(waiting).toMatchObject({ logs: [], cursor: "0", hasMore: false });
    await store.addLog(task.id, "stdout", ' now"}\n');
    const completed = await store.updateTask(task.id, { status: "COMPLETED" });
    const page = await readCliWatchPage(store, completed);
    expect(page).toMatchObject({ cursor: String(chunks.length + 1), hasMore: false });
    const text = JSON.stringify(page);
    expect(text).toContain("Oversized stdout frame omitted");
    expect(text).toContain("done now");
    expect(text).not.toContain("uuuuuuuu");
  });

  it("keeps complete frames after an oversized frame that sits alone in one row", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "stdout", `{"message":"${"w".repeat(CLI_WATCH_MAX_BYTES)}"}\n{"type":"done","text":"same row"}\n`);
    const page = await readCliWatchPage(store, task);
    expect(page).toMatchObject({ cursor: "1", hasMore: false });
    const text = JSON.stringify(page);
    expect(text).toContain("Oversized stdout frame omitted");
    expect(text).toContain("same row");
    expect(text).not.toContain("wwwwwwww");
  });

  it("omits one oversized stderr row instead of failing the whole read", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    await store.addLog(task.id, "stderr", "e".repeat(CLI_WATCH_MAX_BYTES + 1));
    await store.addLog(task.id, "stderr", "next stderr");
    const page = await readCliWatchPage(store, task);
    expect(page).toMatchObject({ cursor: "2", hasMore: false });
    expect(page.logs.map((row) => row.message)).toEqual(["[Oversized log row omitted]", "next stderr"]);
  });

  it("stops scanning an endless unfinished frame at the row scan limit", async () => {
    let readRows = 0;
    const store: Pick<TaskStore, "getLogPage"> = {
      async getLogPage(taskId, { after = "0", limit = 100 } = {}) {
        const start = Number(after);
        const logs = Array.from({ length: limit }, (_, index) => {
          const ordinal = start + index + 1;
          return { id: `log-${ordinal}`, taskId, sequence: String(ordinal), stream: "stdout" as const,
            timestamp: new Date(0).toISOString(), message: ordinal === 1 ? '{"message":"' : "x" };
        });
        readRows += logs.length;
        return { logs, cursor: logs.at(-1)!.sequence, hasMore: true };
      },
    };
    await expect(readCliWatchPage(store, { id: "task", status: "RUNNING" }, { limit: 1 })).rejects.toThrow(`${CLI_WATCH_MAX_SCAN_ROWS}-row scan limit`);
    expect(readRows).toBeGreaterThanOrEqual(CLI_WATCH_MAX_SCAN_ROWS);
    expect(readRows).toBeLessThanOrEqual(CLI_WATCH_MAX_SCAN_ROWS + 200);
  });

  it("rejects an authorized Task that does not match the requested Task without reading logs", async () => {
    const store = new InMemoryStore(), task = await seedTask(store);
    const getLogPage = vi.spyOn(store, "getLogPage");
    const app = Fastify();
    registerCliWatchRoutes(app, { store, authorizeWatch: async () => task });
    try {
      expect((await app.inject("/api/tasks/other-task/watch")).statusCode).toBe(404);
      expect(getLogPage).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each([{ after: ["1", "2"] }, { after: "01" }, { limit: "201" }, { limit: "1.0" }, { limit: "01" }, { after: "0", input: "anything" }])("rejects invalid query %j", (query) => {
    expect(() => parseCliWatchQuery(query)).toThrow();
  });
});
