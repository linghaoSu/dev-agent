// Only the two disposable repositories exist. Even the approver's GitLabClient
// must resolve every read and Draft write in this process.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { GitLabClient } from "../../packages/gitlab/src/index.ts";
import type { WorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import { project, mr } from "./workload.ts";

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", [
  "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "core.hooksPath=/dev/null", ...args,
], { cwd })).stdout.trim();
export const issue = { iid: 7, title: "Fix addition" };
export const approvalActor = { gitlabUserId: 79, username: "approver", name: "Approver", email: "approver@example.test" };
export const origin = "https://gitlab.example.invalid";
export const ids = [11, 22];
const date = "2026-12-11T00:00:00Z";
const diff = { old_path: "sum.js", new_path: "sum.js", diff: "@@ -1 +1 @@\n-return a-b\n+return a+b\n" };

export async function projects(root: string) {
  const base = root + "/base";
  await mkdir(base, { recursive: true });
  await git(base, "init", "--initial-branch=main", "--object-format=sha1", "--template=");
  await git(base, "commit", "--allow-empty", "-m", "Base");
  const head = await git(base, "rev-parse", "HEAD");
  const repo = (id: number) => root + "/candidate-" + id;
  const pushed = new Map<number, { branchName: string; headSha: string }>();
  const drafts = new Map<number, { description: string; sha: string }>();
  const commits = new Map<number, { tree: string; headSha: string }>();
  const gitlabClient = new GitLabClient({ baseUrl: origin, token: "synthetic" });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, origin);
    const match = /^\/api\/v4\/projects\/(11|22)(\/.*)?$/.exec(url.pathname);
    assert(match, url.pathname);
    const id = Number(match[1]), path = match[2], ref = pushed.get(id);
    const fields = { project_id: id, source_project_id: id, target_project_id: id, state: "opened", target_branch: "main" };
    if (init?.method === "POST") {
      assert.equal(path, "/merge_requests");
      const body = JSON.parse(String(init.body));
      assert(ref && !drafts.has(id) && body.draft && body.source_branch === ref.branchName);
      const draft = { ...body, ...fields, iid: 45, sha: ref.headSha, web_url: origin + "/" + id + "/draft" };
      drafts.set(id, draft);
      return Response.json(draft, { status: 201 });
    }
    assert.equal(init?.method ?? "GET", "GET");
    if (!path) return Response.json({ id, path_with_namespace: project(id).pathWithNamespace, default_branch: "main" });
    if (path === "/issues/" + issue.iid) return Response.json({ ...issue, state: "opened", updated_at: date });
    if (path === "/merge_requests") return Response.json(drafts.has(id) ? [drafts.get(id)] : []);
    if (path === "/merge_requests/45") return Response.json(drafts.get(id));
    if (/^\/merge_requests\/\d+$/.test(path)) {
      const iid = Number(path.split("/").at(-1));
      return Response.json({ ...fields, id: iid, iid, source_branch: mr(iid).sourceBranch, sha: head,
        diff_refs: { base_sha: "b".repeat(40), head_sha: head, start_sha: "b".repeat(40) } });
    }
    if (path.startsWith("/repository/branches/")) {
      const name = decodeURIComponent(path.slice("/repository/branches/".length));
      const sha = name === "main" ? head : name === ref?.branchName ? ref.headSha : undefined;
      return Response.json({ name, can_push: true, ...(sha && { commit: { id: sha } }) });
    }
    if (ref && path === "/repository/commits/" + ref.headSha) return Response.json({ id: ref.headSha, parent_ids: [head] });
    if (path === "/repository/compare") return Response.json({ diffs: [diff] });
    throw new Error("Unexpected fixture read " + path);
  };

  async function candidate(id: number, source: string) {
    const cwd = repo(id);
    await git(root, "clone", "--no-local", "--", base, cwd);
    await git(cwd, "switch", "-c", "candidate");
    await writeFile(cwd + "/sum.js", source);
    await git(cwd, "add", "sum.js");
    await git(cwd, "commit", "-m", "Fix addition");
    const candidateSha = await git(cwd, "rev-parse", "HEAD");
    const candidateTree = await git(cwd, "rev-parse", "HEAD^{tree}");
    commits.set(id, { tree: candidateTree, headSha: candidateSha });
    await git(cwd, "update-ref", "refs/ci-agent/candidate", candidateSha);
    await git(cwd, "bundle", "create", "candidate.bundle", "refs/ci-agent/candidate", "^main");
    const bytes = await readFile(cwd + "/candidate.bundle");
    return { targetSha: head, baseSha: head, candidateSha, candidateTree,
      bundleSha256: createHash("sha256").update(bytes).digest("hex"), bundle: bytes.toString("base64url") };
  }
  async function workspace(name: string) {
    const workspacePath = root + "/" + name;
    await mkdir(workspacePath, { recursive: true });
    return { workspacePath, headSha: head };
  }
  const publish = ({ project, branchName }: { project: { id: number }; branchName: string }) => {
    const headSha = commits.get(project.id)?.headSha;
    assert(headSha && !pushed.has(project.id));
    const ref = { headSha, branchName };
    pushed.set(project.id, ref);
    return ref;
  };
  const adapters: WorkerPreparationDependencies = {
    gitlabClient,
    userAuth: { hasWriteScope: () => true, authenticateUserId: async id => id === approvalActor.gitlabUserId ? {
      ...approvalActor, id, accessToken: "synthetic", scopes: ["api", "write_repository"],
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString() } : undefined },
    workspaceProvider: {
      prepareMergeRequest: (p, m) => workspace(p.id + "-mr-" + m.iid),
      prepareIssue: (p, i, taskId) => workspace(p.id + "-issue-" + i.iid + "-" + taskId),
      discardIssueWorkspace: async () => {}, isWorkspaceDirty: async () => false,
      commitAndPushIssueBranch: async input => {
        const commit = commits.get(input.project.id);
        assert(commit && input.beforePush);
        await input.beforePush(commit.headSha, commit.tree);
        return publish(input);
      },
      prepareVerifiedImplementationReference: async cwd => { await git(cwd, "fetch", "--no-tags", "--", base, "main"); },
      createVerifiedImplementationCommit: async ({ candidateTree }) => {
        const candidate = [...commits.values()].find(commit => commit.tree === candidateTree);
        assert(candidate);
        return { headSha: candidate.headSha };
      },
      publishVerifiedIssueImplementationCommit: async input => {
        assert.equal(input.headSha, commits.get(input.project.id)?.headSha);
        return publish(input);
      },
    },
    contextProvider: {
      getIssueContext: async ({ taskId, projectId, trigger }) => ({
        contextSnapshotId: randomUUID(), taskId, trigger, selector: "issue-plan", contextFetchedAt: date, projectId,
        maxItems: 20, maxBytes: 1000, includedBytes: 0, truncated: false, omittedItemCount: 0,
        redaction: { applied: false, rules: [] }, notes: [], issue: { ...issue, state: "opened", description: "", updatedAt: date },
      }),
      hasNewerRelevantIssueNote: async () => false,
    },
    plannotatorProxy: { startAnnotation: async ({ artifactId }: { artifactId: string }) => ({
      url: "https://ci-agent.example/web/plannotator/" + artifactId + "/", json: { mode: "local-proxy" },
    }) } as WorkerPreparationDependencies["plannotatorProxy"],
  };
  return { adapters, gitlabClient, head, candidate, drafts };
}
