import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectToolCache, type ProjectToolCache, type ToolInstall, type ToolPartition } from "../apps/server/src/runtime/project-tool-cache.ts";
import type { PrismaClientConstructor } from "../apps/server/src/store-factory.ts";
import type { ProjectToolBackend, ProjectToolReference } from "../packages/runner/src/project-tools.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const hour = 3_600_000;
const room = { maxBytes: 100, idleDays: 1 };
const signal = new AbortController().signal;
const lease = (id: string) => ({ id, taskId: "task-" + id, runOwner: "worker-" + id });
const version = (id: string, installs: ToolInstall[] = []) => ({
  id, artifact: "artifact-" + id, environment: "build", image: "node:22", baseDigest: "sha256:" + "a".repeat(64),
  bytes: 10, installs,
});
const unexpected = async () => { throw new Error("Unexpected backend operation"); };

integration.each(["docker", "substrate"] as const)("Project tool cache on %s", backendName => {
  const partition = { projectId: 42, backend: backendName };
  const remove = vi.fn(async (_request: ProjectToolReference) => {});
  const backend: ProjectToolBackend = { resolve: unexpected, prepare: unexpected, verify: unexpected, open: unexpected, remove };
  let db: InstanceType<PrismaClientConstructor>;
  let cache: ProjectToolCache;
  beforeAll(async () => {
    const url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "project_tool_cache_" + backendName);
    await resetPrismaDatabase(url);
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    db = new PrismaClient({ datasources: { db: { url } } });
    cache = createProjectToolCache(db, randomBytes(32));
  }, 120_000);
  beforeEach(async () => {
    remove.mockClear();
    await truncateAllTables(db);
  });
  afterAll(async () => { await db?.$disconnect(); });

  async function running(id: string, projectId = partition.projectId) {
    const use = lease(id);
    await db.task.create({ data: {
      id: use.taskId, trigger: "SLASH_REVIEW", status: "RUNNING", projectId,
      projectPath: "team/demo", dedupeKey: id, payloadJson: {},
      runOwner: use.runOwner, runClaimUntil: new Date(Date.now() + hour),
    } });
    return use;
  }
  async function age(id: string, hours: number) {
    await db.projectToolVersion.update({ where: { id }, data: { lastUsedAt: new Date(Date.now() - hours * hour) } });
  }
  async function seed(id: string, hours: number, scope: ToolPartition = partition) {
    const owner = await running(id, scope.projectId);
    expect(await cache.publish(scope, id, [], owner, version(id))).toBe(true);
    await cache.release(owner);
    await age(id, hours);
  }

  it("expires idle artifacts and then evicts by LRU within one project and backend, skipping live leases", async () => {
    const otherProject = { ...partition, projectId: 43 };
    const otherBackend: ToolPartition = { ...partition, backend: backendName === "docker" ? "substrate" : "docker" };
    await seed("other-project", 72, otherProject);
    await seed("other-backend", 72, otherBackend);
    await seed("idle", 72);
    await seed("old", 3);
    await seed("recent", 1);
    const active = await running("active");
    expect(await cache.publish(partition, "active", [], active, version("active"))).toBe(true);
    await age("active", 48);
    expect(await cache.partitions()).toEqual(expect.arrayContaining([partition, otherProject, otherBackend]));
    expect(await cache.acquire(partition, "other-project", lease("cross-project"))).toBe(false);
    expect(await cache.acquire(partition, "other-backend", lease("cross-backend"))).toBe(false);

    const removed = () => remove.mock.calls.map(([request]) => request.id);
    await cache.collect(partition, room, backend, signal);
    expect(removed()).toEqual(["artifact-idle"]);
    await cache.collect(partition, { ...room, maxBytes: 20 }, backend, signal);
    expect(removed()).toEqual(["artifact-idle", "artifact-old"]);
    expect(await cache.list("active")).toHaveLength(1);

    await cache.release(active);
    await cache.collect(partition, { ...room, maxBytes: 1 }, backend, signal);
    expect(removed()).toEqual(["artifact-idle", "artifact-old", "artifact-recent", "artifact-active"]);
    expect(await cache.list("other-project")).toHaveLength(1);
    expect(await cache.list("other-backend")).toHaveLength(1);
  });

  it("reclaims leases when the worker loses ownership, the claim expires, or the task finishes", async () => {
    for (const id of ["reassigned", "expired", "finished"]) {
      const owner = await running(id);
      expect(await cache.publish(partition, id, [], owner, version(id))).toBe(true);
    }
    await db.task.update({ where: { id: lease("reassigned").taskId }, data: { runOwner: "replacement" } });
    await db.task.update({ where: { id: lease("expired").taskId }, data: { runClaimUntil: new Date(Date.now() - hour) } });
    await db.task.update({ where: { id: lease("finished").taskId }, data: { status: "COMPLETED" } });

    for (const id of ["reassigned", "expired", "finished"]) {
      const stale = { ...lease(id), id: "late-" + id };
      await expect(cache.publish(partition, "late", [], stale, version(stale.id))).rejects.toThrow("no longer owns");
    }
    expect(await cache.list("late")).toEqual([]);
    await cache.collect(partition, { ...room, maxBytes: 1 }, backend, signal);
    expect(remove).toHaveBeenCalledTimes(3);
    expect(await db.projectToolLease.count()).toBe(0);
    expect(await db.projectToolVersion.count()).toBe(0);
    await cache.release(lease("reassigned"));
  });

  it("retries abandoned runtime cleanup by identity and protects its image until confirmed", async () => {
    const owner = await running("crash");
    const forget = await cache.track(partition, owner, "scratch", "scratch-instance", "scratch-uid");
    expect(await cache.partitions()).toContainEqual(partition);
    await forget();
    await cache.publish(partition, "parent", [], owner, version("parent"));
    await cache.track(partition, owner, "parent", "tool-instance", "active-uid");
    await age("parent", 72);
    const destroy = vi.fn<NonNullable<ProjectToolBackend["destroy"]>>().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    const sweep = () => cache.collect(partition, room, { ...backend, destroy }, signal);
    await sweep();
    expect(destroy).not.toHaveBeenCalled();
    await db.task.update({ where: { id: owner.taskId }, data: { runOwner: "other" } });
    await sweep();
    expect(destroy).toHaveBeenCalledWith({ name: "tool-instance", uid: "active-uid", signal });
    expect(remove).not.toHaveBeenCalled();
    await sweep();
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledOnce();
    expect(await cache.partitions()).toEqual([]);
  });

  it("hides revoked versions immediately, waits for the last reader and retries failed deletion", async () => {
    const first = await running("first");
    const reader = await running("reader");
    expect(await cache.publish(partition, "family", [], first, version("broken"))).toBe(true);
    expect(await cache.acquire(partition, "broken", reader)).toBe(true);
    await cache.release(first, true);
    expect(await cache.list("family")).toEqual([]);
    expect(await cache.acquire(partition, "broken", lease("late"))).toBe(false);
    await cache.collect(partition, room, backend, signal);
    expect(remove).not.toHaveBeenCalled();

    await cache.release(reader);
    remove.mockRejectedValueOnce(new Error("backend offline"));
    await cache.collect(partition, room, backend, signal);
    expect(await db.projectToolVersion.findUnique({ where: { id: "broken" } })).toMatchObject({ retired: true });
    expect(await cache.acquire(partition, "broken", lease("late"))).toBe(false);
    await cache.collect(partition, room, backend, signal);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "artifact-broken", scope: expect.objectContaining({ projectId: 42, version: "broken", writable: false }),
    }));
    expect(await db.projectToolVersion.count()).toBe(0);
  });

  it("rejects concurrent publication from a stale family and encrypts the merged recipe", async () => {
    const installs = ["fmt", "lint"].map(tool => ({
      tool, version: "1", source: "synthetic", argv: ["synthetic-installer", "--install", tool], digest: "hash-" + tool,
    }));
    const owners = await Promise.all(installs.map(install => running(install.tool)));
    const outcomes = await Promise.all(installs.map((install, index) =>
      cache.publish(partition, "base", [], owners[index], version(install.tool, [install]))));
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    const winner = installs[outcomes.indexOf(true)];
    expect(await cache.list("base")).toEqual([{ id: winner.tool, artifact: "artifact-" + winner.tool, bytes: 10, installs: [winner] }]);
    expect(await db.projectToolLease.count()).toBe(1);

    expect(await cache.publish(partition, "base", [winner.tool], await running("merged"), version("merged", installs))).toBe(true);
    expect((await cache.list("base")).find(row => row.id === "merged")?.installs).toEqual(installs);
    const stored = await db.projectToolVersion.findUniqueOrThrow({ where: { id: "merged" } });
    expect(stored.inventory).toBeTruthy();
    expect(stored.inventory).not.toContain("synthetic-installer");
    const unkeyed = createProjectToolCache(db, undefined);
    await expect(unkeyed.list("base")).rejects.toThrow("GITLAB_USER_TOKEN_ENCRYPTION_KEY");
    await expect(unkeyed.publish(partition, "other", [], lease("plain"), version("plain", installs)))
      .rejects.toThrow("GITLAB_USER_TOKEN_ENCRYPTION_KEY");
    expect(await cache.list("other")).toEqual([]);
  });
});
