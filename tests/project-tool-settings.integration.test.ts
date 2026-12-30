import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { GitLabUserAuth, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { createProjectTools, projectToolPolicy } from "../apps/server/src/project-tools.ts";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { createProjectToolCache } from "../apps/server/src/runtime/project-tool-cache.ts";
import { createProjectToolRuntime } from "../apps/server/src/runtime/project-tool-runtime.ts";
import { PrismaActorRunStore } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateReviewReceipts } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { PrismaClientConstructor } from "../apps/server/src/store-factory.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const sha = "b".repeat(40);
const ref = { projectId: 42, id: "pull", repositoryPrefix: "registry.example.invalid/team", dockerConfigDir: "/run/pull" };
const policy = projectToolPolicy({ CI_AGENT_PROJECT_TOOL_PULL_CREDENTIALS: JSON.stringify([ref]) });
const image = ref.repositoryPrefix + "/go:1";
const go = { name: "go", image, pullCredentialId: ref.id, prewarm: "install-tools", initialize: "make deps" };
const helm = { name: "helm", image: "helm:3" };
const lint = { valid: true, jobs: [{ name: "test" }], merged_yaml: "default:\n  image: " + image + "\ntest:\n  script: go test\n" };
const origin = "https://console.example.invalid";

integration("Project tool environments", () => {
  let db: InstanceType<PrismaClientConstructor>;
  beforeAll(async () => {
    const url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "project_tool_settings");
    await resetPrismaDatabase(url);
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    db = new PrismaClient({ datasources: { db: { url } } });
  }, 120_000);
  beforeEach(async () => { await truncateAllTables(db); });
  afterAll(async () => { await db?.$disconnect(); });

  it("persists a candidate without granting it, checks Maintainer access, and never projects credential paths", async () => {
    const gitlab = { getCiLint: vi.fn(async () => lint) };
    const projectTools = createProjectTools({ db, gitlab, policy });
    const first = await projectTools.forTask(42, sha);
    expect(first.environments).toEqual([]);
    expect(first.defaultEnvironment).toBeUndefined();
    const config = loadConfig({
      PUBLIC_BASE_URL: origin, GITLAB_URL: "https://gitlab.example.invalid", GITLAB_FE_PR_TOKEN: "synthetic-bot",
      GITLAB_OAUTH_CLIENT_ID: "synthetic-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-secret",
      GITLAB_USER_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const store = new InMemoryStore();
    const userAuth = new GitLabUserAuth(config, store);
    const owner: AuthenticatedGitLabUser = { id: 7, username: "maintainer", accessToken: "synthetic-token",
      scopes: ["api", "write_repository"], accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    let user: AuthenticatedGitLabUser | undefined;
    let level = 30;
    vi.spyOn(userAuth, "authenticate").mockImplementation(async () => user);
    vi.spyOn(userAuth, "projectAccessLevel").mockImplementation(async (_user, id) => id === 42 ? level : 30);
    const app = await createEnforceServerApp({
      config, store, userAuth, projectTools, runner: {} as DockerAgentRunner,
      queue: { enqueue: async () => {}, enqueueReportRetry: async () => {}, start() {}, close: async () => {} },
    });
    const url = "/api/projects/42/tool-environments";
    const put = () => app.inject({ method: "PUT", url, headers: { origin },
      payload: { revision: null, environments: [go, helm], defaultEnvironment: "helm", tools: { helm: "3" } } });
    try {
      expect((await app.inject(url)).statusCode).toBe(401);
      user = owner;
      expect((await app.inject(url)).statusCode).toBe(403);
      expect((await put()).statusCode).toBe(403);
      level = 40;
      user = { ...owner, scopes: ["read_api"] };
      expect((await app.inject(url)).json().canWrite).toBe(false);
      expect((await put()).statusCode).toBe(403);
      user = owner;
      const initial = await app.inject(url);
      expect(initial.headers["cache-control"]).toBe("no-store");
      expect(initial.json()).toMatchObject({ revision: null, commitSha: sha, canWrite: true,
        candidates: [{ image, jobs: ["test"], isDefault: true }], pullCredentials: [{ id: ref.id, repositoryPrefix: ref.repositoryPrefix }] });
      expect(initial.body).not.toContain(ref.dockerConfigDir);
      expect((await app.inject(url + "?commitSha=main")).statusCode).toBe(400);
      expect(gitlab.getCiLint).toHaveBeenCalledOnce();
      const other = "a".repeat(40);
      expect((await app.inject(url + "?commitSha=" + other)).json().commitSha).toBe(other);
      const writes = await Promise.all([put(), put()]);
      expect(writes.map(response => response.statusCode).sort()).toEqual([200, 409]);
      const saved = writes.find(response => response.statusCode === 200)!;
      expect(saved.json()).toMatchObject({ candidates: [], defaultEnvironment: "helm", tools: { helm: "3" } });
      expect(saved.body).not.toContain(ref.dockerConfigDir);
      expect((await projectTools.forTask(42, sha)).defaultEnvironment).toBe("helm");
      expect(await projectTools.resolvePullCredential(42, image, ref.id)).toEqual(ref);
      expect(await projectTools.resolvePullCredential(43, image, ref.id)).toBeUndefined();
      const audit = await db.auditEvent.findMany({ where: { projectId: 42 } });
      expect(audit).toHaveLength(1);
      expect(audit[0].detail).toContain("prewarmSha256");
      expect(audit[0].detail).not.toMatch(/install-tools|make deps|\/run\/pull/);
    } finally { await app.close(); }
  });

  it("recovers server-side settings and consumed commands only for the original review", async () => {
    const service = createProjectTools({ db, policy, gitlab: { getCiLint: async () => lint } });
    const owner = { username: "owner", gitlabUserId: 7, email: "owner@example.invalid" };
    expect(await service.save(42, { revision: null, environments: [go] }, owner)).toBe("saved");
    const store = new PrismaTaskStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const input = { trigger: "MR_ASSIGNED_REVIEW" as const, agent: "codex" as const, headSha: sha,
      project: { id: 42, pathWithNamespace: "sample/project" }, payload: { runnerSubstrateReview: true },
      mergeRequest: { iid: 7, sourceBranch: "topic", targetBranch: "main" } };
    const { id } = await store.createTask(input);
    const signal = new AbortController().signal;
    const run = vi.fn(async () => ({ stdout: "checked", stderr: "", exitCode: 0 }));
    const backend = {
      resolve: vi.fn(async () => ({ baseId: "fixture", digest: "sha256:" + "a".repeat(64) })),
      prepare: async () => ({ id: "fixture", bytes: 5 }), verify: async () => true, remove: vi.fn(),
      open: async () => ({ run, close: vi.fn() }),
    };
    const runtime = createProjectToolRuntime({ store, toolCache: createProjectToolCache(db, undefined),
      backend: () => backend, settings: service, warn: vi.fn() });
    const bind = async (taskId: string, runOwner: string) => {
      const task = await store.updateTask(taskId, { status: "RUNNING", runOwner, runClaimUntil: "2100-01-01T00:00:00.000Z" });
      const tools = runtime.forReview(task, runOwner, signal, () => []);
      const staged = await receipts.stagedInput(taskId, runOwner, taskId);
      await tools.prepare(staged?.projectToolSettings);
      if (!staged) expect(await receipts.stageInput(taskId, runOwner, taskId, {
        targetSha: sha, baseSha: "c".repeat(40), targetBranch: "main", projectToolSettings: tools.snapshot(),
        prompt: "Review", repositoryUrl: "https://git.example.test/sample/project.git",
      })).toBe(true);
      return tools.snapshot();
    };
    const command = { op: "run", env: "go", argv: ["make", "check"], files: [] };
    const nonce = randomUUID();
    try {
      const original = await bind(id, "first");
      expect(original?.defaultEnvironment).toBe("go");
      expect(JSON.stringify(original)).not.toContain(ref.dockerConfigDir);
      expect((await runtime.run(id, "first", "substrate", command, signal, nonce))?.exitCode).toBe(0);
      await runtime.close(id, "first");
      expect(await service.save(42, { revision: (await service.get(42)).revision, environments: [go, helm],
        defaultEnvironment: "helm" }, owner)).toBe("saved");
      expect(await bind(id, "replacement")).toEqual(original);
      expect(await runtime.run(id, "replacement", "substrate", command, signal, nonce)).toBeUndefined();
      expect(run).toHaveBeenCalledOnce();
      await runtime.close(id, "replacement");
      const runs = new PrismaActorRunStore(db);
      const actor = { atespace: "ci", name: "review", uid: randomUUID() };
      await runs.reserve({ actor, runId: id, taskId: id, targetSha: sha, planHash: "test", templateVersion: "test",
        actorTemplate: { atespace: "ci", name: "template" } });
      await runs.compareAndSet(id, 0, { state: "starting", actorUid: actor.uid });
      const discovery = await receipts.input(actor, id, () => false);
      expect(discovery?.supportsProjectTools).toBe(true);
      expect(discovery).not.toHaveProperty("projectToolSettings");
      const { payload } = await store.updateTask(id, { status: "COMPLETED" });
      expect(JSON.stringify([payload, discovery])).not.toMatch(/install-tools|make deps|pullCredentialId|\/run\/pull/);
      const retry = await store.createTask({ ...input, trigger: "SLASH_REVIEW", payload });
      expect((await bind(retry.id, "retry"))?.defaultEnvironment).toBe("helm");
      await runtime.close(retry.id, "retry");
      await bind(retry.id, "retry-owner");
      expect((await runtime.run(retry.id, "retry-owner", "substrate", command, signal, nonce))?.exitCode).toBe(0);
      expect(backend.resolve).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenCalledTimes(2);
    } finally { await runtime.stop(); }
  });

  it("enforces platform limits and revocation, and never uses stale CI defaults on a failed lookup", async () => {
    const gitlab = { getCiLint: vi.fn(async () => lint) };
    const service = createProjectTools({ db, gitlab, policy });
    const save = (input: object) => service.save(42, { revision: null, environments: [go], ...input },
      { username: "owner", gitlabUserId: 7, email: "owner@example.invalid" });
    for (const invalid of [
      { maxBytes: policy.maxBytes + 1 }, { idleDays: policy.maxIdleDays + 1 }, { maxBytes: 0 },
      { environments: [go, go] }, { defaultEnvironment: "other" }, { tools: { helm: "1;other" } },
      { environments: [{ ...go, image: "registry.example.invalid/team-other/go:1" }] },
      { environments: [{ ...go, dockerConfigDir: "/another" }] }, { environments: [{ ...go, prewarm: "界".repeat(6000) }] },
    ]) expect(await save(invalid)).toBe("invalid");
    expect(await save({ maxBytes: 9000, idleDays: 10 })).toBe("saved");
    expect(await service.forTask(42, sha)).toMatchObject({ defaultEnvironment: "go", maxBytes: 9000, idleDays: 10 });
    gitlab.getCiLint.mockRejectedValueOnce(new Error("private GitLab details"));
    const task = await service.forTask(42, "a".repeat(40));
    expect(task).toMatchObject({ environments: [go], candidates: [], discovery: "unavailable" });
    expect(task.defaultEnvironment).toBeUndefined();
    const current = await service.get(42);
    expect(current.commitSha).toBe(sha);
    gitlab.getCiLint.mockResolvedValueOnce({ ...lint, merged_yaml: "test:\n  script: make check" });
    expect(await service.get(42, "c".repeat(40))).toMatchObject({
      commitSha: "c".repeat(40), discovery: "available", candidates: [],
    });
    const restricted = createProjectTools({ db, gitlab, policy: projectToolPolicy({
      CI_AGENT_PROJECT_TOOL_MAX_BYTES: "5000", CI_AGENT_PROJECT_TOOL_MAX_IDLE_DAYS: "3",
    }) });
    expect(await restricted.get(42)).toMatchObject({ maxBytes: 5000, idleDays: 3, pullCredentials: [] });
    expect(await restricted.resolvePullCredential(42, image, ref.id)).toBeUndefined();
    expect(await save({ revision: current.revision, environments: [helm] })).toBe("saved");
    expect(await service.resolvePullCredential(42, image, ref.id)).toBeUndefined();
  });
});
