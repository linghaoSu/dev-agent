import { describe, expect, it, vi } from "vitest";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { authorizeSubstrateCodexModel } from "../apps/server/src/runtime/substrate/review-model-binding.ts";
import type { SubstrateReviewModelBinding } from "../apps/server/src/runtime/substrate/review-receipt.ts";

const project = { id: 17, pathWithNamespace: "example/project" };
const actor = { atespace: "trial", name: "review-1", uid: "21bc855f-ca2a-4998-ab3f-5b1f999baed1" };
const token = "synthetic.actor.token";

async function scope() {
  const store = new InMemoryStore();
  const credential = await store.createCredential({ method: "oauth", agent: "codex", label: "fixture",
    ownerGitlabUserId: 1, ownerUsername: "alice" });
  const original = { runId: "run-1", taskId: "task-1", model: "fixture-model", credentialId: credential.id };
  let current: SubstrateReviewModelBinding | undefined = original;
  const modelBinding = vi.fn(async () => current);
  const getAuthorization = vi.fn(async () => ({ bearer: "synthetic-upstream" }));
  const recordUsage = vi.fn(async () => undefined);
  const authorize = authorizeSubstrateCodexModel({
    project, verify: async candidate => candidate === token ? actor : undefined,
    receipts: { modelBinding }, store, getAuthorization, recordUsage,
  });
  return { authorize, credential, original, getAuthorization, modelBinding, recordUsage, update: (binding?: SubstrateReviewModelBinding) => { current = binding; } };
}

describe("Substrate's server-held review model binding", () => {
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
    update({ ...original, taskId: "other-task" });
    expect(await authorized?.isActive()).toBe(false);
    const usage = { responseId: "resp_fixture", inputTokens: 19, outputTokens: 4, cachedInputTokens: 2, totalTokens: 23 };
    await authorized?.recordUsage?.(usage);
    expect(recordUsage).toHaveBeenCalledOnce();
    expect(recordUsage).toHaveBeenCalledWith({ taskId: original.taskId, model: original.model }, usage);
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
