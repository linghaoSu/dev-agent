import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { GitLabUserAuth, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { createProjectEnvironment } from "../apps/server/src/project-environment.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { PrismaClientConstructor } from "../apps/server/src/store-factory.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const key = randomBytes(32);
const origin = "https://console.example.invalid";

integration("Encrypted project environment", () => {
  let db: InstanceType<PrismaClientConstructor>;

  beforeAll(async () => {
    const url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "project_environment");
    await resetPrismaDatabase(url);
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    db = new PrismaClient({ datasources: { db: { url } } });
  }, 120_000);
  beforeEach(async () => { await truncateAllTables(db); });
  afterAll(async () => { await db?.$disconnect(); });

  it("preserves concurrent edits, binds each cipher to its project and name, and fails closed without a key", async () => {
    const environment = createProjectEnvironment(db, key);
    const disabled = createProjectEnvironment(db, undefined);
    expect(await environment.names(42)).toEqual([]);
    expect(await disabled.read(42)).toBeUndefined();
    expect(await disabled.revision(42)).toBeUndefined();

    const first = randomUUID(), second = randomUUID();
    expect(await Promise.all([environment.set(42, "Example_A", first), environment.set(42, "Example_B", second)]))
      .toEqual(["saved", "saved"]);
    expect(await environment.names(42)).toEqual(["Example_A", "Example_B"]);
    const snapshot = await environment.read(42);
    expect(await environment.revision(42)).toBe(snapshot?.revision);
    await expect(disabled.revision(42)).rejects.toThrow("not configured");
    expect(snapshot?.values).toEqual({ Example_A: first, Example_B: second });
    await expect(disabled.read(42)).rejects.toThrow("not configured");

    const stored = await db.projectEnvironment.findUniqueOrThrow({ where: { projectId: 42 } });
    expect(JSON.stringify(stored)).not.toContain(first);
    expect(JSON.stringify(stored)).not.toContain(second);
    const ciphertext = (stored.ciphertexts as Record<string, string>).Example_A;
    await db.projectEnvironment.create({ data: {
      projectId: 43, revision: randomUUID(), ciphertexts: { Example_A: ciphertext },
    } });
    expect(await environment.revision(43)).toBeDefined(); // Staging never decrypts ciphertexts.
    await expect(environment.read(43)).rejects.toThrow();
    await db.projectEnvironment.update({ where: { projectId: 43 }, data: { ciphertexts: { Example_X: ciphertext } } });
    await expect(environment.read(43)).rejects.toThrow();
    await db.projectEnvironment.update({ where: { projectId: 42 }, data: { ciphertexts: { Example_X: ciphertext } } });
    await expect(environment.read(42)).rejects.toThrow();
  });

  it("uses actual project membership and write authorization, lists names alone, and handles replace and delete", async () => {
    const environment = createProjectEnvironment(db, key);
    const store = new InMemoryStore();
    const config = loadConfig({
      PUBLIC_BASE_URL: origin, GITLAB_URL: "https://gitlab.example.invalid", GITLAB_FE_PR_TOKEN: "synthetic-bot",
      GITLAB_OAUTH_CLIENT_ID: "synthetic-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-secret",
      GITLAB_USER_TOKEN_ENCRYPTION_KEY: key.toString("base64"),
    });
    const userAuth = new GitLabUserAuth(config, store);
    const owner: AuthenticatedGitLabUser = { id: 7, username: "maintainer", accessToken: "synthetic-oauth-token",
      scopes: ["api", "write_repository"], accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    let user: AuthenticatedGitLabUser | undefined = owner;
    let accessLevel = 40;
    vi.spyOn(userAuth, "authenticate").mockImplementation(async () => user);
    const membership = vi.spyOn(userAuth, "projectAccessLevel")
      .mockImplementation(async (_user, id) => id === 42 ? accessLevel : 30);
    const app = await createEnforceServerApp({
      config, store, userAuth, projectEnvironment: environment,
      runner: {} as DockerAgentRunner,
      queue: { enqueue: async () => {}, enqueueReportRetry: async () => {}, start() {}, close: async () => {} },
    });
    const root = "/api/projects/42/environment-variables";
    const name = root + "/TEST_PROJECT_KEY";
    const secret = randomUUID();
    const put = (condition?: "if-match" | "if-none-match", value: string = secret) => app.inject({
      method: "PUT", url: name, headers: { origin, ...(condition ? { [condition]: "*" } : {}) }, payload: { value },
    });
    try {
      user = undefined;
      expect((await app.inject(root)).statusCode).toBe(401);
      user = owner;
      accessLevel = 30;
      expect((await app.inject(root)).statusCode).toBe(403);
      expect((await put()).statusCode).toBe(403);
      accessLevel = 40;
      expect((await app.inject(root.replace("/42/", "/43/"))).statusCode).toBe(403);
      expect(membership).toHaveBeenCalledWith(owner, 43);
      expect((await app.inject({ method: "PUT", url: name, headers: { origin: "https://foreign.example.invalid" },
        payload: { value: secret } })).statusCode).toBe(403);
      user = { ...owner, scopes: ["read_api"] };
      expect((await put()).statusCode).toBe(403);
      user = owner;
      const malformed = await app.inject({ method: "PUT", url: name,
        headers: { origin, "content-type": "application/json" }, payload: secret });
      expect(malformed.statusCode).toBe(400);
      expect(malformed.body).not.toContain(secret);
      expect((await put("if-match")).statusCode).toBe(412);
      expect((await put("if-none-match")).statusCode).toBe(204);
      expect((await put("if-none-match")).statusCode).toBe(412);

      const initial = await environment.read(42);
      const list = await app.inject(root);
      expect(list.headers["cache-control"]).toBe("no-store");
      expect(list.json()).toEqual({ names: ["TEST_PROJECT_KEY"] });
      expect(list.body).not.toContain(secret);
      expect((await put("if-match", "")).statusCode).toBe(204);
      const changed = await environment.read(42);
      expect(changed?.revision).not.toBe(initial?.revision);
      expect(changed?.values).toEqual({ TEST_PROJECT_KEY: "" });
      for (const reserved of ["node_options", "lang", "LC_ALL", "LC_MESSAGES", "TERM", "NODE_VERSION", "YARN_VERSION"]) {
        expect((await app.inject({ method: "PUT", url: root + "/" + reserved, headers: { origin },
          payload: { value: "fixture" } })).statusCode).toBe(400);
      }
      expect((await app.inject({ method: "DELETE", url: name, headers: { origin } })).statusCode).toBe(204);
      expect((await app.inject({ method: "DELETE", url: name, headers: { origin } })).statusCode).toBe(204);
      expect((await app.inject(root)).json()).toEqual({ names: [] });
      expect(await environment.read(42)).toBeUndefined();
      const audit = await store.listAuditEvents({ projectId: 42 });
      expect(audit.map(entry => entry.detail)).toContain("project_environment_set");
      expect(JSON.stringify(audit)).not.toContain(secret);
    } finally { await app.close(); }
  });

  it("restricts project test egress and atomically audits only successful replacements", async () => {
    const store = new InMemoryStore();
    const config = loadConfig({
      AGENT_AUTH_MANAGER_USERS: "maintainer", PUBLIC_BASE_URL: origin, GITLAB_URL: "https://gitlab.example.invalid", GITLAB_FE_PR_TOKEN: "synthetic-bot",
      GITLAB_OAUTH_CLIENT_ID: "synthetic-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-secret",
      GITLAB_USER_TOKEN_ENCRYPTION_KEY: key.toString("base64"),
    });
    const userAuth = new GitLabUserAuth(config, store);
    const owner: AuthenticatedGitLabUser = { id: 7, username: "maintainer", accessToken: "synthetic-oauth-token",
      scopes: ["api", "write_repository"], accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    let user: AuthenticatedGitLabUser | undefined = owner;
    let accessLevel = 40;
    vi.spyOn(userAuth, "authenticate").mockImplementation(async () => user);
    vi.spyOn(userAuth, "projectAccessLevel")
      .mockImplementation(async (_user, id) => id === 42 ? accessLevel : 30);
    const app = await createEnforceServerApp({
      config, store, userAuth, projectTestEgressDb: db, testEgressReservedHosts: ["review.example.invalid"],
      testEgressProjectId: 42, testEgressCidrs: ["192.168.247.23/32"],
      runner: {} as DockerAgentRunner,
      queue: { enqueue: async () => {}, enqueueReportRetry: async () => {}, start() {}, close: async () => {} },
    });
    const root = "/api/projects/42/test-egress-origins";
    const other = root.replace("/42/", "/43/");
    const first = ["https://qa.example.invalid:31212"];
    const next = ["https://192.168.247.23:8443"];
    const put = (origins: string[], expectedOrigins: string[] = [], url = root) =>
      app.inject({ method: "PUT", url, headers: { origin }, payload: { origins, expectedOrigins } });
    try {
      user = undefined;
      expect((await app.inject(root)).statusCode).toBe(401);
      user = { ...owner, username: "member" };
      expect((await app.inject(root)).json()).toEqual({ origins: [], canWrite: false });
      expect((await put(first)).statusCode).toBe(403);
      user = { ...owner, scopes: ["read_api"] };
      expect((await put(first)).statusCode).toBe(403);
      user = owner;
      accessLevel = 30;
      expect((await put(first)).statusCode).toBe(403);
      accessLevel = 40;
      expect((await put(first, [], other)).statusCode).toBe(403);
      expect((await app.inject({ method: "PUT", url: root, headers: { origin: "https://foreign.example.invalid" },
        payload: { origins: first, expectedOrigins: [] } })).statusCode).toBe(403);
      for (const blocked of [origin, config.gitlabUrl, "https://review.example.invalid:8443", "https://192.168.247.24:8443"]) {
        const invalid = await put([blocked]);
        expect(invalid.statusCode).toBe(400);
        expect(invalid.body).not.toContain(blocked);
      }
      const adds = await Promise.all([put(first), put(first)]);
      expect(adds.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect((await app.inject(root)).json()).toEqual({ origins: first, canWrite: true });
      expect(await db.projectTestEgress.findUnique({ where: { projectId: 43 } })).toBeNull();
      vi.mocked(userAuth.projectAccessLevel).mockResolvedValueOnce(40);
      expect((await put(next, [], other)).statusCode).toBe(400);
      expect((await put(next, first)).json()).toEqual({ origins: next, canWrite: true });
      expect((await put([], first)).statusCode).toBe(409);
      expect((await put([], next)).statusCode).toBe(200);
      expect((await put(first, next)).statusCode).toBe(409);
      expect((await app.inject(root)).json()).toEqual({ origins: [], canWrite: true });
      const events = await db.auditEvent.findMany({ where: { projectId: 42 } });
      expect(events).toHaveLength(3);
      expect(events).toContainEqual(expect.objectContaining({
        detail: "project_test_egress_clear", actorJson: expect.objectContaining({ gitlabUserId: 7 }),
      }));
      expect(JSON.stringify(events)).not.toContain(first[0]);
      expect(JSON.stringify(events)).not.toContain(owner.accessToken);

      const defaults = await createEnforceServerApp({
        config, store, userAuth, projectTestEgressDb: db, testEgressProjectId: 42,
        runner: {} as DockerAgentRunner,
        queue: { enqueue: async () => {}, enqueueReportRetry: async () => {}, start() {}, close: async () => {} },
      });
      try {
        const exact = ["https://172.16.246.71:31212", "http://93.184.216.34:8080"];
        const save = (origins: string[], expectedOrigins: string[], url = root) =>
          defaults.inject({ method: "PUT", url, headers: { origin }, payload: { origins, expectedOrigins } });
        vi.mocked(userAuth.projectAccessLevel).mockResolvedValueOnce(40);
        expect((await save(exact, [], other)).statusCode).toBe(400);
        expect((await save(["http://127.0.0.1"], [])).statusCode).toBe(400);
        expect((await save(exact, [])).statusCode).toBe(200);
        expect((await defaults.inject(root)).json()).toEqual({ origins: exact, canWrite: true });
        expect((await save([], exact)).statusCode).toBe(200);
      } finally { await defaults.close(); }

      const old = ["https://192.168.247.24", "https://192.168.247.25", "https://192.168.247.26"];
      await db.projectTestEgress.create({ data: { projectId: 42, origins: old } });
      expect((await put([old[2], old[0]], old)).statusCode).toBe(400);
      expect((await put([old[0], old[0]], old)).statusCode).toBe(400);
      expect((await put([old[0], old[1] + ":8443"], old)).statusCode).toBe(400);
      expect((await put(old.slice(1), old)).statusCode).toBe(200);
      expect((await put(old.slice(0, 1), old)).statusCode).toBe(409);
      expect((await put(old.slice(2), old.slice(1))).statusCode).toBe(200);
      expect((await put([], old.slice(2))).statusCode).toBe(200);
    } finally { await app.close(); }
  });
});
