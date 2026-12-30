import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { planHash } from "../apps/server/src/plan-artifacts.ts";
import { payloadWithSubstrateReview } from "../apps/server/src/runner-route.ts";
import { publishSubstrateApprovedIssueDraft } from "../apps/server/src/runtime/substrate/approved-issue-publication.ts";
import { SubstratePublicationPending } from "../apps/server/src/runtime/substrate/publication-pending.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

vi.mock("../apps/server/src/runtime/substrate/git-candidate.ts", () => ({
  withVerifiedSubstrateGitCandidate: vi.fn(async (candidate, _scope, prepare, consume) => {
    await prepare("/verified/candidate.git");
    return consume({ workspacePath: "/verified/candidate.git", candidateTree: candidate.candidateTree });
  }),
}));

const baseSha = "a".repeat(40), commit = "b".repeat(40);
const candidate = { candidateSha: "c".repeat(40), candidateTree: "d".repeat(40), bundleSha256: "e".repeat(64), bytes: Buffer.from("fixture") };
const project = { id: 8, pathWithNamespace: "sample/project", defaultBranch: "main" };
const issue = { iid: 29, title: "Fixture issue" };
const actor = { gitlabUserId: 37, username: "approver", name: "Approver", email: "approver@example.test" };
const draft = { iid: 91, webUrl: "https://example.test/draft" };

async function fixture<T>(run: (state: {
  publish(): Promise<typeof draft>;
  advance(): void;
  unconfirmed(): void;
  hideAcceptedPush(): void;
  replaceApprovalDuringCommit(): void;
  repinTask(): Promise<unknown>;
  readArtifact(): ReturnType<InMemoryStore["getIssuePlanArtifact"]>;
  push: ReturnType<typeof vi.fn>;
  createDraft: ReturnType<typeof vi.fn>;
  reviewers: ReturnType<typeof vi.fn>;
}) => Promise<T>, direct = false) {
  const root = await mkdtemp(join(tmpdir(), "native-approved-issue-pub-"));
  try {
    const store = new InMemoryStore();
    const plan = "# Approved Issue fixture plan";
    const sourcePath = join(root, "plan.md");
    await writeFile(sourcePath, plan);
    const prior = await store.createTask({ project, issue, agent: "codex", trigger: "ISSUE_ASSIGNED_PLAN", headSha: baseSha,
      payload: payloadWithSubstrateReview({ substrateIssueBranch: "main" }) });
    await store.updateTask(prior.id, { status: "COMPLETED" });
    const artifact = await store.createIssuePlanArtifact({ taskId: prior.id, projectId: project.id, issueIid: issue.iid,
      sourcePath, planHash: planHash(plan), sourceTokenHash: "fixture", publicSourceUrl: "https://example.test/plan",
      plannotatorUrl: "https://example.test/annotation" });
    const approvedPlan = { artifactId: artifact.id, planHash: artifact.planHash, approvalNoteId: "42" };
    const task = direct ? await store.createTask({ project, issue, agent: "codex", trigger: "ISSUE_PLANNED_IMPLEMENTATION",
      headSha: baseSha, triggerActor: actor, payload: payloadWithSubstrateReview({ substrateIssueBranch: "main",
        issueAutomation: { intent: "implementation", labels: ["priority/mid", "Copilot/Planned"] } }) })
      : await store.createTask({ project, issue, agent: "codex", trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      headSha: baseSha, approvalActor: actor,
      payload: payloadWithSubstrateReview({ substrateIssueBranch: "main", approvedPlan }) });
    if (!direct) await store.approveIssuePlanArtifact({ artifactId: artifact.id, implementationTaskId: task.id,
      approvalActor: actor, approvedByUsername: actor.username, approvalNoteId: "42" });
    await store.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00Z" });
    let target = baseSha, source: string | undefined, published: typeof draft | undefined;
    let fail = false, replaceApproval = false, staleReads = 0;
    const push = vi.fn(async () => {
      source = commit;
      if (staleReads) throw new Error("lost push response");
      return { headSha: commit };
    });
    const createDraft = vi.fn(async () => {
      published = draft;
      if (fail) throw new Error("connection lost after creation");
      return draft;
    });
    const reviewers = vi.fn(async () => [42]);
    const publish = async () => (await publishSubstrateApprovedIssueDraft(task.id, "owner", candidate, {
      name: actor.name, email: actor.email, username: "oauth2", token: "fixture-write-auth",
    }, {
      store, workspace: { prepareVerifiedImplementationReference: vi.fn(async () => undefined),
        createVerifiedImplementationCommit: vi.fn(async () => {
          if (replaceApproval) await store.updateTask(task.id, {
            payload: payloadWithSubstrateReview({ substrateIssueBranch: "main", approvedPlan: { ...approvedPlan, approvalNoteId: "43" } }),
          });
          return { headSha: commit };
        }), publishVerifiedIssueImplementationCommit: push },
      checkIssue: async () => undefined,
      readBranch: async (_task, branch) => {
        if (branch === "main") return target;
        if (source && staleReads > 0) { staleReads--; return; }
        return source;
      },
      findDraft: async () => published,
      createDraft, reviewers, annotationUrl: () => undefined,
    }, new AbortController().signal)) as typeof draft;
    return await run({ publish, advance: () => { target = "f".repeat(40); }, unconfirmed: () => { fail = true; },
      hideAcceptedPush: () => { staleReads = 2; },
      replaceApprovalDuringCommit: () => { replaceApproval = true; },
      repinTask: () => store.updateTask(task.id, { headSha: "f".repeat(40) }),
      readArtifact: () => store.getIssuePlanArtifact(artifact.id), push, createDraft, reviewers });
  } finally { await rm(root, { recursive: true, force: true }); }
}

describe("native approved Issue draft publication", () => {
  it("waits for the accepted branch to become visible without attempting a second push", async () => {
    await fixture(async ({ publish, hideAcceptedPush, push, createDraft }) => {
      hideAcceptedPush();
      await expect(publish()).rejects.toBeInstanceOf(SubstratePublicationPending);
      await expect(publish()).rejects.toBeInstanceOf(SubstratePublicationPending);
      expect(createDraft).not.toHaveBeenCalled();
      await expect(publish()).resolves.toEqual(draft);
      expect(push).toHaveBeenCalledOnce();
      expect(createDraft).toHaveBeenCalledOnce();
    });
  });

  it("creates a planned Draft once, then reconciles an interrupted response without a second push or create", async () => {
    await fixture(async ({ publish, unconfirmed, createDraft, push, reviewers, readArtifact }) => {
      unconfirmed();
      await expect(publish()).rejects.toBeInstanceOf(SubstratePublicationPending);
      await expect(publish()).resolves.toEqual(draft);
      expect(push).toHaveBeenCalledOnce();
      expect(createDraft).toHaveBeenCalledOnce();
      expect(reviewers).toHaveBeenCalledOnce();
      expect(createDraft).toHaveBeenCalledWith(expect.objectContaining({ sourceBranch: expect.stringMatching(/^ci-agent\/issue-29-task-/),
        targetBranch: "main", removeSourceBranch: true, reviewerIds: [42], description: expect.stringContaining("Closes #29") }));
      await expect(readArtifact()).resolves.toMatchObject({ draftMergeRequestIid: 91, draftMergeRequestWebUrl: draft.webUrl });
    });
  });

  it("refuses branch and Draft publication if approval changes during commit construction", async () => {
    await fixture(async ({ publish, replaceApprovalDuringCommit, push, createDraft }) => {
      replaceApprovalDuringCommit();
      await expect(publish()).rejects.toThrow("authorization bound to the candidate");
      expect(push).not.toHaveBeenCalled();
      expect(createDraft).not.toHaveBeenCalled();
    });
  });

  it("refuses a different implementation HEAD than the approved native plan checkout", async () => {
    await fixture(async ({ publish, repinTask, push, createDraft }) => {
      await repinTask();
      await expect(publish()).rejects.toThrow("outside its approved plan checkout");
      expect(push).not.toHaveBeenCalled();
      expect(createDraft).not.toHaveBeenCalled();
    });
  });

  it("refuses to publish from an advanced default branch", async () => {
    await fixture(async ({ publish, advance, push, createDraft }) => {
      advance();
      await expect(publish()).rejects.toThrow("default branch no longer matches");
      expect(push).not.toHaveBeenCalled();
      expect(createDraft).not.toHaveBeenCalled();
    });
  });
});

it("publishes the planned label implementation without recording an approval", async () => {
  await fixture(async ({ publish, push, createDraft, readArtifact }) => {
    await expect(publish()).resolves.toEqual(draft);
    await expect(publish()).resolves.toEqual(draft);
    expect(push).toHaveBeenCalledTimes(1);
    expect(createDraft).toHaveBeenCalledTimes(1);
    expect(createDraft).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringContaining("Trigger: `Copilot/Planned` label") }));
    expect((await readArtifact())?.draftMergeRequestIid).toBeFalsy();
  }, true);
});
