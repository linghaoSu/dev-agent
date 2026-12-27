import { PrismaTaskStore, type PrismaTaskStoreClient } from "../apps/server/src/prisma-store.ts";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  deriveTestDatabaseUrl,
  requireSafeTestDatabaseUrl,
  resetPrismaDatabase,
} from "./helpers/test-database.ts";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const describePrisma = testDatabaseUrl ? describe : describe.skip;
const prismaClientModule = "../apps/server/node_modules/@prisma/client/index.js";

interface CredentialScopeClient {
  $transaction<T>(work: (tx: {
    $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
    $executeRawUnsafe(query: string): Promise<number>;
  }) => Promise<T>): Promise<T>;
  agentCredential: {
    create(args: { data: Record<string, unknown> }): Promise<{ id: string }>;
    delete(args: { where: { id: string } }): Promise<unknown>;
    deleteMany(args?: Record<string, unknown>): Promise<unknown>;
  };
  credentialBinding: {
    create(args: { data: Record<string, unknown> }): Promise<{ id: string }>;
    count(args?: Record<string, unknown>): Promise<number>;
  };
  proxyTaskToken: {
    create(args: { data: Record<string, unknown> }): Promise<{ tokenHash: string }>;
    updateMany(args: Record<string, unknown>): Promise<{ count: number }>;
    deleteMany(args?: Record<string, unknown>): Promise<{ count: number }>;
  };
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $disconnect(): Promise<void>;
}

/**
 * The migration's own text pin cannot prove the DDL behaves on Postgres — a
 * partial index with different parentheses still reads the same. These two
 * cases exercise the only real database behaviour this migration introduces.
 */
describePrisma("credential scope schema on Postgres", () => {
  let prisma: CredentialScopeClient;

  beforeAll(async () => {
    // Its own database: store parity resets TEST_DATABASE_URL on every store it
    // builds, and vitest runs the two files concurrently.
    const databaseUrl = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "credential_scope");
    // Built from the migrations (resetPrismaDatabase), so the partial unique
    // indexes under test exist exactly as production has them.
    await resetPrismaDatabase(databaseUrl);
    const { PrismaClient } = await import(prismaClientModule) as {
      PrismaClient: new (options: { datasources: { db: { url: string } } }) => CredentialScopeClient;
    };
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("preserves addon credentials written before migration and by clients that omit the new field", async () => {
    const migration = await readFile(new URL(
      "../apps/server/prisma/migrations/20261226220000_addon_service_identity/migration.sql", import.meta.url,
    ), "utf8");
    const loginMigration = await readFile(new URL(
      "../apps/server/prisma/migrations/20261227060000_addon_login_method/migration.sql", import.meta.url,
    ), "utf8");
    await prisma.$transaction(async tx => {
      const legacy = (id: string) => tx.$executeRaw`INSERT INTO "AgentCredential"
        (id, agent, method, label, "ownerGitlabUserId", "ownerUsername", "updatedAt")
        VALUES (${id}, 'addon-ink', 'oauth', ${id}, 7, 'alice', CURRENT_TIMESTAMP)`;
      await tx.$executeRaw`ALTER TABLE "AgentCredential" DROP COLUMN "addonServiceId"`;
      await tx.$executeRaw`ALTER TABLE "AgentCredential" DROP COLUMN "addonLoginMethod"`;
      await legacy("before-migration");
      await tx.$executeRawUnsafe(migration);
      await tx.$executeRawUnsafe(loginMigration);
      await legacy("old-client");
    });
    const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
    const scoped = await store.createCredential({ agent: "addon-ink", addonServiceId: "ink-public", method: "oauth", addonLoginMethod: "json",
      label: "current", ownerGitlabUserId: 7, ownerUsername: "alice" });
    for (const [index, credentialId] of ["before-migration", "old-client", scoped.id].entries()) {
      const addonServiceId = credentialId === scoped.id ? "ink-public" : undefined;
      const targetRef = String(211 + index);
      await store.createCredentialBinding({ credentialId, targetKind: "project", targetRef,
        runnerAgent: "addon-ink", boundByUserId: 7 });
      const [binding] = await store.listCredentialBindingsByTarget("project", targetRef);
      expect(binding!.credential.addonServiceId).toBe(addonServiceId);
      expect((await store.getCredential(credentialId))!.addonServiceId).toBe(addonServiceId);
      const login = credentialId === scoped.id ? "json" : undefined;
      expect(binding!.credential.addonLoginMethod).toBe(login);
      expect((await store.getCredential(credentialId))!.addonLoginMethod).toBe(login);
    }
  });

  it.each(["project", "group"] as const)("serializes additions to an empty %s and swaps owners without losing a fallback", async (targetKind) => {
    const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
    const targetRef = targetKind === "project" ? "99" : "fe/shared";
    const add = async (owner: number) => {
      const credential = await prisma.agentCredential.create({ data: {
        agent: "codex", method: "apikey", label: `${targetKind}-shared-${owner}`, ownerGitlabUserId: owner, ownerUsername: "dev" + owner,
      } });
      return store.createCredentialBinding({ credentialId: credential.id, targetKind, targetRef,
        runnerAgent: "codex", boundByUserId: owner }, "append");
    };
    const rows = await Promise.all([add(41), add(42), add(43)]);
    expect(rows.filter(row => row.projectFallback)).toHaveLength(2);
    const main = rows.find(row => !row.projectFallback)!;
    const next = rows.find(row => row.projectFallback)!;
    await store.prioritizeCredentialBinding(next.id, new Date().toISOString(), "codex");
    expect(await store.getCredentialBinding(main.id)).toMatchObject({ projectFallback: true, suspendedFor: ["codex"] });
    expect((await store.getCredentialBinding(next.id))?.suspendedFor).toBeUndefined();
    expect((await store.getCredentialBinding(next.id))?.projectFallback).toBeUndefined();
  });

  it("allows only one rejoin and preserves the paused row's mapping", async () => {
    const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
    const credential = await prisma.agentCredential.create({ data: {
      agent: "codex", method: "apikey", label: "paused", ownerGitlabUserId: 33, ownerUsername: "dev33",
    } });
    const scope = { credentialId: credential.id, targetKind: "project", targetRef: "88", runnerAgent: "codex", boundByUserId: 33 } as const;
    const paused = await store.createCredentialBinding({ ...scope, suspendedFor: ["codex"], modelMapping: { model: "example" } });
    const resume = () => store.createCredentialBinding({ ...scope, resumeId: paused.id }, "append");
    const results = await Promise.allSettled([resume(), resume()]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const row = await store.getCredentialBinding(paused.id);
    expect(row?.suspendedFor).toBeUndefined();
    expect(row?.modelMapping).toEqual({ model: "example" });
  });

  it("keeps exactly one concurrent selection and never falls back after its deletion", async () => {
    const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
    const credentials = await Promise.all(["alice", "bob"].map((ownerUsername, index) =>
      prisma.agentCredential.create({ data: {
        agent: "codex", method: "apikey", label: ownerUsername, ownerGitlabUserId: index + 1, ownerUsername,
      } })));
    await Promise.all(credentials.map(({ id }, index) => store.createCredentialBinding({
      credentialId: id, targetKind: "system", runnerAgent: "codex", boundByUserId: index + 1,
    }, true)));
    const bindings = await store.listCredentialBindingsByTarget("system");
    const active = bindings.filter((binding) => !binding.suspendedFor?.includes("codex"));
    expect(active).toHaveLength(1);
    const replaced = bindings.find((binding) => binding.id !== active[0]!.id)!;
    await store.deleteCredentialBinding(active[0]!.id);
    expect((await store.getCredentialBinding(replaced.id))?.suspendedFor).toEqual(["codex"]);
    await store.prioritizeCredentialBinding(replaced.id, new Date().toISOString(), "codex");
    expect((await store.getCredentialBinding(replaced.id))?.suspendedFor).toBeUndefined();
  });

  it("preserves fallback order across a primary promotion and rejects a stale write", async () => {
    const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
    const bind = async (label: string) => {
      const credential = await prisma.agentCredential.create({ data: {
        agent: "codex", method: "apikey", label, ownerGitlabUserId: 7, ownerUsername: "alice",
      } });
      return store.createCredentialBinding({ credentialId: credential.id, targetKind: "group", targetRef: "demo",
        runnerAgent: "codex", boundByUserId: 7 }, true);
    };
    const a = await bind("A"), b = await bind("B"), c = await bind("C");
    expect(c.fallbackIds).toEqual([b.id, a.id]);
    expect(await store.updateCredentialFallbacks(c, [a.id, b.id])).toBe(true);
    expect(await store.updateCredentialFallbacks(c, [])).toBe(false);
    const next = await store.prioritizeCredentialBinding(b.id, new Date().toISOString(), "codex");
    expect(next?.fallbackIds).toEqual([c.id, a.id]);
  });

  it("cascades binding rows when the credential is deleted", async () => {
    const credential = await prisma.agentCredential.create({
      data: { method: "apikey", label: "cascade", ownerGitlabUserId: 1, ownerUsername: "alice" },
    });
    await prisma.credentialBinding.create({
      data: { credentialId: credential.id, targetKind: "project", targetRef: "42", boundByUserId: 1 },
    });

    await prisma.agentCredential.delete({ where: { id: credential.id } });

    expect(await prisma.credentialBinding.count({ where: { credentialId: credential.id } })).toBe(0);
  });

  it("keeps ProxyTaskToken rows alive after their credential is deleted", async () => {
    const credential = await prisma.agentCredential.create({
      data: { method: "copilot", label: "tokens", ownerGitlabUserId: 3, ownerUsername: "carol" },
    });
    await prisma.proxyTaskToken.create({
      data: {
        tokenHash: `hash-${credential.id}`,
        taskId: "task-1",
        credentialId: credential.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    // No foreign key by design: the token row must outlive both its Task (which
    // retention prunes) and its credential, or the audit trail is gone before
    // the token's own retention window is.
    await prisma.agentCredential.delete({ where: { id: credential.id } });

    const revoked = await prisma.proxyTaskToken.updateMany({
      where: { credentialId: credential.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    expect(revoked.count).toBe(1);
    // Idempotent: the `revokedAt: null` filter is what makes a second revoke a
    // no-op rather than a timestamp bump.
    const again = await prisma.proxyTaskToken.updateMany({
      where: { credentialId: credential.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    expect(again.count).toBe(0);
    await prisma.proxyTaskToken.deleteMany({ where: { credentialId: credential.id } });
  });

  it("indexes ProxyTaskToken on its primary key plus taskId, credentialId, expiresAt and the Session scope", async () => {
    const rows = await prisma.$queryRawUnsafe<{ indexname: string }[]>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'ProxyTaskToken' ORDER BY indexname`,
    );
    expect(rows.map((row) => row.indexname)).toEqual([
      "ProxyTaskToken_credentialId_idx",
      "ProxyTaskToken_expiresAt_idx",
      "ProxyTaskToken_pkey",
      "ProxyTaskToken_taskId_idx",
      // 20261002100000_session_proxy_token_scope: a Session revokes only its own tokens.
      "ProxyTaskToken_taskId_sessionId_idx",
    ]);
  });

  it("rejects a second system-scope binding for the same credential", async () => {
    const credential = await prisma.agentCredential.create({
      data: { method: "apikey", label: "system", ownerGitlabUserId: 2, ownerUsername: "bob" },
    });
    const data = { credentialId: credential.id, targetKind: "system", targetRef: null, boundByUserId: 2 };
    await prisma.credentialBinding.create({ data });

    await expect(prisma.credentialBinding.create({ data })).rejects.toMatchObject({ code: "P2002" });
  });
});
