import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";

import { PROFILE_OUTPUT_FILTER_RESULT_KEY, type ProfileOutputFilterResult } from "../packages/shared/src/index.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerProjectProfileRoutes } from "../apps/server/src/modules/project-profile/http/project-profile.ts";
import { InMemoryProfileEmbeddingStore } from "../apps/server/src/store-profile-embeddings.ts";
import { outputFilterResultOf, ProfileOutputFilterService } from "../apps/server/src/modules/project-profile/output-filter.ts";
import { projectProfileScope } from "../apps/server/src/project-profile.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { modelCredentialPort } from "../apps/server/src/model-credentials.ts";

/** project-profile-design §2.2.8 / §2.2.10: the output filter's settings, stats and restore API. */

const MAINTAINER = 40;
const REPORTER = 20;

async function app(options: { store?: InMemoryStore; access?: number; embeddings?: InMemoryProfileEmbeddingStore;
  withService?: boolean; publish?: ReturnType<typeof vi.fn>; projectPath?: string } = {}) {
  const store = options.store ?? new InMemoryStore();
  const gitlab = { getProject: async () => ({ id: 7, path_with_namespace: options.projectPath ?? "fe/app" }) };
  const embeddings = options.embeddings ?? new InMemoryProfileEmbeddingStore();
  const copilot = {
    createEmbeddings: vi.fn(async (input: { input: readonly string[] }) => ({ data: input.input.map(() => [1, 0]), promptTokens: 1, model: "m" })),
    listEmbeddingModels: vi.fn(async () => ({ models: [{ id: "text-embedding-3-small" }], fetchedAt: "" })),
  };
  const service = options.withService === false ? undefined : new ProfileOutputFilterService({
    store,
    embeddings,
    gitlabUrl: "https://gitlab.example",
    // The platform's model credential port (P2-2), holding the Copilot link the embedding calls use (1.6 C5b).
    ports: () => ({ modelCredentials: modelCredentialPort({ store, copilot, gitlab }) }),
  });
  const publish = options.publish ?? vi.fn(async () => ({ noteUrl: "https://gitlab.example/fe/app/-/merge_requests/482#note_9" }));
  const fastify: FastifyInstance = Fastify();
  fastify.addHook("preHandler", async (request) => {
    setOauthUser(request, { id: 42, username: "alice", name: "Alice", accessToken: "t", scopes: ["api"] } as AuthenticatedGitLabUser);
  });
  registerProjectProfileRoutes(fastify, {
    store,
    gitlab,
    config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: [], defaultAgent: "codex" },
    userAuth: { enabled: true, projectAccessLevel: vi.fn(async () => options.access ?? MAINTAINER) } as never,
    ...(service ? { outputFilter: service } : {}),
    reporter: { publishRestoredFinding: publish as never },
  });
  await fastify.ready();
  return { fastify, store, embeddings, publish, copilot };
}

let reviewSeq = 0;
async function reviewWithFiltered(store: InMemoryStore, result: Partial<ProfileOutputFilterResult> = {}) {
  const { task } = await store.tryCreateTask({
    // One task per call: without it the store dedupes the second review of the MR onto the first.
    dedupeSuffix: `review-${(reviewSeq += 1)}`,
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 7, pathWithNamespace: "fe/app" },
    mergeRequest: { iid: 482, title: "feat", sourceBranch: "f", targetBranch: "main" },
    agent: "codex",
    payload: {
      providerResolved: { actual: "copilot" },
      [PROFILE_OUTPUT_FILTER_RESULT_KEY]: {
        at: new Date().toISOString(),
        model: "text-embedding-3-small",
        threshold: 0.85,
        checked: 2,
        filteredFindings: [{
          index: 1, title: "建议补一条日志", body: "catch 之后补日志", path: "src/a.ts", line: 40, category: "correctness", severity: "low", similarity: 0.91,
          sample: { kind: "rejected_finding", id: "o-log", text: "这里 catch 之后建议补一条日志", label: "!471" },
        }],
        ...result,
      } satisfies ProfileOutputFilterResult,
    },
  });
  return task;
}

describe("output filter settings", () => {
  it("validates the threshold range", async () => {
    const { fastify } = await app();
    for (const value of [0.7, 0.98, "0.9"]) {
      const response = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { outputFilterThreshold: value } });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toContain("0.75–0.97");
    }
    const ok = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { outputFilterThreshold: 0.9 } });
    expect(ok.json()).toMatchObject({ outputFilterThreshold: 0.9, outputFilterEnabled: false });
  });

  it("refuses to turn the filter on without pgvector (409 with the reason)", async () => {
    const { fastify, store } = await app({ embeddings: new InMemoryProfileEmbeddingStore("extension_missing") });
    const response = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { outputFilterEnabled: true } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "pgvector_missing", error: "数据库未安装 pgvector 扩展，无法开启输出侧过滤" });
    expect((await store.getProfileSettings(projectProfileScope(7))).outputFilterEnabled).toBe(false);
  });

  it("refuses to turn the filter on without a usable embedding credential", async () => {
    const { fastify } = await app();
    const response = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { outputFilterEnabled: true } });
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe("embedding_credential_unavailable");
  });

  it("refuses with the deployment-level reason when the reviews ran on that link and nothing is bound (1.5 R2)", async () => {
    const store = new InMemoryStore();
    await reviewWithFiltered(store);
    const { fastify } = await app({ store });
    const response = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { outputFilterEnabled: true } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "embedding_credential_unavailable", error: expect.stringContaining("本项目评审用的是部署级 Copilot 连接，它已不再用于 embedding") });
  });

  it("turns it on once a credential resolves, and audits the change", async () => {
    const store = new InMemoryStore();
    await reviewWithFiltered(store);
    // 1.5 R2: the deployment-level link a review ran on no longer counts; a system-bound Copilot credential does.
    await store.createCredential({ id: "cred-system-copilot", method: "copilot", label: "system-copilot", ownerGitlabUserId: 1, ownerUsername: "admin", encryptedMaterial: new Uint8Array([1]) });
    await store.createCredentialBinding({ credentialId: "cred-system-copilot", targetKind: "system", boundByUserId: 1 });
    const { fastify } = await app({ store });
    const response = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { outputFilterEnabled: true, embeddingModel: "text-embedding-3-large" } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ outputFilterEnabled: true, embeddingModel: "text-embedding-3-large" });
    const audits = await store.listAuditEvents({ projectId: 7, actions: ["profile_setting_update"] });
    expect(audits[0]?.result).toBe(JSON.stringify({ outputFilterEnabled: true, embeddingModel: "text-embedding-3-large" }));
    const cleared = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { embeddingModel: null } });
    expect(cleared.json().embeddingModel).toBeUndefined();
  });

  it("only lets a Maintainer pick a credential they can see", async () => {
    const store = new InMemoryStore();
    await store.createCredential({ id: "someone-elses", method: "copilot", label: "x", ownerGitlabUserId: 99, ownerUsername: "bob", encryptedMaterial: new Uint8Array([1]) });
    const { fastify } = await app({ store });
    const response = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { embeddingCredentialId: "someone-elses" } });
    expect(response.statusCode).toBe(403);
  });
});

describe("GET embedding-options (1.6 C5b: models through the model credential port)", () => {
  it("omits a former group's credential after transfer and rejects attempts to select it", async () => {
    const store = new InMemoryStore();
    const task = await reviewWithFiltered(store);
    await store.updateTask(task.id, { payload: { providerResolved: { actual: "copilot", credentialId: "previous" } } });
    for (const [id, targetRef] of [["previous", "fe"], ["current", "next"]] as const) {
      await store.createCredential({ id, method: "copilot", label: id, ownerGitlabUserId: 99,
        ownerUsername: "bob", encryptedMaterial: new Uint8Array([1]) });
      await store.createCredentialBinding({ credentialId: id, targetKind: "group", targetRef, boundByUserId: 99 });
    }
    const { fastify, copilot } = await app({ store, projectPath: "next/app" });
    const url = "/api/projects/7/profile/embedding-options";
    const listed = await fastify.inject({ method: "GET", url });
    expect(listed.json()).toMatchObject({ defaultCredentialId: "current", credentials: [{ id: "current", source: "group" }] });
    expect(listed.body).not.toContain("previous");
    const hidden = await fastify.inject({ method: "GET", url: `${url}?credentialId=previous` });
    expect(hidden.json().modelsError).toBe("你看不到这个凭证");
    expect(copilot.listEmbeddingModels).toHaveBeenCalledTimes(1);
    expect(copilot.listEmbeddingModels).toHaveBeenCalledWith("current");
    const select = (embeddingCredentialId: string) => fastify.inject({ method: "PUT",
      url: "/api/projects/7/profile/settings", payload: { embeddingCredentialId } });
    expect((await select("previous")).statusCode).toBe(403);
    expect((await select("current")).statusCode).toBe(200);
  });

  it("lists the models of a Maintainer's own Copilot credential through the port's Copilot link", async () => {
    const store = new InMemoryStore();
    await store.createCredential({ id: "alices", method: "copilot", label: "mine", ownerGitlabUserId: 42, ownerUsername: "alice", encryptedMaterial: new Uint8Array([1]) });
    const { fastify, copilot } = await app({ store });
    const response = await fastify.inject({ method: "GET", url: "/api/projects/7/profile/embedding-options?credentialId=alices" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ credentialId: "alices", models: [{ id: "text-embedding-3-small" }] });
    expect(response.json().modelsError).toBeUndefined();
    expect(copilot.listEmbeddingModels).toHaveBeenCalledWith("alices");
  });
});

describe("GET output-filter", () => {
  it("shows a Reporter the readiness, the 30-day figures, the samples and the latest failure", async () => {
    const store = new InMemoryStore();
    const embeddings = new InMemoryProfileEmbeddingStore();
    await embeddings.upsert({ projectId: 7, sourceKind: "rejected_finding", sourceId: "o-log", text: "这里 catch 之后建议补一条日志", pathScope: ["src/a.ts"], model: "text-embedding-3-small", embedding: [1, 0] });
    await reviewWithFiltered(store);
    await reviewWithFiltered(store, { filteredFindings: [], error: "embedding 网关超时（15000ms）" });
    const { fastify } = await app({ store, embeddings, access: REPORTER });

    const response = await fastify.inject({ method: "GET", url: "/api/projects/7/profile/output-filter" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      role: "reporter",
      readiness: "ready",
      enabled: false,
      threshold: 0.85,
      effectiveModel: "text-embedding-3-small",
      filtered30d: 1,
      restored30d: 0,
      overrideRate: 0,
      sampleCount: 1,
      samples: [{ kind: "rejected_finding", sourceId: "o-log", weight: 1, hits30d: 1 }],
      lastFailure: { message: "embedding 网关超时（15000ms）" },
    });
  });

  it("reports extension_missing so the console greys the switch out", async () => {
    const { fastify } = await app({ embeddings: new InMemoryProfileEmbeddingStore("extension_missing"), access: REPORTER });
    expect((await fastify.inject({ method: "GET", url: "/api/projects/7/profile/output-filter" })).json()).toMatchObject({ readiness: "extension_missing", samples: [] });
  });

  it("keeps the embedding options to Maintainers", async () => {
    const { fastify } = await app({ access: REPORTER });
    expect((await fastify.inject({ method: "GET", url: "/api/projects/7/profile/embedding-options" })).statusCode).toBe(403);
  });
});

describe("POST filtered/:taskId/:index/restore", () => {
  it("republishes the finding, halves the sample's weight, marks it overridden and audits — once", async () => {
    const store = new InMemoryStore();
    const embeddings = new InMemoryProfileEmbeddingStore();
    await embeddings.upsert({ projectId: 7, sourceKind: "rejected_finding", sourceId: "o-log", text: "x", pathScope: ["src/a.ts"], model: "text-embedding-3-small", embedding: [1, 0] });
    const task = await reviewWithFiltered(store);
    const { fastify, publish } = await app({ store, embeddings });

    const restored = await fastify.inject({ method: "POST", url: `/api/projects/7/profile/filtered/${task.id}/1/restore`, payload: {} });

    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ finding: { index: 1, overriddenBy: { username: "alice", noteUrl: "https://gitlab.example/fe/app/-/merge_requests/482#note_9" } }, sampleWeight: 0.5 });
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ id: task.id }), expect.objectContaining({ title: "建议补一条日志", path: "src/a.ts", line: 40 }), "alice");
    expect(outputFilterResultOf((await store.getTask(task.id))?.payload)?.filteredFindings[0]?.overriddenBy?.username).toBe("alice");
    expect((await embeddings.list(7))[0]?.weight).toBe(0.5);
    const audits = await store.listAuditEvents({ projectId: 7, actions: ["profile_filter_override"] });
    expect(audits).toEqual([expect.objectContaining({ result: `${task.id}#1` })]);

    const again = await fastify.inject({ method: "POST", url: `/api/projects/7/profile/filtered/${task.id}/1/restore`, payload: {} });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("already_restored");
    expect(publish).toHaveBeenCalledTimes(1);
    expect((await embeddings.list(7))[0]?.weight).toBe(0.5);
  });

  it("is Maintainer-only, 404s for another project's task or an unfiltered index, and leaves state alone when GitLab fails", async () => {
    const store = new InMemoryStore();
    const task = await reviewWithFiltered(store);
    const reporter = await app({ store, access: REPORTER });
    expect((await reporter.fastify.inject({ method: "POST", url: `/api/projects/7/profile/filtered/${task.id}/1/restore`, payload: {} })).statusCode).toBe(403);

    const { fastify } = await app({ store, publish: vi.fn(async () => { throw new Error("GitLab 503"); }) });
    expect((await fastify.inject({ method: "POST", url: `/api/projects/8/profile/filtered/${task.id}/1/restore`, payload: {} })).statusCode).toBe(404);
    expect((await fastify.inject({ method: "POST", url: `/api/projects/7/profile/filtered/${task.id}/0/restore`, payload: {} })).statusCode).toBe(404);
    const failed = await fastify.inject({ method: "POST", url: `/api/projects/7/profile/filtered/${task.id}/1/restore`, payload: {} });
    expect(failed.statusCode).toBe(502);
    expect(outputFilterResultOf((await store.getTask(task.id))?.payload)?.filteredFindings[0]?.overriddenBy).toBeUndefined();
  });
});

describe("task detail carries the filtered findings", () => {
  it("lists them on GET /api/tasks/:id so a review without a review view can be restored from the console", async () => {
    const { createEnforceServerApp } = await import("./helpers/enforce-app.ts");
    const store = new InMemoryStore();
    const task = await reviewWithFiltered(store);
    const config = {
      port: 8787, publicBaseUrl: "http://localhost:8787", gitlabUrl: "https://gitlab.example", gitlabToken: "token", botUsername: "labmate",
      agentGitUserName: "bot", agentGitUserEmail: "bot@example.com", ignoredUsers: [], mergeRequestReviewTrigger: "assignee", mrAutoFixEnabled: false,
      defaultAgent: "codex", runnerImage: "runner:latest", workspaceRoot: "/tmp/ci-agent", defaultBranch: "main",
    } as never;
    const queue = { enqueue: vi.fn(async () => undefined), enqueueReportRetry: vi.fn(async () => undefined), start: vi.fn(), close: vi.fn(async () => undefined) };
    const app = await createEnforceServerApp({ config, store, queue: queue as never, runner: {} as never });
    try {
      const response = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      expect(response.statusCode).toBe(200);
      // User auth is off here, so the caller counts as a Maintainer.
      expect(response.json().profileFiltered).toMatchObject({ taskId: task.id, projectId: 7, canRestore: true, findings: [{ index: 1, title: "建议补一条日志" }] });
    } finally {
      await app.close();
    }
  });
});
