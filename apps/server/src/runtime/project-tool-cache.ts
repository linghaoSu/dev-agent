import type { Prisma, PrismaClient } from "@prisma/client";
import type { ProjectToolBackend, ProjectToolScope } from "@ci-agent/runner/src/project-tools.ts";
import { decrypt, encrypt } from "../token-cipher.ts";

export type ToolPartition = { projectId: number; backend: "docker" | "substrate" };
export type ToolLease = { id: string; taskId: string; runOwner: string };
export type ToolRecipe = { tool: string; source: string; version: string; argv: string[] };
export type ToolInstall = ToolRecipe & { digest: string };
export type ToolVersion = { id: string; artifact: string; bytes: number; installs: ToolInstall[] };
export type ToolBudget = { maxBytes: number; idleDays: number };

/** Keep DB critical sections short. All pulls, builds and artifact removals happen outside the transaction. */
export function createProjectToolCache(db: PrismaClient, key: Buffer | undefined) {
  const locked = <T>(partition: ToolPartition, operation: (tx: Prisma.TransactionClient) => Promise<T>) =>
    db.$transaction(async tx => {
      const scope = "project-tools:" + partition.backend + ":" + partition.projectId;
      await tx.$queryRaw`SELECT 1::int FROM pg_advisory_xact_lock(hashtext(${scope}))`;
      return operation(tx);
    });
  return {
    async list(family: string): Promise<ToolVersion[]> {
      const rows = await db.projectToolVersion.findMany({ where: { family, retired: false },
        select: { id: true, artifact: true, bytes: true, inventory: true }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
      return rows.map(({ id, artifact, bytes, inventory }) => ({
        id, artifact, bytes: Number(bytes), installs: inventory ? JSON.parse(decrypt(inventory, key, Buffer.from(family + id))) as ToolInstall[] : [],
      }));
    },

    async acquire(partition: ToolPartition, versionId: string, lease: ToolLease) {
      return locked(partition, async tx => {
        const found = await tx.projectToolVersion.updateMany({
          where: { ...partition, id: versionId, retired: false }, data: { lastUsedAt: new Date() },
        });
        if (!found.count) return false;
        await tx.projectToolLease.create({ data: { ...lease, versionId } });
        return true;
      });
    },

    async publish(partition: ToolPartition, family: string, observed: string[], lease: ToolLease,
      value: ToolVersion & Pick<ProjectToolScope, "environment" | "image" | "baseDigest">) {
      const { installs, ...row } = value;
      const inventory = installs.length ? encrypt(JSON.stringify(installs), key, Buffer.from(family + row.id)) : null;
      return locked(partition, async tx => {
        // A warmup can outlive its worker claim. Check again at the shared publication boundary.
        const owner = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Task"
          WHERE id = ${lease.taskId} AND "projectId" = ${partition.projectId} AND status = 'RUNNING'
            AND "runOwner" = ${lease.runOwner} AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE`;
        if (!owner.length) throw new Error("Project tool task no longer owns its run");
        // A parallel install may have added another tool. Merge its recipe before publishing.
        if (await tx.projectToolVersion.findFirst({ where: { family, retired: false, id: { notIn: observed } },
          select: { id: true } })) return false;
        await tx.projectToolVersion.create({ data: { ...row, ...partition, inventory, family, leases: { create: lease } } });
        return true;
      });
    },

    async release(lease: ToolLease, retire = false) {
      await db.$transaction(async tx => {
        const use = await tx.projectToolLease.findUnique({ where: { id: lease.id } });
        if (!use) return;
        await tx.projectToolVersion.update({ where: { id: use.versionId },
          data: { lastUsedAt: new Date(), ...(retire && { retired: true }) } });
        await tx.projectToolLease.deleteMany({ where: { id: lease.id } });
      });
    },

    async partitions() {
      return db.$queryRaw<ToolPartition[]>`SELECT "projectId", backend FROM "ProjectToolVersion"
        UNION SELECT "projectId", backend FROM "ProjectToolResource"`;
    },

    async track(partition: ToolPartition, use: Pick<ToolLease, "taskId" | "runOwner">, versionId: string, name: string, uid: string) {
      const resource = { ...partition, taskId: use.taskId, runOwner: use.runOwner, versionId, name, uid };
      await db.projectToolResource.create({ data: resource });
      return async () => { await db.projectToolResource.deleteMany({ where: resource }); };
    },

    async collect(partition: ToolPartition, limits: ToolBudget, backend: ProjectToolBackend, signal: AbortSignal) {
      if (backend.destroy) {
        const abandoned = await db.$queryRaw<{ name: string; uid: string }[]>`SELECT r.name, r.uid FROM "ProjectToolResource" r
          WHERE r."projectId" = ${partition.projectId} AND r.backend = ${partition.backend}
            AND NOT EXISTS (SELECT 1 FROM "Task" t WHERE t.id = r."taskId" AND t.status = 'RUNNING'
              AND t."runOwner" = r."runOwner" AND t."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC'))`;
        for (const { name, uid } of abandoned) {
          signal.throwIfAborted();
          try {
            await backend.destroy({ name, uid, signal });
            await db.projectToolResource.deleteMany({ where: { ...partition, name, uid } });
          } catch {
            // Keep the exact identity for a later retry. It still protects its cached version.
          }
        }
      }
      const victims = await locked(partition, async tx => {
        await tx.$executeRaw`DELETE FROM "ProjectToolLease" AS l USING "ProjectToolVersion" AS v
          WHERE l."versionId" = v.id AND v."projectId" = ${partition.projectId} AND v.backend = ${partition.backend}
          AND NOT EXISTS (SELECT 1 FROM "Task" t WHERE t.id = l."taskId" AND t.status = 'RUNNING'
            AND t."runOwner" = l."runOwner" AND t."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC'))`;
        const live = new Set((await tx.projectToolResource.findMany({ where: partition, select: { versionId: true } })).map(r => r.versionId));
        const rows = await tx.projectToolVersion.findMany({ where: partition, orderBy: { lastUsedAt: "asc" },
          select: { id: true, artifact: true, bytes: true, lastUsedAt: true, retired: true,
            environment: true, baseDigest: true, image: true, _count: { select: { leases: true } } } });
        let bytes = rows.reduce((sum, row) => sum + row.bytes, 0n);
        const expiration = Date.now() - limits.idleDays * 86_400_000;
        const remove = rows.filter(row => {
          if (row._count.leases || live.has(row.id) || (!row.retired && row.lastUsedAt.getTime() > expiration)) return false;
          bytes -= row.bytes;
          return true;
        });
        const selected = new Set(remove.map(row => row.id));
        for (const row of rows) {
          if (bytes <= BigInt(limits.maxBytes)) break;
          if (row._count.leases || live.has(row.id) || selected.has(row.id)) continue;
          remove.push(row);
          bytes -= row.bytes;
        }
        if (remove.length) await tx.projectToolVersion.updateMany({
          where: { id: { in: remove.map(row => row.id) } }, data: { retired: true },
        });
        return remove;
      });
      for (const row of victims) {
        signal.throwIfAborted();
        const scope = { projectId: partition.projectId, environment: row.environment, image: row.image,
          baseDigest: row.baseDigest, version: row.id, writable: false, taskId: "cache-cleanup" };
        try {
          await backend.remove({ id: row.artifact, scope, signal });
          await db.projectToolVersion.deleteMany({ where: { id: row.id, retired: true, leases: { none: {} } } });
        } catch {
          // Keep the retired artifact for the next sweep. It cannot be acquired.
        }
      }
    },
  };
}

export type ProjectToolCache = ReturnType<typeof createProjectToolCache>;
