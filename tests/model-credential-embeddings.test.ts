// consolidation-plan-2026-11「1.6 的 MR 拆分」C5b: the output filter's embedding calls run through the model credential
// port, which alone holds the Copilot link and the key that decrypts a gateway's secret. Pins: the port gives what the
// kernel's calls give (same functions, same error texts, limits and timeouts), the two failure paths keep their texts, and
// the production assembly (createModulePorts → modelCredentialPort, createModuleOutputFilter) really hands the material
// over — the service itself no longer takes it.
import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import { encryptCustomProviderSecret } from "../apps/server/src/custom-provider.ts";
import { modelCredentialPort } from "../apps/server/src/model-credentials.ts";
import { embedTexts, EmbeddingUnavailableError, listEmbeddingModels } from "../apps/server/src/model-embeddings.ts";
import { createModulePorts } from "../apps/server/src/module-ports.ts";
import { createModuleOutputFilter } from "../apps/server/src/modules/index.ts";
import { InMemoryProfileEmbeddingStore } from "../apps/server/src/store-profile-embeddings.ts";
import { projectProfileScope } from "../apps/server/src/project-profile.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { encrypt } from "../apps/server/src/token-cipher.ts";

const KEY = randomBytes(32);
const copilotCredential = { kind: "copilot" as const, credentialId: "cred-copilot", label: "copilot" };
const gatewayCredential = { kind: "gateway" as const, credentialId: "cred-gateway", label: "gateway", method: "openai_chat" };

function fakeCopilot() {
  return {
    createEmbeddings: vi.fn(async (input: { input: readonly string[] }) => ({ data: input.input.map(() => [1, 0]), promptTokens: 3 * input.input.length, model: "m" })),
    listEmbeddingModels: vi.fn(async () => ({ models: [{ id: "text-embedding-3-small", name: "small" }], fetchedAt: "" })),
  };
}

async function storeWithGateway(baseUrl = "https://llm.example.com/v1") {
  const store = new InMemoryStore();
  await store.createCredential({
    id: "cred-gateway", method: "openai_chat", label: "gateway", ownerGitlabUserId: 42, ownerUsername: "alice",
    // A refused address is written around the create-time check, as an old or tampered row would be.
    encryptedMaterial: baseUrl.startsWith("https://")
      ? encryptCustomProviderSecret({ baseUrl, apiKey: "sk-test" }, KEY)
      : Buffer.from(encrypt(JSON.stringify({ baseUrl, apiKey: "sk-test" }), KEY), "utf8"),
  });
  return store;
}

function gatewayFetch() {
  return vi.fn(async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "bge-m3" }, { id: "gpt-4o" }] });
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ data: body.input.map((_text, index) => ({ index, embedding: [0.5, 0.5] })), usage: { prompt_tokens: body.input.length } });
  }) as unknown as typeof fetch;
}

describe("the model credential port's embedding calls (1.6 C5b)", () => {
  it("gives what the kernel's calls give, for a Copilot and a gateway credential", async () => {
    const store = await storeWithGateway();
    const copilot = fakeCopilot();
    const fetcher = gatewayFetch();
    const port = modelCredentialPort({ store, copilot, encryptionKey: KEY, fetch: fetcher });
    const deps = { store, copilot, encryptionKey: KEY, fetch: fetcher };
    const texts = Array.from({ length: 70 }, (_value, index) => `t${index}`);

    expect(await port.embed(copilotCredential, "m", texts)).toEqual(await embedTexts(deps, copilotCredential, "m", texts));
    expect(await port.embed(gatewayCredential, "bge-m3", ["a", "b"])).toEqual(await embedTexts(deps, gatewayCredential, "bge-m3", ["a", "b"]));
    expect(await port.listEmbeddingModels(copilotCredential)).toEqual(await listEmbeddingModels(deps, copilotCredential));
    expect(await port.listEmbeddingModels(gatewayCredential)).toEqual([{ id: "bge-m3" }]);
    // Batches of 64, as before.
    expect(copilot.createEmbeddings.mock.calls.map(([input]) => input.input.length)).toEqual([64, 6, 64, 6]);
    expect(copilot.createEmbeddings.mock.calls[0]![0]).toMatchObject({ credentialId: "cred-copilot", model: "m", timeoutMs: 15_000 });
  });

  it("says the deployment has no Copilot link, word for word, when the port was given none", async () => {
    const port = modelCredentialPort({ store: new InMemoryStore() });
    await expect(port.embed(copilotCredential, "m", ["a"])).rejects.toThrow(new EmbeddingUnavailableError("部署没有配置 Copilot 连接"));
    await expect(port.listEmbeddingModels(copilotCredential)).rejects.toThrow("部署没有配置 Copilot 连接");
  });

  it("says a gateway's secret cannot be decrypted, word for word, without the right key — and sends nothing", async () => {
    const store = await storeWithGateway();
    const fetcher = gatewayFetch();
    for (const encryptionKey of [undefined, randomBytes(32)]) {
      const port = modelCredentialPort({ store, ...(encryptionKey ? { encryptionKey } : {}), fetch: fetcher });
      await expect(port.embed(gatewayCredential, "m", ["a"])).rejects.toThrow(new EmbeddingUnavailableError("自定义 Provider 凭证无法解密"));
      await expect(port.listEmbeddingModels(gatewayCredential)).rejects.toThrow("自定义 Provider 凭证无法解密");
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("the production assembly hands the material to the port only (1.6 C5b)", () => {
  const config = { publicBaseUrl: "https://bot.example", gitlabUrl: "https://gitlab.example" } as AppConfig;
  const portsOf = (store: InMemoryStore, extra: { copilot?: ReturnType<typeof fakeCopilot>; encryptionKey?: Buffer }) => createModulePorts({
    store,
    config,
    userAuth: { projectAccessLevel: async () => "unavailable" } as never,
    enqueue: async () => undefined,
    ...extra,
    log: () => undefined,
  });

  it("gives createModulePorts' Copilot link to the output filter's embedding calls", async () => {
    const store = new InMemoryStore();
    await store.updateProfileSettings(projectProfileScope(7), { outputFilterEnabled: true, embeddingCredentialId: "cred-copilot" });
    await store.createCredential({ id: "cred-copilot", method: "copilot", label: "copilot", ownerGitlabUserId: 42, ownerUsername: "alice", encryptedMaterial: new Uint8Array([1]) });
    const embeddings = new InMemoryProfileEmbeddingStore();
    await embeddings.upsert({ projectId: 7, sourceKind: "rejected_finding", sourceId: "o", text: "x", pathScope: [], model: "text-embedding-3-small", embedding: [1, 0] });
    const copilot = fakeCopilot();
    const ports = portsOf(store, { copilot, encryptionKey: KEY });
    // The service no longer takes a Copilot link or a key: only the ports.
    const service = createModuleOutputFilter({ store, embeddings, ports: () => ports });
    const { task } = await store.tryCreateTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 7, pathWithNamespace: "fe/app" },
      mergeRequest: { iid: 1, title: "t", sourceBranch: "f", targetBranch: "main" },
      agent: "codex",
      payload: {},
    });
    await service.filterReview({ task, comments: [{ title: "x", body: "x", category: "style", severity: "low" }] });
    expect(copilot.createEmbeddings).toHaveBeenCalledTimes(1);
    expect(copilot.createEmbeddings.mock.calls[0]![0]).toMatchObject({ credentialId: "cred-copilot", input: [expect.any(String)] });
  });

  it("gives createModulePorts' key to the port: the same stored gateway decrypts with it and not without it", async () => {
    // A link-local address is refused after decryption and before any request, so no network is touched.
    const store = await storeWithGateway("http://169.254.169.254/v1");
    const keyed = portsOf(store, { encryptionKey: KEY });
    await expect(keyed.modelCredentials.embed(gatewayCredential, "m", ["a"])).rejects.toThrow("端点不能指向本机或链路本地地址");
    const keyless = portsOf(store, {});
    await expect(keyless.modelCredentials.embed(gatewayCredential, "m", ["a"])).rejects.toThrow("自定义 Provider 凭证无法解密");
  });
});
