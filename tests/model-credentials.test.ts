// The model credential port (apps/server/src/model-credentials.ts; consolidation-plan-2026-11「P2 的 MR 拆分」P2-1):
// which credential a project's embeddings run with, moved verbatim from the profile module's embedding-client.ts.
// Pins the selection order (setting → the credential the project's latest review ran with → bindings, project
// before group before system), the reasons, that no credential material leaves the port, and that a module reading
// the port through modelCredentialsOf gets a clear error when a hand-built ModulePorts lacks it.
import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { encryptCustomProviderSecret } from "../apps/server/src/custom-provider.ts";
import { modelCredentialPort, selectEmbeddingCredential } from "../apps/server/src/model-credentials.ts";
import { modelCredentialsOf } from "../apps/server/src/module-port-access.ts";
import { createModulePorts } from "../apps/server/src/module-ports.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { encrypt } from "../apps/server/src/token-cipher.ts";

const KEY = randomBytes(32);
const PROJECT = 7;
const SECRET_API_KEY = "sk-secret-in-material";
const SECRET_TOKEN = "gho_secret_in_material";

async function gateway(store: InMemoryStore, id: string, label = id) {
  return store.createCredential({
    id,
    method: "openai_chat",
    label,
    ownerGitlabUserId: 42,
    ownerUsername: "alice",
    encryptedMaterial: encryptCustomProviderSecret({ baseUrl: "https://llm.example.com/v1", apiKey: SECRET_API_KEY }, KEY),
  });
}

async function copilot(store: InMemoryStore, id: string) {
  return store.createCredential({
    id,
    method: "copilot",
    label: id,
    ownerGitlabUserId: 42,
    ownerUsername: "alice",
    encryptedMaterial: Buffer.from(encrypt(SECRET_TOKEN, KEY), "utf8"),
  });
}

async function nativeLogin(store: InMemoryStore, id: string) {
  return store.createCredential({ id, agent: "codex", method: "apikey", label: id, ownerGitlabUserId: 42, ownerUsername: "alice", storageDir: "/x" });
}

/** A review of the project in group `fe`, recorded as having run with `providerResolved`. */
async function review(store: InMemoryStore, providerResolved: Record<string, string>) {
  await store.tryCreateTask({
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: PROJECT, pathWithNamespace: "fe/app" },
    mergeRequest: { iid: 3, title: "t", sourceBranch: "f", targetBranch: "main" },
    agent: "codex",
    payload: { providerResolved },
  });
}

async function bind(store: InMemoryStore, credentialId: string, target: { targetKind: "project" | "group" | "system"; targetRef?: string }) {
  await store.createCredentialBinding({ credentialId, ...target, boundByUserId: 1 });
}

const select = (store: InMemoryStore, preferredId?: string) =>
  selectEmbeddingCredential({ store }, PROJECT, preferredId);

describe("selectEmbeddingCredential: the order of the three sources", () => {
  it("does not reuse a replaced binding through the latest review or automatic selection", async () => {
    const store = new InMemoryStore();
    await copilot(store, "old");
    await review(store, { actual: "copilot", credentialId: "old" });
    await store.createCredentialBinding({
      credentialId: "old", targetKind: "project", targetRef: String(PROJECT),
      boundByUserId: 42, runnerAgent: "codex", suspendedFor: ["codex"],
    });
    expect((await select(store)).credential).toBeUndefined();
  });

  it("takes the setting's credential first, over the latest review's and the bindings", async () => {
    const store = new InMemoryStore();
    await gateway(store, "cred-setting");
    await copilot(store, "cred-review");
    await gateway(store, "cred-bound");
    await review(store, { actual: "copilot", credentialId: "cred-review" });
    await bind(store, "cred-bound", { targetKind: "project", targetRef: String(PROJECT) });

    expect(await select(store, "cred-setting")).toEqual({
      credential: { kind: "gateway", credentialId: "cred-setting", label: "cred-setting", method: "openai_chat" },
    });
  });

  it("without a setting, prefers the latest review while it has a current grant", async () => {
    const store = new InMemoryStore();
    await copilot(store, "cred-review");
    await gateway(store, "cred-bound");
    await review(store, { actual: "copilot", credentialId: "cred-review" });
    await bind(store, "cred-bound", { targetKind: "project", targetRef: String(PROJECT) });
    const binding = await store.createCredentialBinding({ credentialId: "cred-review", targetKind: "system", boundByUserId: 42 });

    expect(await select(store)).toEqual({ credential: { kind: "copilot", credentialId: "cred-review", label: "cred-review" } });
    await store.deleteCredentialBinding(binding.id);
    expect(await select(store)).toMatchObject({ credential: { credentialId: "cred-bound" } });
  });

  it("uses live group grants after a transfer even with an older review, preserving a personal setting", async () => {
    const store = new InMemoryStore();
    await copilot(store, "previous");
    await copilot(store, "current");
    await copilot(store, "personal");
    await review(store, { actual: "copilot", credentialId: "previous" });
    await bind(store, "previous", { targetKind: "group", targetRef: "fe" });
    await bind(store, "current", { targetKind: "group", targetRef: "next" });
    const gitlab = { getProject: vi.fn(async () => ({ id: PROJECT, path_with_namespace: "next/app" })) };
    const port = modelCredentialPort({ store, gitlab });
    expect(await port.resolveEmbeddingCredential(PROJECT)).toMatchObject({ credential: { credentialId: "current" } });
    gitlab.getProject.mockResolvedValueOnce({ id: 8, path_with_namespace: "fe/app" });
    expect((await port.resolveEmbeddingCredential(PROJECT)).credential).toBeUndefined();
    gitlab.getProject.mockRejectedValueOnce(new Error("unavailable"));
    expect((await port.resolveEmbeddingCredential(PROJECT)).credential).toBeUndefined();
    expect(await port.resolveEmbeddingCredential(PROJECT, "personal")).toMatchObject({ credential: { credentialId: "personal" } });
    expect(gitlab.getProject).toHaveBeenCalledTimes(3);
  });

  it("no longer takes the deployment-level Copilot link a review ran on: the bindings decide (1.5 R2)", async () => {
    const store = new InMemoryStore();
    await gateway(store, "cred-bound");
    await review(store, { actual: "copilot" });
    await bind(store, "cred-bound", { targetKind: "system" });

    expect(await select(store)).toMatchObject({ credential: { kind: "gateway", credentialId: "cred-bound" } });
  });

  it("says the deployment-level link is no longer used when a review ran on it and nothing is bound (1.5 R2)", async () => {
    const store = new InMemoryStore();
    await review(store, { actual: "copilot" });

    expect(await select(store)).toEqual({
      reason: "本项目评审用的是部署级 Copilot 连接，它已不再用于 embedding；请在输出侧过滤里选择一个 Copilot 或 OpenAI 兼容网关凭证，或在项目 / group / 系统上绑定一个",
    });
  });

  it("when the review's credential cannot embed, goes to the bindings: project before group before system", async () => {
    const store = new InMemoryStore();
    await nativeLogin(store, "cred-native");
    await review(store, { actual: "codex", credentialId: "cred-native" });
    await gateway(store, "cred-system");
    await gateway(store, "cred-group");
    await gateway(store, "cred-project");
    await bind(store, "cred-system", { targetKind: "system" });
    await bind(store, "cred-group", { targetKind: "group", targetRef: "fe" });
    const gitlab = { getProject: async () => ({ id: PROJECT, path_with_namespace: "fe/app" }) };
    expect(await selectEmbeddingCredential({ store, gitlab }, PROJECT)).toMatchObject({ credential: { credentialId: "cred-group" } });

    await bind(store, "cred-project", { targetKind: "project", targetRef: String(PROJECT) });
    expect(await selectEmbeddingCredential({ store, gitlab }, PROJECT)).toMatchObject({ credential: { credentialId: "cred-project" } });
  });

  it("skips bound credentials that cannot embed", async () => {
    const store = new InMemoryStore();
    await nativeLogin(store, "cred-native");
    await gateway(store, "cred-system");
    await bind(store, "cred-native", { targetKind: "project", targetRef: String(PROJECT) });
    await bind(store, "cred-system", { targetKind: "system" });

    expect(await select(store)).toMatchObject({ credential: { credentialId: "cred-system" } });
  });
});

describe("selectEmbeddingCredential: reasons, unchanged from embedding-client.ts", () => {
  it("names what is wrong with the setting's credential", async () => {
    const store = new InMemoryStore();
    await nativeLogin(store, "cred-native");
    expect(await select(store, "gone")).toEqual({ reason: "设置里的 embedding 凭证已被删除" });
    expect(await select(store, "cred-native")).toEqual({ reason: "凭证 cred-native 不能用于 embedding：Claude / Codex 等原生登录不提供 embeddings 接口" });
  });

  it("says why nothing qualifies, depending on whether the project's reviews recorded a credential", async () => {
    expect(await select(new InMemoryStore())).toEqual({
      reason: "没有可用于 embedding 的凭证，请在输出侧过滤里选择一个 Copilot 或 OpenAI 兼容网关凭证",
    });
    const store = new InMemoryStore();
    await nativeLogin(store, "cred-native");
    await review(store, { actual: "codex", credentialId: "cred-native" });
    expect(await select(store)).toEqual({
      reason: "本项目评审用的凭证不支持 embedding（只支持 Copilot 与 OpenAI 兼容网关），请在输出侧过滤里另选一个",
    });
  });

  it("gives identifiers and labels only, never the credential material", async () => {
    const store = new InMemoryStore();
    await gateway(store, "cred-gateway", "llm-gateway");
    await copilot(store, "cred-copilot");
    for (const result of [await select(store, "cred-gateway"), await select(store, "cred-copilot"), await select(store, "gone")]) {
      const text = JSON.stringify(result);
      expect(text).not.toContain(SECRET_API_KEY);
      expect(text).not.toContain(SECRET_TOKEN);
      expect(text).not.toContain("encryptedMaterial");
    }
  });
});

describe("the model credential port", () => {
  it("is part of every createModulePorts and selects through the same rules", async () => {
    const store = new InMemoryStore();
    await gateway(store, "cred-setting");
    const ports = createModulePorts({
      store,
      config: loadConfig({}),
      userAuth: { projectAccessLevel: async () => 30 },
      enqueue: async () => undefined,
      log: () => undefined,
    });
    expect(await modelCredentialsOf(ports).resolveEmbeddingCredential(PROJECT, "cred-setting")).toMatchObject({ credential: { credentialId: "cred-setting" } });
    expect(await modelCredentialPort({ store }).resolveEmbeddingCredential(PROJECT)).toMatchObject({ reason: expect.stringContaining("没有可用于 embedding") });
  });

  it("is read through modelCredentialsOf, which says so when a hand-built ModulePorts lacks it", () => {
    expect(() => modelCredentialsOf({} as ModulePorts)).toThrow("模型凭证端口：平台没有提供 modelCredentials");
  });
});
