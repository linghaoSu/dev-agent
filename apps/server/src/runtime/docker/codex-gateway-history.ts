import { createHash } from "node:crypto";
import { lstat, mkdir, rm } from "node:fs/promises";
import path from "node:path";

import { type CodexGatewayHistoryGeneration as Generation, type Prisma, type PrismaClient } from "@prisma/client";

type HistoryDatabase = Pick<PrismaClient, "$transaction" | "$queryRaw" | "codexGatewayHistoryGeneration" | "task">;
type HistoryTask = Pick<Prisma.TaskGetPayload<{}>, "id" | "agent" | "projectId" | "mergeRequestIid" | "issueIid" | "generation" | "status">;
type Owner = { taskId: string; sessionId?: string | null };
type MountInspector = () => Promise<readonly string[]>;
type MountDisposition = { kind: "mounted"; mounts: MountInspector } | { kind: "stopped" };

const CREDENTIAL_LOCK = 0x43474801;
const SCOPE_LOCK = 0x43474802;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function scopeOf(task: HistoryTask): string | undefined {
  if (task.agent !== "codex") return undefined;
  if (task.mergeRequestIid !== null) return digest(JSON.stringify([task.projectId, "mr", task.mergeRequestIid, task.generation ?? 1]));
  if (task.issueIid !== null) return digest(JSON.stringify([task.projectId, "issue", task.issueIid]));
  return undefined;
}

async function info(dir: string) {
  return lstat(dir).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
}

async function makeDirectory(dir: string) {
  await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  if (!(await info(dir))?.isDirectory()) throw new Error("Unsafe Codex gateway history directory");
}

async function lock(tx: Prisma.TransactionClient, family: number, key: string, shared = false) {
  if (shared) {
    await tx.$queryRaw`SELECT true AS locked FROM pg_advisory_xact_lock_shared(${family}::int, hashtext(${key}))`;
  } else {
    await tx.$queryRaw`SELECT true AS locked FROM pg_advisory_xact_lock(${family}::int, hashtext(${key}))`;
  }
}

/**
 * A use is pinned before Docker receives any mount path. The caller releases
 * only after Docker lists the mount or startup finished without a live
 * container. A crashed caller leaves a pin until its Task or Session is
 * terminal. PostgreSQL serializes pin creation, release and removal between
 * servers mounting the same credential root.
 */
export class CodexGatewayHistory {
  readonly root: string;

  constructor(
    private readonly db: HistoryDatabase,
    private readonly dataRoot: string,
    private readonly hostRoot: string,
    private readonly transaction = { timeout: 30_000 },
  ) {
    this.root = path.join(dataRoot, ".codex-gateway-history");
  }

  async homeForTask(credentialId: string, taskId: string): Promise<string | undefined> {
    const task = await this.db.task.findUnique({ where: { id: taskId } });
    const scope = task && scopeOf(task);
    if (!scope) return undefined;
    const generation = await this.db.codexGatewayHistoryGeneration.findFirst({
      where: { credentialId, scope, retiredAt: null, discardWhenIdle: false },
    });
    return generation && this.home(generation) || undefined;
  }

  async prepare(credentialId: string, owner: Owner, privateOwnerId?: number): Promise<{
    home: string; sessionsHostPath: string; release: (disposition: MountDisposition) => Promise<void>;
  } | undefined> {
    const credential = digest(credentialId);
    const prepared = await this.db.$transaction(async (tx) => {
      await lock(tx, CREDENTIAL_LOCK, credential, true);
      const task = await tx.task.findUnique({ where: { id: owner.taskId } });
      const taskScope = task && scopeOf(task);
      if (!taskScope) return undefined;
      const scope = privateOwnerId === undefined ? taskScope : digest(JSON.stringify([taskScope, "terminal", privateOwnerId]));
      await lock(tx, SCOPE_LOCK, `${credential}/${scope}`);
      await this.assertCanPrepare(tx, credentialId, owner);
      const lastUsedAt = await this.now(tx);
      const previous = await tx.codexGatewayHistoryGeneration.findFirst({
        where: { credentialId, scope, retiredAt: null, discardWhenIdle: false },
      });
      const generation = previous
        ? await tx.codexGatewayHistoryGeneration.update({ where: { id: previous.id }, data: { lastUsedAt } })
        : await tx.codexGatewayHistoryGeneration.create({ data: { credentialId, scope, lastUsedAt } });
      const pin = await tx.codexGatewayHistoryPin.create({ data: { generationId: generation.id, ...owner } });
      return { generation, pin };
    }, this.transaction);
    if (!prepared) return undefined;

    const { generation, pin } = prepared;
    const home = this.home(generation);
    const release = (disposition: MountDisposition) => this.db.$transaction(async (tx) => {
      await lock(tx, CREDENTIAL_LOCK, credential, true);
      await lock(tx, SCOPE_LOCK, `${credential}/${generation.scope}`);
      if (disposition.kind === "mounted" && !await this.isMounted(home, disposition.mounts)) {
        throw new Error("Codex gateway history mount is not visible");
      }
      await tx.codexGatewayHistoryPin.deleteMany({ where: { id: pin.id } });
    }, this.transaction);
    try {
      // The committed pin covers creation and the interval before Docker
      // receives the path. No transactional lock spans Docker startup.
      await mkdir(this.dataRoot, { recursive: true, mode: 0o700 });
      for (const directory of [this.root, path.join(this.root, credential), path.dirname(home), home, path.join(home, "sessions")]) {
        await makeDirectory(directory);
      }
      await this.db.$transaction(async (tx) => {
        await lock(tx, CREDENTIAL_LOCK, credential, true);
        await lock(tx, SCOPE_LOCK, `${credential}/${generation.scope}`);
        await this.assertCanPrepare(tx, credentialId, owner);
        const current = await tx.codexGatewayHistoryGeneration.findUnique({ where: { id: generation.id } });
        if (!current || current.retiredAt || current.discardWhenIdle) throw new Error("Codex gateway history generation has retired");
      }, this.transaction);
      return { home, sessionsHostPath: this.hostSessions(home), release };
    } catch (error) {
      await release({ kind: "stopped" }).catch(() => undefined);
      throw error;
    }
  }

  /** A committed credential deletion prevents new pins. Busy scopes drain. */
  async removeCredential(credentialId: string): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await lock(tx, CREDENTIAL_LOCK, digest(credentialId));
      if (await tx.agentCredential.findUnique({ where: { id: credentialId }, select: { id: true } })) {
        throw new Error("Codex gateway history requires a deleted credential");
      }
      await tx.codexGatewayHistoryGeneration.updateMany({ where: { credentialId }, data: { discardWhenIdle: true } });
    }, this.transaction);
  }

  async retire(cutoff: Date, mounts: MountInspector, limit: number): Promise<void> {
    const candidates = await this.db.$queryRaw<Generation[]>`
      SELECT history.*
      FROM "CodexGatewayHistoryGeneration" history
      LEFT JOIN "AgentCredential" credential ON credential.id = history."credentialId"
      WHERE history."retiredAt" IS NOT NULL OR history."discardWhenIdle" OR history."lastUsedAt" < ${cutoff}
        OR credential.id IS NULL
      ORDER BY history."lastUsedAt"
    `;
    for (const candidate of candidates) {
      if (limit <= 0) return;
      if (await this.retireGeneration(candidate, cutoff, mounts)) limit -= 1;
    }
  }

  private async retireGeneration(candidate: Generation, cutoff: Date | undefined, mounts: MountInspector): Promise<boolean> {
    const credential = digest(candidate.credentialId);
    const retired = await this.db.$transaction(async (tx) => {
      await lock(tx, CREDENTIAL_LOCK, credential, true);
      await lock(tx, SCOPE_LOCK, `${credential}/${candidate.scope}`);
      const current = await tx.codexGatewayHistoryGeneration.findUnique({ where: { id: candidate.id } });
      if (!current) return undefined;
      if (current.retiredAt) return current;
      if (!current.discardWhenIdle && (!cutoff || current.lastUsedAt >= cutoff) &&
          await tx.agentCredential.findUnique({ where: { id: current.credentialId }, select: { id: true } })) return undefined;
      const home = this.home(current);
      if (await this.hasActivePin(tx, current.id) || await this.isMounted(home, mounts)) return undefined;
      return tx.codexGatewayHistoryGeneration.update({ where: { id: current.id }, data: { retiredAt: await this.now(tx) } });
    }, this.transaction);
    if (!retired) return false;
    // An expired or rolled back transaction cannot return a deletion target.
    // A committed target is immutable, even if a new prepare has taken over
    // the logical scope while this recursive removal is still in flight.
    await rm(this.home(retired), { recursive: true, force: true });
    await this.db.codexGatewayHistoryGeneration.deleteMany({ where: { id: retired.id, retiredAt: { not: null } } });
    return true;
  }

  private home(row: Generation): string {
    return path.join(this.root, digest(row.credentialId), row.scope, row.id);
  }

  private async now(tx: Prisma.TransactionClient): Promise<Date> {
    const [result] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
    return result!.now;
  }

  private async assertCanPrepare(tx: Prisma.TransactionClient, credentialId: string, owner: Owner) {
    const [row] = await tx.$queryRaw<Array<{ agent: string | null; method: string; disabledReason: string | null }>>`
      SELECT agent, method, "disabledReason" FROM "AgentCredential" WHERE id = ${credentialId} FOR SHARE
    `;
    if (row?.agent !== "codex" || !["apikey", "oauth"].includes(row.method) || row.disabledReason !== null) {
      throw new Error("Codex gateway history credential is unavailable");
    }
    if (!await this.active(tx, owner)) throw new Error("Codex gateway history owner is not active");
  }

  private async isMounted(home: string, mounts: MountInspector): Promise<boolean> {
    const expected = this.hostSessions(home);
    return (await mounts()).some((source) => path.resolve(source) === expected);
  }

  private hostSessions(home: string): string {
    return path.resolve(this.hostRoot, path.relative(this.dataRoot, home), "sessions");
  }

  private async active(tx: Prisma.TransactionClient, owner: Owner): Promise<boolean> {
    if (owner.sessionId) {
      const session = await tx.agentSession.findUnique({ where: { id: owner.sessionId }, select: { taskId: true, status: true } });
      return session?.taskId === owner.taskId && session.status === "OPEN";
    }
    const task = await tx.task.findUnique({ where: { id: owner.taskId }, select: { status: true } });
    return task?.status === "PENDING" || task?.status === "RUNNING";
  }

  private async hasActivePin(tx: Prisma.TransactionClient, generationId: string): Promise<boolean> {
    for (const pin of await tx.codexGatewayHistoryPin.findMany({ where: { generationId } })) {
      if (await this.active(tx, pin)) return true;
    }
    return false;
  }
}
