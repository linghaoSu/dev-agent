import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { DEFAULT_PROFILE_EMBEDDING_MODEL, PROFILE_EMBEDDING_TOKEN_PHASE } from "../packages/shared/src/index.ts";
import { encryptCustomProviderSecret } from "../apps/server/src/custom-provider.ts";
import {
  recordEmbeddingUsage,
  resolveEmbeddingCredential,
  type EmbeddingClientDeps,
} from "../apps/server/src/modules/project-profile/embedding-client.ts";
// The calls themselves are the kernel's since 1.6 C5 (reached by the module through the model credential port, C5b).
import { embedTexts, EmbeddingUnavailableError, listEmbeddingModels } from "../apps/server/src/model-embeddings.ts";
import { modelCredentialPort } from "../apps/server/src/model-credentials.ts";
import { CopilotAuthManager } from "../apps/server/src/provider-auth.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { encrypt } from "../apps/server/src/token-cipher.ts";

/** project-profile-design §2.2.10 decision 1A: embeddings through the existing Copilot / gateway credentials. */

const KEY = randomBytes(32);

async function copilotCredential(store: InMemoryStore, id = "cred-copilot") {
  return store.createCredential({
    id,
    method: "copilot",
    label: "copilot-acme",
    ownerGitlabUserId: 42,
    ownerUsername: "alice",
    encryptedMaterial: Buffer.from(encrypt("gho_token", KEY), "utf8"),
  });
}

async function gatewayCredential(store: InMemoryStore, baseUrl = "https://llm.example.com/v1", id = "cred-gateway") {
  return store.createCredential({
    id,
    method: "openai_chat",
    label: "llm-gateway",
    ownerGitlabUserId: 42,
    ownerUsername: "alice",
    encryptedMaterial: encryptCustomProviderSecret({ baseUrl, apiKey: "sk-test" }, KEY),
  });
}

const embeddingResponse = (count: number, dims = 3) => Response.json({
  data: Array.from({ length: count }, (_value, index) => ({ index: count - 1 - index, embedding: Array.from({ length: dims }, (_v, d) => (count - 1 - index) + d / 10) })),
  usage: { prompt_tokens: 12 * count, total_tokens: 12 * count },
  model: "text-embedding-3-small",
});

describe("Copilot embeddings", () => {
  it("exchanges the bearer and posts to api.githubcopilot.com/embeddings with the editor headers, in input order", async () => {
    const store = new InMemoryStore();
    await copilotCredential(store);
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      calls.push({ url: href, ...(init ? { init } : {}) });
      if (href.endsWith("/copilot_internal/v2/token")) return Response.json({ token: "copilot-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 });
      if (href.endsWith("/embeddings")) return embeddingResponse(2);
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const copilot = new CopilotAuthManager({ dir: undefined, fetcher, store, encryptionKey: KEY });

    const result = await embedTexts({ store, copilot }, { kind: "copilot", credentialId: "cred-copilot", label: "copilot-acme" }, DEFAULT_PROFILE_EMBEDDING_MODEL, ["a", "b"]);

    const post = calls.find((call) => call.url === "https://api.githubcopilot.com/embeddings")!;
    expect(post.init?.method).toBe("POST");
    expect(post.init?.headers).toMatchObject({ authorization: "Bearer copilot-bearer", "copilot-integration-id": "vscode-chat" });
    expect(JSON.parse(String(post.init?.body))).toEqual({ model: "text-embedding-3-small", input: ["a", "b"] });
    // `data` came back reversed; the vectors follow the input.
    expect(result.vectors).toEqual([[0, 0.1, 0.2], [1, 1.1, 1.2]]);
    expect(result.promptTokens).toBe(24);
  });

  it("lists only the catalog's embedding models", async () => {
    const store = new InMemoryStore();
    await copilotCredential(store);
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith("/copilot_internal/v2/token")) return Response.json({ token: "b", expires_at: Math.floor(Date.now() / 1000) + 1800 });
      return Response.json({ data: [
        { id: "gpt-4.1", capabilities: { type: "chat" } },
        { id: "text-embedding-3-small", name: "Embedding V3 small", capabilities: { type: "embeddings" } },
        { id: "text-embedding-ada-002", capabilities: { type: "embeddings" } },
      ] });
    }) as unknown as typeof fetch;
    const copilot = new CopilotAuthManager({ dir: undefined, fetcher, store, encryptionKey: KEY });
    const models = await listEmbeddingModels({ store, copilot }, { kind: "copilot", credentialId: "cred-copilot", label: "x" });
    expect(models.map((model) => model.id)).toEqual(["text-embedding-3-small", "text-embedding-ada-002"]);
  });
});

describe("OpenAI-compatible gateway embeddings", () => {
  it("posts {baseUrl}/embeddings with the key, refusing redirects, in batches of 64", async () => {
    const store = new InMemoryStore();
    await gatewayCredential(store);
    const bodies: unknown[] = [];
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://llm.example.com/v1/embeddings");
      expect(init?.redirect).toBe("error");
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer sk-test");
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      bodies.push(body);
      return embeddingResponse(body.input.length, 2);
    }) as unknown as typeof fetch;
    const texts = Array.from({ length: 70 }, (_value, index) => `t${index}`);

    const result = await embedTexts({ store, encryptionKey: KEY, fetch: fetcher }, { kind: "gateway", credentialId: "cred-gateway", label: "llm-gateway", method: "openai_chat" }, "bge-m3", texts);

    expect(bodies.map((body) => (body as { input: string[] }).input.length)).toEqual([64, 6]);
    expect(result.vectors).toHaveLength(70);
  });

  it("turns a timeout into an error the filter lets through", async () => {
    const store = new InMemoryStore();
    await gatewayCredential(store);
    const fetcher = vi.fn(async () => {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    }) as unknown as typeof fetch;
    await expect(embedTexts({ store, encryptionKey: KEY, fetch: fetcher }, { kind: "gateway", credentialId: "cred-gateway", label: "g", method: "openai_chat" }, "m", ["a"], { timeoutMs: 50 }))
      .rejects.toThrow("embedding 网关超时（50ms）");
  });

  it("refuses a gateway stored with a link-local or loopback address without any request", async () => {
    const store = new InMemoryStore();
    await store.createCredential({
      id: "cred-metadata",
      method: "openai_chat",
      label: "metadata",
      ownerGitlabUserId: 42,
      ownerUsername: "alice",
      // Written around the create-time check, as an old or tampered row would be.
      encryptedMaterial: Buffer.from(encrypt(JSON.stringify({ baseUrl: "http://169.254.169.254/v1", apiKey: "k" }), KEY), "utf8"),
    });
    const fetcher = vi.fn() as unknown as typeof fetch;
    await expect(embedTexts({ store, encryptionKey: KEY, fetch: fetcher }, { kind: "gateway", credentialId: "cred-metadata", label: "m", method: "openai_chat" }, "m", ["a"]))
      .rejects.toBeInstanceOf(EmbeddingUnavailableError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects a response whose vectors do not match the input", async () => {
    const store = new InMemoryStore();
    await gatewayCredential(store);
    const fetcher = vi.fn(async () => Response.json({ data: [{ index: 0, embedding: [1, 2] }] })) as unknown as typeof fetch;
    await expect(embedTexts({ store, encryptionKey: KEY, fetch: fetcher }, { kind: "gateway", credentialId: "cred-gateway", label: "g", method: "openai_chat" }, "m", ["a", "b"]))
      .rejects.toThrow("条数不符");
  });
});

describe("resolveEmbeddingCredential", () => {
  // No Copilot manager here, as before: the platform's port (P2-2); the deployment-level link is never selected (1.5 R2).
  const deps = (store: InMemoryStore): Pick<EmbeddingClientDeps, "ports"> => ({
    ports: () => ({ modelCredentials: modelCredentialPort({ store }) }),
  });

  it("uses the setting's credential and explains why a native login cannot embed", async () => {
    const store = new InMemoryStore();
    await gatewayCredential(store);
    await store.createCredential({ id: "cred-codex", agent: "codex", method: "apikey", label: "codex-key", ownerGitlabUserId: 42, ownerUsername: "alice", storageDir: "/x" });
    expect(await resolveEmbeddingCredential(deps(store), 7, { embeddingCredentialId: "cred-gateway" }))
      .toEqual({ kind: "gateway", credentialId: "cred-gateway", label: "llm-gateway", method: "openai_chat" });
    await expect(resolveEmbeddingCredential(deps(store), 7, { embeddingCredentialId: "cred-codex" })).rejects.toThrow("原生登录不提供 embeddings 接口");
    await expect(resolveEmbeddingCredential(deps(store), 7, { embeddingCredentialId: "gone" })).rejects.toThrow("已被删除");
  });

  it("falls back to the still-bound credential the project's latest review ran with", async () => {
    const store = new InMemoryStore();
    await copilotCredential(store);
    await store.createCredentialBinding({ credentialId: "cred-copilot", targetKind: "project", targetRef: "7", boundByUserId: 42 });
    await store.tryCreateTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 7, pathWithNamespace: "fe/app" },
      mergeRequest: { iid: 3, title: "t", sourceBranch: "f", targetBranch: "main" },
      agent: "codex",
      payload: { providerResolved: { actual: "copilot", credentialId: "cred-copilot" } },
    });
    expect(await resolveEmbeddingCredential(deps(store), 7, {})).toMatchObject({ kind: "copilot", credentialId: "cred-copilot" });
  });

  it("says no credential qualifies when nothing is bound or used", async () => {
    await expect(resolveEmbeddingCredential(deps(new InMemoryStore()), 7, {})).rejects.toThrow("没有可用于 embedding 的凭证");
  });

  it("chooses through the platform's model credential port, and says so when the ports lack it (P2-2)", async () => {
    const resolve = vi.fn(async () => ({ credential: { kind: "gateway" as const, credentialId: "cred-x", label: "x", method: "openai_chat" } }));
    const unused = vi.fn(async () => { throw new Error("not called"); });
    expect(await resolveEmbeddingCredential({ ports: () => ({ modelCredentials: { resolveEmbeddingCredential: resolve, embed: unused, listEmbeddingModels: unused } }) }, 7, { embeddingCredentialId: "cred-x" }))
      .toEqual({ kind: "gateway", credentialId: "cred-x", label: "x", method: "openai_chat" });
    expect(resolve).toHaveBeenCalledWith(7, "cred-x");
    await expect(resolveEmbeddingCredential({ ports: () => ({}) as never }, 7, {})).rejects.toThrow("模型凭证端口：平台没有提供 modelCredentials");
  });
});

describe("recordEmbeddingUsage", () => {
  it("lands on the Token board as a TokenUsageEvent with phase profile_embedding", async () => {
    const store = new InMemoryStore();
    const { task } = await store.tryCreateTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 7, pathWithNamespace: "fe/app" },
      mergeRequest: { iid: 3, title: "t", sourceBranch: "f", targetBranch: "main" },
      agent: "codex",
      payload: {},
    });
    await recordEmbeddingUsage(store, task.id, { model: "text-embedding-3-small", promptTokens: 321, credentialId: "embedding-credential" });
    const events = (await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z")).filter((event) => event.taskId === task.id);
    expect(events).toEqual([expect.objectContaining({ phase: PROFILE_EMBEDDING_TOKEN_PHASE, model: "text-embedding-3-small", inputTokens: 321, totalTokens: 321 })]);
    const scoped = await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z", { credentialId: "embedding-credential" });
    expect(scoped).toMatchObject([{ taskId: task.id, totalTokens: 321 }]);
    expect((await store.getLogs(task.id)).map(log => log.message).join("")).not.toContain("embedding-credential");
    // The phase is reset after the frame.
    expect((await store.getLogs(task.id)).at(-1)?.message).toBe("[token-phase] -");
  });
});
