import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { planHash } from "../apps/server/src/plan-artifacts.ts";
import { payloadWithSubstrateReview } from "../apps/server/src/runner-route.ts";
import { publishSubstrateApprovedMrCandidate, readPublishedSubstrateApprovedMr } from "../apps/server/src/runtime/substrate/approved-mr-publication.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

vi.mock("../apps/server/src/runtime/substrate/git-candidate.ts", () => ({
  withVerifiedSubstrateGitCandidate: vi.fn(async (candidate, _scope, prepare, consume) => {
    await prepare("/verified/candidate.git");
    return consume({ workspacePath: "/verified/candidate.git", candidateTree: candidate.candidateTree });
  }),
}));

const baseSha = "a".repeat(40), commit = "b".repeat(40);
const candidate = { candidateSha: "c".repeat(40), candidateTree: "d".repeat(40), bundleSha256: "e".repeat(64), bytes: Buffer.from("fixture") };
const project = { id: 8, pathWithNamespace: "sample/project" };
const mr = { iid: 29, sourceBranch: "topic", targetBranch: "main" };
const approvalActor = { gitlabUserId: 37, username: "approver", name: "Approver", email: "approver@example.test" };

async function fixture<T>(run: (state: {
  publish(candidateToPublish?: typeof candidate): Promise<{ headSha: string }>;
  advance(sha: string): Promise<unknown>;
  makeUnconfirmed(): void;
  replaceApprovalDuringCommit(): void;
  create: ReturnType<typeof vi.fn>;
  push: ReturnType<typeof vi.fn>;
}) => Promise<T>, direct = false) {
  const root = await mkdtemp(join(tmpdir(), "native-approved-mr-pub-"));
  try {
    const store = new InMemoryStore();
    const plan = "# Approved fixture plan";
    const sourcePath = join(root, "plan.md");
    await writeFile(sourcePath, plan);
    const prior = await store.createTask({ project, mergeRequest: mr, agent: "codex", trigger: "MR_FIX_PLAN", headSha: baseSha, generation: 1, payload: {} });
    // A pending plan owns the MR and would make createTask return the conflicting plan.
    await store.updateTask(prior.id, { status: "COMPLETED" });
    const artifact = await store.createMergeRequestPlanArtifact({ taskId: prior.id, projectId: project.id, mergeRequestIid: mr.iid,
      headSha: baseSha, generation: 1, sourceBranch: mr.sourceBranch, targetBranch: mr.targetBranch, sourcePath, planHash: planHash(plan),
      sourceTokenHash: "fixture", publicSourceUrl: "https://example.test/source", plannotatorUrl: "https://example.test/annotation" });
    const task = direct ? await store.createTask({ project, mergeRequest: mr, agent: "codex", trigger: "SLASH_FIX",
      command: { kind: "fix", noPlan: true, instruction: "fix" }, triggerActor: approvalActor, approvalActor,
      headSha: baseSha, generation: 1, payload: payloadWithSubstrateReview({ noPlan: { headSha: baseSha, generation: 1, noteId: "50" } }) })
      : await store.createTask({ project, mergeRequest: mr, agent: "codex", trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
      headSha: baseSha, generation: 1, approvalActor,
      payload: payloadWithSubstrateReview({ approvedPlan: { artifactId: artifact.id, planHash: artifact.planHash, approvalNoteId: "42" } }) });
    expect(task.trigger).toBe(direct ? "SLASH_FIX" : "MR_FIX_PLAN_APPROVED_IMPLEMENTATION");
    if (!direct) await store.approveMergeRequestPlanArtifact({ artifactId: artifact.id, implementationTaskId: task.id,
      approvalActor, approvedByUsername: approvalActor.username, approvalNoteId: "42" });
    await store.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00Z" });
    let remote = baseSha;
    const advance = async (headSha: string) => {
      remote = headSha;
      return store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mr.iid, headSha,
        generation: 1, status: "OPEN", containerId: "", workspacePath: "" });
    };
    await advance(baseSha);
    let unconfirmed = false, replaceApproval = false;
    const create = vi.fn(async () => {
      if (replaceApproval) await store.updateTask(task.id, { payload: payloadWithSubstrateReview({
        approvedPlan: { artifactId: artifact.id, planHash: artifact.planHash, approvalNoteId: "43" },
      }) });
      return { headSha: commit };
    });
    const push = vi.fn(async () => {
      await advance(commit);
      if (unconfirmed) throw new Error("upstream response lost");
      return { headSha: commit };
    });
    const publish = (candidateToPublish = candidate) => publishSubstrateApprovedMrCandidate(task, "owner", candidateToPublish, {
      store, workspace: { prepareVerifiedImplementationReference: vi.fn(async () => undefined),
        createVerifiedImplementationCommit: create, publishVerifiedImplementationCommit: push },
      authorize: async () => ({ username: "oauth2", token: "fixture-write-auth", name: approvalActor.name, email: approvalActor.email }),
      readSource: async () => remote,
    }, new AbortController().signal);
    return await run({ publish, advance, makeUnconfirmed: () => { unconfirmed = true; },
      replaceApprovalDuringCommit: () => { replaceApproval = true; }, create, push });
  } finally { await rm(root, { recursive: true, force: true }); }
}

describe("native approved MR publication", () => {
  it("publishes the approved tree as the approving user and confirms without pushing twice after a lost response", async () => {
    await fixture(async ({ publish, makeUnconfirmed, create, push }) => {
      makeUnconfirmed();
      await expect(publish()).rejects.toThrow("pending GitLab reconciliation");
      await expect(publish()).resolves.toEqual({ headSha: commit });
      expect(create).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ candidateTree: candidate.candidateTree,
        baseSha, identity: expect.objectContaining({ name: "Approver", email: "approver@example.test" }) }));
      expect(push).toHaveBeenCalledOnce();
      expect(push).toHaveBeenCalledWith(expect.objectContaining({ project, sourceBranch: "topic", baseSha, headSha: commit }));
      await expect(publish({ ...candidate, candidateTree: "0".repeat(40) })).rejects.toThrow("publication intent");
      expect(readPublishedSubstrateApprovedMr({ payload: { substrateApprovedMrPublication: { published: true,
        headSha: commit, baseSha, sourceBranch: "topic", approvalNoteId: "42", approverUserId: 37 } },
        headSha: baseSha, generation: 1, mergeRequest: mr } as Parameters<typeof readPublishedSubstrateApprovedMr>[0])).toBeUndefined();
    });
  });

  it("does not push a candidate after authorization changes during commit construction", async () => {
    await fixture(async ({ publish, replaceApprovalDuringCommit, create, push }) => {
      replaceApprovalDuringCommit();
      await expect(publish()).rejects.toThrow("authorization bound to the candidate");
      expect(create).toHaveBeenCalledOnce();
      expect(push).not.toHaveBeenCalled();
    });
  });

  it("cannot write against a newer branch or superseded approval", async () => {
    await fixture(async ({ publish, advance, create, push }) => {
      await advance("f".repeat(40));
      await expect(publish()).rejects.toThrow("original merge request");
      expect(create).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
    });
  });
});

it("reconciles a direct fix using its GitLab command without an approved artifact", async () => {
  await fixture(async ({ publish, push, makeUnconfirmed }) => {
    makeUnconfirmed();
    await expect(publish()).rejects.toThrow("pending GitLab reconciliation");
    await expect(publish()).resolves.toEqual({ headSha: commit });
    expect(push).toHaveBeenCalledTimes(1);
  }, true);
});
