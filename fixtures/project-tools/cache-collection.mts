import assert from "node:assert/strict";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { createProjectToolCache, type ToolPartition } from "../../apps/server/src/runtime/project-tool-cache.ts";
import type { ProjectToolBackend } from "../../packages/runner/src/project-tools.ts";

type Layer = Parameters<ProjectToolBackend["verify"]>[0] & { bytes: number };
const names = ["helm", "go", "installed"] as const;
type Name = (typeof names)[number];
const hour = 3_600_000;

/** Use this job's three verified artifacts after the software feed has gone away. */
export async function verifyCacheCollection(backend: ProjectToolBackend, kind: ToolPartition["backend"], layers: Record<Name, Layer>) {
  const url = process.env.DATABASE_URL;
  assert.ok(url && /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:\d+\/project_tools_fixture$/.test(url));
  const db = new PrismaClient({ datasources: { db: { url } } });
  const cache = createProjectToolCache(db, undefined);
  const { projectId } = layers.go.scope;
  const partition = { projectId, backend: kind };
  const owner = { taskId: "cache-collection", runOwner: "fixture-worker" };
  const active = { ...owner, id: "installed" };
  const sweeps: object[] = [];
  const idleHours = { helm: 3, go: 1, installed: 48 };

  async function age(name: Name) {
    await db.projectToolVersion.update({ where: { id: layers[name].scope.version },
      data: { lastUsedAt: new Date(Date.now() - idleHours[name] * hour) } });
  }

  async function sweep(reason: string, maxBytes: number, expected: Name[]) {
    await cache.collect(partition, { maxBytes, idleDays: 1 }, backend, layers.go.signal);
    // Include retired rows. A failed physical deletion would otherwise look like a successful eviction.
    const rows = await db.projectToolVersion.findMany({ where: partition, select: { artifact: true, retired: true } });
    assert.ok(rows.every(row => !row.retired));
    assert.deepEqual(rows.map(row => row.artifact).sort(), expected.map(name => layers[name].id).sort());
    const leases = await db.projectToolLease.count();
    assert.equal(leases, expected.includes("installed") ? 1 : 0);
    const verified: Name[] = [];
    for (const name of names) if (await backend.verify(layers[name])) verified.push(name);
    assert.deepEqual(verified, expected);
    sweeps.push({ reason, maxBytes, leases, stored: rows.length, verified });
  }

  try {
    await db.task.create({ data: {
      id: owner.taskId, runOwner: owner.runOwner, runClaimUntil: new Date(Date.now() + hour), status: "RUNNING",
      projectId, projectPath: "team/demo", trigger: "SLASH_REVIEW", dedupeKey: owner.taskId, payloadJson: {},
    } });
    for (const name of names) {
      const { id: artifact, bytes, scope } = layers[name];
      const { version: id, environment, image, baseDigest } = scope;
      const lease = { ...owner, id: name };
      const observed = (await cache.list(environment)).map(row => row.id);
      assert.ok(await cache.publish(partition, environment, observed, lease, {
        id, artifact, bytes, environment, image, baseDigest, installs: [],
      }));
      if (name !== "installed") await cache.release(lease);
      await age(name);
    }
    const goBudget = layers.go.bytes + layers.installed.bytes;
    await sweep("lru-with-active-lease", goBudget, ["go", "installed"]);
    await cache.release(active);
    await age("installed"); // Releasing a lease updates lastUsedAt.
    await sweep("idle-after-release", goBudget + layers.helm.bytes, ["go"]);
    await sweep("over-budget", layers.go.bytes - 1, []);
    return { scenario: "cache-collection", idleDays: 1, idleHours, sweeps, removed: names.map(name => layers[name].id) };
  } finally {
    await db.$disconnect();
  }
}
