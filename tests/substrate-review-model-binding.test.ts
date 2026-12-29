import { describe, expect, it, vi } from "vitest";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { authorizeSubstrateCodexModel } from "../apps/server/src/runtime/substrate/review-model-binding.ts";
import type { CodexModelState } from "../apps/server/src/runtime/substrate/review-receipt.ts";

const project = { id: 17, pathWithNamespace: "example/project" };
const actor = { atespace: "trial", name: "review-1", uid: "21bc855f-ca2a-4998-ab3f-5b1f999baed1" };
const token = "synthetic.actor.token";

async function scope(unavailable = false) {
  const store = new InMemoryStore();
  const credential = await store.createCredential({ method: "oauth", agent: "codex", label: "fixture",
    ownerGitlabUserId: 1, ownerUsername: "alice" });
  const original = { runId: "run-1", taskId: "task-1", model: "fixture-model", credentialId: credential.id,
    targetSha: "a".repeat(40), managerKey: "public-fixture", native: true, detached: false };
  let current: CodexModelState | undefined = original;
  const modelBinding = vi.fn(async () => current);
  const getAuthorization = vi.fn<Parameters<typeof authorizeSubstrateCodexModel>[0]["getAuthorization"]>(async (_credential, denied) => {
    if (unavailable) { denied?.("oauth_refresh_http_error"); return; }
    return { bearer: "synthetic-upstream" };
  });
  const recordUsage = vi.fn(async () => undefined);
  const verify = vi.fn(async (candidate: string) => candidate === token ? actor : undefined);
  const authorize = authorizeSubstrateCodexModel({
    project, verify,
    receipts: { codexModelState: modelBinding }, store, getAuthorization, recordUsage,
  });
  return { authorize, verify, credential, original, getAuthorization, modelBinding, recordUsage, update: (binding?: CodexModelState) => { current = binding; } };
}

describe("Substrate's server-held review model binding", () => {
  it("distinguishes refusal before and after finding a trusted task without any credential fields", async () => {
    const { authorize, update, original } = await scope(true);
    const denied = vi.fn();
    expect(await authorize("invalid", undefined, denied)).toBeUndefined();
    expect(await authorize(token, undefined, denied)).toBeUndefined();
    update();
    expect(await authorize(token, undefined, denied)).toBeUndefined();
    update({ ...original, credentialId: "unavailable" });
    expect(await authorize(token, undefined, denied)).toBeUndefined();
    expect(denied.mock.calls).toEqual([
      ["actor_invalid", undefined], ["oauth_refresh_http_error", "task-1"],
      ["binding_unavailable", undefined], ["credential_unavailable", "task-1"],
    ]);
  });

  it("passes only the verified Actor and pinned project to the lookup", async () => {
    const { authorize, credential, getAuthorization, modelBinding } = await scope();
    expect(await authorize("synthetic.other.token")).toBeUndefined();
    expect(modelBinding).not.toHaveBeenCalled();
    const authorized = await authorize(token);
    expect(authorized?.model).toBe("fixture-model");
    expect(authorized?.authorization.bearer).toBe("synthetic-upstream");
    expect(modelBinding).toHaveBeenCalledWith(actor, project);
    expect(getAuthorization).toHaveBeenCalledWith(credential);
  });

  it("revokes the stream claim at completion or if its immutable model choice changes", async () => {
    const { authorize, original, update } = await scope();
    const authorized = await authorize(token);
    expect(await authorized?.isActive()).toBe(true);
    update({ ...original, model: "rebound-model" });
    expect(await authorized?.isActive()).toBe(false);
    update(undefined);
    expect(await authorize(token)).toBeUndefined();
  });

  it("keeps terminal usage attached to the originally authorized task after revocation", async () => {
    const { authorize, original, recordUsage, update } = await scope();
    const authorized = await authorize(token);
    expect(authorized?.recordUsage).toBeDefined();
    expect(authorized?.taskId).toBe(original.taskId);
    update({ ...original, taskId: "other-task", credentialId: "other-credential" });
    expect(await authorized?.isActive()).toBe(false);
    const usage = { responseId: "resp_fixture", inputTokens: 19, outputTokens: 4, cachedInputTokens: 2, totalTokens: 23 };
    await authorized?.recordUsage?.(usage);
    expect(recordUsage).toHaveBeenCalledOnce();
    expect(recordUsage).toHaveBeenCalledWith({ taskId: original.taskId, runId: original.runId,
      model: original.model, credentialId: original.credentialId }, usage);
  });

  it("keeps usage on the original project and revokes access when the scope changes", async () => {
    const { authorize, original, recordUsage, update } = await scope();
    update({ ...original, project });
    const authorized = await authorize(token);
    update({ ...original, project: { ...project, pathWithNamespace: "example/other" } });
    expect(await authorized?.isActive()).toBe(false);
    const usage = { responseId: "resp_fixture", inputTokens: 19, outputTokens: 4, cachedInputTokens: 2, totalTokens: 23 };
    await authorized?.recordUsage?.(usage);
    expect(recordUsage).toHaveBeenCalledWith({ taskId: original.taskId, runId: original.runId,
      model: original.model, credentialId: original.credentialId, project }, usage);
  });

  it("rechecks the Actor after getting the upstream authorization", async () => {
    const { authorize, update, getAuthorization } = await scope();
    getAuthorization.mockImplementationOnce(async () => {
      update(undefined);
      return { bearer: "synthetic-upstream" };
    });
    expect(await authorize(token)).toBeUndefined();
  });
});

describe("Codex model admission during Worker handoff", () => {
  it("resolves OAuth only after reclaim and checks the token and frozen binding again", async () => {
    const { authorize, verify, original, modelBinding, getAuthorization } = await scope();
    modelBinding.mockResolvedValueOnce({ ...original, detached: true });
    const lease = await authorize(token);
    expect(lease?.model).toBe(original.model);
    expect(verify.mock.calls.length).toBeGreaterThan(1);
    expect(modelBinding.mock.invocationCallOrder[1]).toBeLessThan(getAuthorization.mock.invocationCallOrder[0]!);
    expect(getAuthorization).toHaveBeenCalledOnce();
  });

  it.each(["managerKey", "targetSha", "taskId", "credentialId", "runId", "model"] as const)(
    "does not follow a replacement %s", async field => {
      const { authorize, original, modelBinding, getAuthorization } = await scope();
      modelBinding.mockResolvedValueOnce({ ...original, detached: true }).mockResolvedValueOnce({ ...original, [field]: "replacement" });
      expect(await authorize(token)).toBeUndefined();
      expect(getAuthorization).not.toHaveBeenCalled();
    },
  );

  it("refuses an expired Actor JWT after waiting", async () => {
    const { authorize, verify, original, modelBinding, getAuthorization } = await scope();
    modelBinding.mockResolvedValueOnce({ ...original, detached: true });
    verify.mockResolvedValueOnce(actor).mockResolvedValueOnce(undefined);
    expect(await authorize(token)).toBeUndefined();
    expect(modelBinding).toHaveBeenCalledOnce();
    expect(getAuthorization).not.toHaveBeenCalled();
  });

  it("releases bounded waiters on timeout without issuing OAuth", async () => {
    const { authorize, original, update, getAuthorization } = await scope();
    update({ ...original, detached: true });
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      const pending = authorize(token);
      await vi.waitFor(() => expect(timeout).toHaveBeenCalledWith(15_000));
      deadline.abort();
      expect(await pending).toBeUndefined();
      expect(getAuthorization).not.toHaveBeenCalled();
    } finally { timeout.mockRestore(); }
  });

  it("caps concurrent waits, cancels on disconnect and admits live work immediately", async () => {
    const { authorize, original, update, getAuthorization } = await scope();
    update({ ...original, detached: true });
    const clients = Array.from({ length: 32 }, () => new AbortController());
    const pending = clients.map(client => authorize(token, client.signal));
    try {
      expect(await authorize(token)).toBeUndefined();
      expect(getAuthorization).not.toHaveBeenCalled();
      update(original);
      expect((await authorize(token))?.model).toBe(original.model);
    } finally {
      for (const client of clients) client.abort();
      expect((await Promise.all(pending)).every(value => !value)).toBe(true);
    }
    expect(getAuthorization).toHaveBeenCalledOnce();
  });
});
