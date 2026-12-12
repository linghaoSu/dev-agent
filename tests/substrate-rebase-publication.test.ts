import { describe, expect, it, vi } from "vitest";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { payloadWithSubstrateReview } from "../apps/server/src/runner-route.ts";
import { withVerifiedSubstrateGitCandidate } from "../apps/server/src/runtime/substrate/git-candidate.ts";
import { publishSubstrateRebaseCandidate, readPublishedSubstrateRebase } from "../apps/server/src/runtime/substrate/rebase-publication.ts";

vi.mock("../apps/server/src/runtime/substrate/git-candidate.ts", () => ({
  withVerifiedSubstrateGitCandidate: vi.fn(async (candidate, _scope, prepare, consume) => {
    await prepare("/server-created/candidate.git");
    return consume({ workspacePath: "/server-created/candidate.git", candidateSha: candidate.candidateSha, candidateTree: candidate.candidateTree });
  }),
}));

const source = "a".repeat(40), target = "b".repeat(40), candidateSha = "c".repeat(40), candidateTree = "d".repeat(40);
const candidate = { candidateSha, candidateTree, bundleSha256: "e".repeat(64), bytes: Buffer.from("synthetic") };
const project = { id: 17, pathWithNamespace: "sample/project" };
const fixture = async () => {
  const store = new InMemoryStore();
  const pending = await store.createTask({
    trigger: "CI_REBASE", agent: "codex", project, headSha: source, generation: 2,
    mergeRequest: { iid: 23, sourceBranch: "feature", targetBranch: "main" },
    payload: payloadWithSubstrateReview({ ciRebase: { targetProjectId: project.id, targetHeadSha: target } }),
  });
  const task = await store.updateTask(pending.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00Z" });
  await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: 23, generation: 2,
    headSha: source, status: "OPEN", containerId: "", workspacePath: "" });
  const workspace = { prepareVerifiedRebaseReferences: vi.fn(async () => undefined),
    publishVerifiedRebase: vi.fn(async () => ({ headSha: candidateSha, alreadyPublished: false })) };
  const authorize = vi.fn(async (): Promise<{ username: string; token: string } | undefined> => ({ username: "oauth2", token: "synthetic-token" }));
  const readCurrentSource = vi.fn(async () => candidateSha).mockResolvedValueOnce(source);
  const publish = () => publishSubstrateRebaseCandidate(task, "owner", candidate,
    { store, workspace, authorize, readCurrentSource }, new AbortController().signal);
  return { publish, task, store, workspace, authorize, readCurrentSource };
};

describe("native rebase publication", () => {
  it("checks and stores frozen intent before using the existing authorized publisher, then reconciles replay", async () => {
    const { publish, task, store, workspace } = await fixture();
    workspace.publishVerifiedRebase.mockImplementationOnce(async () => {
      expect((await store.getTask(task.id))?.payload).toMatchObject({
        substrateRebasePublication: { generation: 2, sourceSha: source, targetSha: target, candidateSha, published: false },
      });
      return { headSha: candidateSha, alreadyPublished: false };
    });
    await publish();
    expect(withVerifiedSubstrateGitCandidate).toHaveBeenCalledWith(candidate,
      { kind: "rebase", sourceSha: source, targetSha: target }, expect.any(Function), expect.any(Function), expect.any(AbortSignal));
    expect(workspace.publishVerifiedRebase).toHaveBeenCalledWith(expect.objectContaining({
      sourceBranch: "feature", targetBranch: "main", sourceSha: source, targetSha: target, candidateSha, candidateTree,
      workspacePath: "/server-created/candidate.git", auth: { username: "oauth2", token: "synthetic-token" },
    }));
    await publish();
    expect(workspace.publishVerifiedRebase).toHaveBeenCalledTimes(1);
    expect((await store.getTask(task.id))?.payload).toMatchObject({ substrateRebasePublication: { published: true } });
    expect(readPublishedSubstrateRebase((await store.getTask(task.id))!)).toMatchObject({ candidateSha, published: true });
  });

  it("fails before publication after claim expiry, source movement or authorization loss", async () => {
    const expired = await fixture();
    await expired.store.updateTask(expired.task.id, { runClaimUntil: "2000-01-01T00:00:00Z" });
    await expect(expired.publish()).rejects.toThrow("live task claim");
    expect(expired.workspace.publishVerifiedRebase).not.toHaveBeenCalled();
    expect(expired.authorize).not.toHaveBeenCalled();

    const moved = await fixture();
    moved.readCurrentSource.mockReset().mockResolvedValue("f".repeat(40));
    await expect(moved.publish()).rejects.toThrow("source changed");
    expect(moved.workspace.prepareVerifiedRebaseReferences).not.toHaveBeenCalled();

    const denied = await fixture();
    denied.authorize.mockResolvedValue(undefined);
    await expect(denied.publish()).rejects.toThrow("GitLab authorization");
    expect(denied.workspace.publishVerifiedRebase).not.toHaveBeenCalled();
  });
});
