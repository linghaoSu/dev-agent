import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { planHash } from "../apps/server/src/plan-artifacts.ts";
import { loadSubstrateApprovedImplementation } from "../apps/server/src/runtime/substrate/approved-implementation.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { WorkspaceProvider } from "../apps/server/src/workspace.ts";

const exec = promisify(execFile);

const project = { id: 8, pathWithNamespace: "sample/project", defaultBranch: "main" };
const actor = { gitlabUserId: 35, username: "maintainer", name: "Maintainer", email: "maintainer@example.test" };
const headSha = "a".repeat(40);
const generation = 1;
const approvalNoteId = "321";
const markdown = "# Approved plan\n\nAdd a safe fixture.";
const runClaimUntil = "2100-01-01T00:00:00Z";

describe("native approved implementation source", () => {
  it.each(["merge-request", "issue"] as const)("loads the separately approved %s source under the original task claim", async kind => {
    const store = new InMemoryStore();
    const root = await mkdtemp(join(tmpdir(), "native-approved-plan-"));
    try {
      const sourcePath = join(root, "plan.md");
      await writeFile(sourcePath, markdown);
      const issue = { iid: 9, title: "Safe fixture" };
      const mergeRequest = { iid: 17, sourceBranch: "topic", targetBranch: "main" };
      const target = kind === "issue" ? { issue } : { mergeRequest, generation };
      const prior = await store.createTask({ trigger: kind === "issue" ? "ISSUE_ASSIGNED_PLAN" : "MR_FIX_PLAN",
        project, agent: "codex", headSha, payload: {}, ...target });
      const plan = { taskId: prior.id, projectId: project.id, planHash: planHash(markdown), sourcePath,
        sourceTokenHash: "synthetic", publicSourceUrl: "https://fixture.example.test/source", plannotatorUrl: "https://fixture.example.test/plan" };
      const artifact = kind === "issue" ? await store.createIssuePlanArtifact({ ...plan, issueIid: issue.iid })
        : await store.createMergeRequestPlanArtifact({ ...plan, mergeRequestIid: mergeRequest.iid,
          sourceBranch: "topic", targetBranch: "main", headSha, generation });
      const approvedPlan = { artifactId: artifact.id, planHash: plan.planHash, approvalNoteId };
      const implementation = await store.createTask({ project, agent: "codex", headSha, ...target, approvalActor: actor,
        trigger: kind === "issue" ? "ISSUE_PLAN_APPROVED_IMPLEMENTATION" : "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
        payload: { approvedPlan },
      });
      await store.updateTask(implementation.id, { status: "RUNNING", runOwner: "owner", runClaimUntil });
      if (kind === "merge-request") {
        await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid,
          status: "OPEN", generation, headSha, containerId: "", workspacePath: "" });
      }
      const load = (owner = "owner") => loadSubstrateApprovedImplementation(store, implementation.id, owner);
      await expect(load()).rejects.toThrow(/approved|does not match/i);
      const approval = { artifactId: artifact.id, approvalNoteId, approvedByUsername: actor.username,
        approvalActor: actor, implementationTaskId: implementation.id };
      if (kind === "issue") await store.approveIssuePlanArtifact(approval);
      else await store.approveMergeRequestPlanArtifact(approval);
      await expect(load()).resolves.toMatchObject({ kind, artifact: { approvalStatus: "APPROVED" }, markdown });
      if (kind === "issue") {
        const saved = await store.getIssuePlanArtifact(artifact.id);
        vi.spyOn(store, "getIssuePlanArtifact").mockResolvedValueOnce({ ...saved!, approvalActor: undefined });
      } else {
        const saved = await store.getMergeRequestPlanArtifact(artifact.id);
        vi.spyOn(store, "getMergeRequestPlanArtifact").mockResolvedValueOnce({ ...saved!, approvalActor: undefined });
      }
      await expect(load()).rejects.toThrow("approving GitLab user");
      await expect(load("previous-owner")).rejects.toThrow("current approved task claim");
      await store.updateTask(implementation.id, { payload: { approvedPlan: { ...approvedPlan, approvalNoteId: "322" } } });
      await expect(load()).rejects.toThrow("does not belong to the task");
      await store.updateTask(implementation.id, { payload: { approvedPlan }, runClaimUntil: "2000-01-01T00:00:00Z" });
      await expect(load()).rejects.toThrow("current approved task claim");
      await store.updateTask(implementation.id, { runClaimUntil });
      await store.updateTask(implementation.id, { approvalActor: { ...actor, gitlabUserId: 36 } });
      await expect(load()).rejects.toThrow("approving GitLab user");
      await store.updateTask(implementation.id, { approvalActor: actor });
      await writeFile(sourcePath, markdown + "\nChanged without approval.");
      await expect(load()).rejects.toThrow("approved hash");
      await writeFile(sourcePath, "x".repeat(256 * 1024 + 1));
      await expect(load()).rejects.toThrow("exceeds the native prompt size");
      if (kind === "merge-request") {
        await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid,
          status: "OPEN", generation, headSha: "b".repeat(40), containerId: "", workspacePath: "" });
        await expect(load()).rejects.toThrow("original merge request");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("native approved implementation commit", () => {
  it("commits only the verified tree with the approved identity and deterministic metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-approved-git-"));
    const git = async (...args: string[]) => (await exec("git", ["-c", "core.hooksPath=/dev/null",
      "-c", "user.name=Untrusted Candidate", "-c", "user.email=candidate@example.test", ...args], { cwd: root })).stdout.trim();
    try {
      await git("init", "--template=", "--object-format=sha1");
      await git("commit", "--allow-empty", "-m", "Base");
      const baseSha = await git("rev-parse", "HEAD");
      const baseTree = await git("rev-parse", "HEAD^{tree}");
      await writeFile(join(root, "change.txt"), "approved change");
      await git("add", "change.txt");
      await git("commit", "-m", "Untrusted message", "-m", "Co-authored-by: Unknown <unknown@example.test>");
      const candidateTree = await git("rev-parse", "HEAD^{tree}");
      const workspace = new WorkspaceProvider({
        gitlabUrl: "https://git.example.test", gitlabToken: "", workspaceRoot: root, defaultBranch: "main",
        gitUserName: "Fixture Bot", gitUserEmail: "bot@example.test", gitCoAuthorPolicy: "required",
      });
      const input = { workspacePath: root, baseSha, candidateTree, identity: actor, approvedAt: "2026-12-11T10:00:00Z",
        subject: "fix: implement the approved plan", body: "Approved plan: digest" };
      const first = await workspace.createVerifiedImplementationCommit(input);
      await expect(workspace.createVerifiedImplementationCommit(input)).resolves.toEqual(first);
      const output = await git("show", "-s", "--format=%P%n%T%n%an%n%ae%n%cn%n%ce%n%B", first.headSha);
      expect(output.split("\n").slice(0, 6)).toEqual([baseSha, candidateTree, actor.name, actor.email, actor.name, actor.email]);
      expect(output).toContain("Co-authored-by: Fixture Bot <bot@example.test>");
      expect(output).not.toContain("Untrusted");
      expect(output).not.toContain("unknown@example.test");
      await expect(workspace.createVerifiedImplementationCommit({ ...input, candidateTree: baseTree }))
        .rejects.toThrow("changed tree");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
