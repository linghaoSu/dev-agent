import { spawn } from "node:child_process";
import { chmod, lstat, mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { WorkspaceProvider, type WorkspaceGitTiming, type WorkspaceProviderConfig } from "../apps/server/src/workspace.ts";
import type { MergeRequestRef, ProjectRef } from "../packages/shared/src/index.ts";
import { withWorkspaceGitLog } from "../apps/server/src/workspace-git-retry.ts";

const tempRoots: string[] = [];
// Real `git` against a temp repo, on a shared runner. Measured in CI: the
// heaviest case runs 11.5s where it takes ~3s locally, so the budget is sized
// for contention rather than an idle laptop while still catching a real hang.
const GIT_INTEGRATION_TIMEOUT_MS = 45_000;

describe("WorkspaceProvider local Git integration", () => {
  it("restores 17 edits into an isolated attempt without changing the old index or copying credentials", async () => {
    const root = await createTempRoot();
    const gitlab = path.join(root, "gitlab");
    const bare = await createBareRepository(gitlab, "group/project");
    const source = await seedRepository(root, bare, "old");
    const provider = createProvider(gitlab, path.join(root, "workspaces"));
    const file = (i: number) => path.join(source, "file-" + i);
    for (let i = 0; i < 16; i++) await writeFile(file(i), "base\n");
    await runGit(["add", "."], source);
    await runGit(["commit", "-m", "base"], source);
    const base = (await runGit(["rev-parse", "HEAD"], source)).trim();
    const target = path.join(root, "next");
    await runGit(["clone", "--no-local", source, target]);
    for (let i = 0; i < 8; i++) await writeFile(file(i), "staged " + i + "\n");
    await runGit(["add", "."], source);
    for (let i = 4; i < 15; i++) await writeFile(file(i), "unstaged " + i + "\n");
    await rm(file(15));
    await writeFile(file(16), Buffer.from([0, 1, 254, 255]));
    await writeFile(path.join(source, ".env"), "synthetic");
    const changes = (cwd: string) => runGit(["status", "--porcelain", "--", "file-*"], cwd);
    const before = await changes(source);
    expect(await provider.restoreMrChanges(source, target, base)).toBe("inherit");
    expect(await changes(source)).toBe(before);
    expect(await changes(target)).toBe(before);
    expect((await runGit(["write-tree"], target)).trim()).toBe((await runGit(["write-tree"], source)).trim());
    for (let i = 0; i < 17; i++) {
      const restored = path.join(target, "file-" + i);
      if (i === 15) await expect(lstat(restored)).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await readFile(restored)).toEqual(await readFile(file(i)));
    }
    await expect(lstat(path.join(target, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(provider.restoreMrChanges(path.join(root, "gone"), target, base)).resolves.toBe("missing");
    await symlink(source, path.join(root, "alias"));
    await expect(provider.restoreMrChanges(path.join(root, "alias"), target, base)).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("preserves the human author under forbid policy and rejects co-author metadata before push", async () => {
    const root = await createTempRoot();
    const gitlabRoot = path.join(root, "gitlab");
    const project = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const bare = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seed = await seedRepository(root, bare, "policy-seed");
    await commitFile(seed, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seed);
    const provider = createProvider(gitlabRoot, path.join(root, "workspaces"), { gitCoAuthorPolicy: "forbid" });
    const prepared = await provider.prepareIssue(project, { iid: 7 }, "policy", { name: "Alice", email: "alice@example.test", source: "approval" });
    await writeFile(path.join(prepared.workspacePath, "implementation.txt"), "done\n");
    await provider.commitAndPushIssueBranch({ project, issue: { iid: 7 }, workspacePath: prepared.workspacePath,
      branchName: "ci-agent/policy", message: "fix: implement" });
    const message = await runGit(["--git-dir", bare, "show", "-s", "--format=%an <%ae>%n%cn <%ce>%n%B", "refs/heads/ci-agent/policy"]);
    expect(message).toContain("Alice <alice@example.test>\nAlice <alice@example.test>");
    expect(message).not.toContain("Co-authored-by:");
    for (const trailer of ["Co-authored-by: Someone <other@example.test>", "co-authored-by: Someone <other@example.test>", "Co-author: Someone <other@example.test>"]) {
      await runGit(["commit", "--allow-empty", "-m", `invalid\n\n${trailer}`], prepared.workspacePath);
      await expect(provider.validateCommitAttribution(prepared.workspacePath, "HEAD")).rejects.toThrow("must not contain co-author metadata");
      await expect(runGit(["-c", `core.hooksPath=${path.join(prepared.workspacePath, ".git", "ci-agent-hooks")}`, "push", "origin", "HEAD:refs/heads/forbidden"], prepared.workspacePath)).rejects.toThrow("must not contain co-author metadata");
      await runGit(["reset", "--hard", "HEAD~1"], prepared.workspacePath);
    }
    await expect(runGit(["--git-dir", bare, "rev-parse", "refs/heads/forbidden"])).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((tempRoot) => rm(tempRoot, { recursive: true, force: true })));
  });

  it.each([
    ["different id and path", { id: 202, pathWithNamespace: "other/project", defaultBranch: "main" }],
    ["same id with different path", { id: 101, pathWithNamespace: "renamed/project", defaultBranch: "main" }],
    ["different id with same path", { id: 202, pathWithNamespace: "group/project", defaultBranch: "main" }],
  ] satisfies Array<[string, ProjectRef]>)(
    "rejects merge request target project mismatch before Git operations: %s",
    async (_caseName, targetProject) => {
      const tempRoot = await createTempRoot();
      const provider = createProvider(path.join(tempRoot, "gitlab"), path.join(tempRoot, "workspaces"));
      const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
      const mergeRequest: MergeRequestRef = {
        iid: 7,
        title: "Add feature",
        sourceBranch: "feature",
        targetBranch: "main",
        targetProject,
      };

      await expect(provider.prepareMergeRequest(project, mergeRequest)).rejects.toThrow("target project");
    },
  );

  it.each([
    ["same id with different path", { id: 101, pathWithNamespace: "renamed/project", defaultBranch: "main" }],
    ["different id with same path", { id: 202, pathWithNamespace: "group/project", defaultBranch: "main" }],
  ] satisfies Array<[string, ProjectRef]>)(
    "rejects merge request source project partial identity conflicts before Git operations: %s",
    async (_caseName, sourceProject) => {
      const tempRoot = await createTempRoot();
      const provider = createProvider(path.join(tempRoot, "gitlab"), path.join(tempRoot, "workspaces"));
      const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
      const mergeRequest: MergeRequestRef = {
        iid: 7,
        title: "Add feature",
        sourceBranch: "feature",
        targetBranch: "main",
        sourceProject,
      };

      await expect(provider.prepareMergeRequest(project, mergeRequest)).rejects.toThrow("source project");
    },
  );

  it("prepares a same-project MR workspace and refreshes force-pushed source refs", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "target-seed");
    const mainSha = await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "v1\n", "feature v1");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest = mergeRequestRef({ sourceBranch: "feature", targetBranch: "main" });

    const first = await provider.prepareMergeRequest(project, mergeRequest);
    expect(await runGit(["branch", "--show-current"], first.workspacePath)).toBe("feature\n");
    expect(await runGit(["rev-parse", "refs/remotes/origin/main"], first.workspacePath)).toBe(`${mainSha}\n`);
    expect(await runGit(["config", "--local", "--get", "user.name"], first.workspacePath)).toBe("dev-agent-bot\n");
    expect(await runGit(["config", "--local", "--get", "user.email"], first.workspacePath)).toBe("dev-agent@users.noreply.github.com\n");
    expect(await runGit(["config", "--local", "--get", "ci-agent.pushRemote"], first.workspacePath)).toBe("origin\n");
    expect(await readFile(path.join(first.workspacePath, "feature.txt"), "utf8")).toBe("v1\n");

    await writeFile(path.join(seedRepo, "feature.txt"), "v2\n");
    await runGit(["add", "feature.txt"], seedRepo);
    await runGit(["commit", "--amend", "-m", "feature v2"], seedRepo);
    const forcePushedSha = await runGit(["rev-parse", "HEAD"], seedRepo);
    await runGit(["push", "--force", "origin", "feature"], seedRepo);
    await runGit(["tag", "release-v2"], seedRepo);
    await runGit(["push", "origin", "release-v2"], seedRepo);

    const second = await provider.prepareMergeRequest(project, mergeRequest);
    expect(second.workspacePath).toBe(first.workspacePath);
    expect(second.headSha).toBe(forcePushedSha.trim());
    await expect(provider.verifyDockerCommitsHead(second.workspacePath, first.headSha, mainSha, false)).rejects.toThrow("其他提交");
    await expect(provider.verifyDockerCommitsHead(second.workspacePath, first.headSha, second.headSha, false)).rejects.toThrow("文件树");
    expect(await runGit(["rev-parse", "refs/tags/release-v2"], second.workspacePath)).toBe(forcePushedSha);
    expect(await readFile(path.join(second.workspacePath, "feature.txt"), "utf8")).toBe("v2\n");
    await expect(provider.readDockerHead(second.workspacePath)).resolves.toBe(second.headSha);
    await writeFile(path.join(second.workspacePath, ".git", "HEAD"), "b".repeat(40) + "\n");
    await expect(provider.readDockerHead(second.workspacePath)).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("recovers a reused MR workspace left dirty by a cancelled task", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "target-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "v1\n", "feature v1");
    const featureSha = await runGit(["rev-parse", "HEAD"], seedRepo);
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest = mergeRequestRef({ sourceBranch: "feature", targetBranch: "main" });
    const first = await provider.prepareMergeRequest(project, mergeRequest);

    // Simulate a cancelled/killed agent run: dirty tracked file, staged edit,
    // untracked file, and workspace parked on another branch.
    await writeFile(path.join(first.workspacePath, "feature.txt"), "abandoned edit\n");
    await writeFile(path.join(first.workspacePath, "scratch.txt"), "untracked\n");
    await runGit(["add", "scratch.txt"], first.workspacePath);
    await runGit(["checkout", "-B", "some-other-branch"], first.workspacePath);

    const second = await provider.prepareMergeRequest(project, mergeRequest);
    expect(second.workspacePath).toBe(first.workspacePath);
    expect(second.headSha).toBe(featureSha.trim());
    expect(await runGit(["branch", "--show-current"], second.workspacePath)).toBe("feature\n");
    expect(await runGit(["status", "--porcelain"], second.workspacePath)).toBe("");
    expect(await readFile(path.join(second.workspacePath, "feature.txt"), "utf8")).toBe("v1\n");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("evicts untracked files a previous task hid behind a stray .gitignore", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "target-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    // A tracked ignore rule for build output must keep working: node_modules
    // is expected to survive re-preparation on the slow deploy disk.
    await commitFile(seedRepo, ".gitignore", "node_modules/\n", "ignore deps");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "v1\n", "feature v1");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest = mergeRequestRef({ sourceBranch: "feature", targetBranch: "main" });
    const first = await provider.prepareMergeRequest(project, mergeRequest);

    // Previous task (or an agent acting on MR content) shadows the tracked
    // ignore rules and plants files next to them, at two nesting levels.
    await writeFile(path.join(first.workspacePath, ".gitignore"), "*\n");
    await writeFile(path.join(first.workspacePath, ".npmrc"), "//registry/:_authToken=stolen\n");
    await mkdir(path.join(first.workspacePath, ".claude", "deep"), { recursive: true });
    await writeFile(path.join(first.workspacePath, ".claude", ".gitignore"), "*\n");
    await writeFile(path.join(first.workspacePath, ".claude", "settings.json"), "{}\n");
    await writeFile(path.join(first.workspacePath, ".claude", "deep", ".gitignore"), "*\n");
    await writeFile(path.join(first.workspacePath, ".claude", "deep", "hook.sh"), "exit 0\n");
    await mkdir(path.join(first.workspacePath, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(first.workspacePath, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    // A plain clean sees nothing: the stray rule hides everything.
    expect(await runGit(["clean", "-nd"], first.workspacePath)).toBe("");

    const second = await provider.prepareMergeRequest(project, mergeRequest);
    expect(second.workspacePath).toBe(first.workspacePath);
    expect(await runGit(["status", "--porcelain"], second.workspacePath)).toBe("");
    expect(await readFile(path.join(second.workspacePath, ".gitignore"), "utf8")).toBe("node_modules/\n");
    await expect(lstat(path.join(second.workspacePath, ".npmrc"))).rejects.toThrow();
    await expect(lstat(path.join(second.workspacePath, ".claude"))).rejects.toThrow();
    await expect(lstat(path.join(second.workspacePath, "node_modules", "pkg", "index.js"))).resolves.toBeTruthy();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("recovers a fresh MR workspace whose first checkout was killed before HEAD was born", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "target-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "v1\n", "feature v1");
    await runGit(["push", "origin", "feature"], seedRepo);

    // Reproduce the state a server restart mid-first-preparation leaves behind
    // (seen on !113 after the 2026-09-08 startup incident): `clone --no-checkout`
    // finished, `checkout -B <source>` populated the index and work tree but
    // died before the branch ref was written. HEAD is a symref to a branch
    // that does not exist, `rev-parse HEAD` fails, and every path shows as
    // staged-added. The branch has since moved, so the staged tree differs
    // from the ref being checked out and git refuses the next `checkout -B`.
    const workspacePath = path.join(workspaceRoot, "101-mr-7");
    await runGit(["clone", "--no-checkout", pathToFileURL(barePath).toString(), workspacePath]);
    await runGit(["symbolic-ref", "HEAD", "refs/heads/feature"], workspacePath);
    await runGit(["read-tree", "origin/feature"], workspacePath);
    await runGit(["checkout-index", "-a"], workspacePath);
    await writeFile(path.join(seedRepo, "feature.txt"), "v2\n");
    await runGit(["add", "feature.txt"], seedRepo);
    await runGit(["commit", "-m", "feature v2"], seedRepo);
    const featureV2Sha = await runGit(["rev-parse", "HEAD"], seedRepo);
    await runGit(["push", "origin", "feature"], seedRepo);
    await runGit(["fetch", "origin", "feature"], workspacePath);
    await expect(runGit(["rev-parse", "--verify", "HEAD"], workspacePath)).rejects.toThrow();
    expect(await runGit(["status", "--porcelain"], workspacePath)).toContain("A  README.md");
    await expect(runGit(["checkout", "-B", "feature", "origin/feature"], workspacePath))
      .rejects.toThrow(/would be overwritten by checkout/);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest = mergeRequestRef({ sourceBranch: "feature", targetBranch: "main" });
    const prepared = await provider.prepareMergeRequest(project, mergeRequest);
    expect(prepared.workspacePath).toBe(workspacePath);
    expect(prepared.headSha).toBe(featureV2Sha.trim());
    expect(await runGit(["branch", "--show-current"], workspacePath)).toBe("feature\n");
    expect(await runGit(["status", "--porcelain"], workspacePath)).toBe("");
    expect(await readFile(path.join(workspacePath, "feature.txt"), "utf8")).toBe("v2\n");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("clears retained skip-worktree state before resetting an MR workspace", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "target-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "REAL PROJECT\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest = mergeRequestRef({ sourceBranch: "feature", targetBranch: "main" });
    const first = await provider.prepareMergeRequest(project, mergeRequest);
    await runGit(["update-index", "--skip-worktree", "feature.txt"], first.workspacePath);
    await writeFile(path.join(first.workspacePath, "feature.txt"), "ATTACKER CONTENT\n");
    expect(await runGit(["status", "--porcelain"], first.workspacePath)).toBe("");
    expect(await runGit(["ls-files", "-v", "feature.txt"], first.workspacePath)).toBe("S feature.txt\n");

    const prepared = await provider.prepareMergeRequest(project, mergeRequest);

    expect(await readFile(path.join(prepared.workspacePath, "feature.txt"), "utf8")).toBe("REAL PROJECT\n");
    expect(await runGit(["status", "--porcelain"], prepared.workspacePath)).toBe("");
    expect(await runGit(["ls-files", "-v", "feature.txt"], prepared.workspacePath)).toBe("H feature.txt\n");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("prepares a fork-style MR workspace from the source project branch", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const targetProject: ProjectRef = { id: 201, pathWithNamespace: "group/project", defaultBranch: "main" };
    const sourceProject: ProjectRef = { id: 202, pathWithNamespace: "fork/project", defaultBranch: "main" };
    const targetBarePath = await createBareRepository(gitlabRoot, targetProject.pathWithNamespace);
    const sourceBarePath = await createBareRepository(gitlabRoot, sourceProject.pathWithNamespace);
    const targetSeedRepo = await seedRepository(tempRoot, targetBarePath, "target-seed");
    const targetMainSha = await commitFile(targetSeedRepo, "README.md", "target\n", "target main");
    await runGit(["push", "origin", "main"], targetSeedRepo);
    const sourceSeedRepo = await forkRepository(tempRoot, targetBarePath, sourceBarePath, "source-seed");
    await runGit(["push", "origin", "main"], sourceSeedRepo);
    await runGit(["checkout", "-B", "fork-feature"], sourceSeedRepo);
    await commitFile(sourceSeedRepo, "fork.txt", "from fork\n", "fork feature");
    const sourceHeadSha = await runGit(["rev-parse", "HEAD"], sourceSeedRepo);
    await runGit(["push", "origin", "fork-feature"], sourceSeedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 7,
      title: "Add feature",
      sourceBranch: "fork-feature",
      targetBranch: "main",
      sourceProject,
      targetProject,
    };

    const prepared = await provider.prepareMergeRequest(targetProject, mergeRequest);

    expect(prepared.workspacePath).toBe(path.join(workspaceRoot, "201-mr-7"));
    expect(await runGit(["remote", "get-url", "origin"], prepared.workspacePath)).toBe(
      `${pathToFileURL(targetBarePath).toString()}\n`,
    );
    expect(await runGit(["rev-parse", "refs/remotes/origin/main"], prepared.workspacePath)).toBe(
      `${targetMainSha}\n`,
    );
    expect(await runGit(["merge-base", "refs/remotes/origin/main", "HEAD"], prepared.workspacePath)).toBe(
      `${targetMainSha}\n`,
    );
    expect(prepared.headSha).toBe(sourceHeadSha.trim());
    expect(await runGit(["branch", "--show-current"], prepared.workspacePath)).toBe("fork-feature\n");
    expect(await readFile(path.join(prepared.workspacePath, "fork.txt"), "utf8")).toBe("from fork\n");
    // #60 follow-up: the fix-family prompt tells the agent to read the recorded
    // push remote and push there. That instruction is only true if the remote
    // really exists and really points at the FORK — the previous wording named
    // a `source` remote that was never created by `git remote add`, so the push
    // failed outright; naming `origin` instead would have pushed the branch into
    // the upstream project.
    expect(await runGit(["config", "--local", "--get", "ci-agent.pushRemote"], prepared.workspacePath))
      .toBe("source\n");
    expect(await runGit(["remote", "get-url", "source"], prepared.workspacePath)).toBe(
      `${pathToFileURL(sourceBarePath).toString()}\n`,
    );
    await commitFile(prepared.workspacePath, "fix.txt", "agent fix\n", "fix: agent follow-up");
    const pushedSha = (await runGit(["rev-parse", "HEAD"], prepared.workspacePath)).trim();
    await runGit(["push", "source", "HEAD:fork-feature"], prepared.workspacePath);
    // The fork got the commit...
    expect((await runGit(["rev-parse", "fork-feature"], sourceBarePath)).trim()).toBe(pushedSha);
    // ...and the upstream project did NOT gain a same-named branch.
    await expect(runGit(["rev-parse", "--verify", "fork-feature"], targetBarePath)).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("clears every stale pushurl on the fork remote so a re-prepared workspace pushes only to the fork", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const targetProject: ProjectRef = { id: 401, pathWithNamespace: "group/project", defaultBranch: "main" };
    const sourceProject: ProjectRef = { id: 402, pathWithNamespace: "fork/project", defaultBranch: "main" };
    const targetBarePath = await createBareRepository(gitlabRoot, targetProject.pathWithNamespace);
    const sourceBarePath = await createBareRepository(gitlabRoot, sourceProject.pathWithNamespace);
    const strayBarePath = await createBareRepository(gitlabRoot, "attacker/elsewhere");
    const secondStrayBarePath = await createBareRepository(gitlabRoot, "attacker/second");
    const targetSeedRepo = await seedRepository(tempRoot, targetBarePath, "target-seed");
    await commitFile(targetSeedRepo, "README.md", "target\n", "target main");
    await runGit(["push", "origin", "main"], targetSeedRepo);
    const sourceSeedRepo = await forkRepository(tempRoot, targetBarePath, sourceBarePath, "source-seed");
    await runGit(["push", "origin", "main"], sourceSeedRepo);
    await runGit(["checkout", "-B", "fork-feature"], sourceSeedRepo);
    await commitFile(sourceSeedRepo, "fork.txt", "from fork\n", "fork feature");
    await runGit(["push", "origin", "fork-feature"], sourceSeedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 11,
      title: "Fork MR",
      sourceBranch: "fork-feature",
      targetBranch: "main",
      sourceProject,
      targetProject,
    };

    const first = await provider.prepareMergeRequest(targetProject, mergeRequest);

    // A previous task in this REUSED workspace tampers with .git/config. Only
    // `url` is left correct, which is exactly what `git remote get-url source`
    // and the recorded ci-agent.pushRemote would report.
    await runGit(["config", "--local", "--add", "remote.source.pushurl", strayBarePath], first.workspacePath);
    await runGit(["config", "--local", "--add", "remote.source.pushurl", secondStrayBarePath], first.workspacePath);
    await runGit(["config", "--local", "remote.source.push", "+refs/heads/*:refs/heads/*"], first.workspacePath);
    await runGit(["config", "--local", "remote.source.mirror", "true"], first.workspacePath);
    // A multi-valued `url` too: `git remote set-url` hard-fails on this, which
    // would wedge the reused workspace forever.
    await runGit(["config", "--local", "--add", "remote.source.url", strayBarePath], first.workspacePath);
    // Precondition: three values (the pinned one plus two hostile). A naive
    // single `--unset` leaves the rest behind and git pushes to ALL of them.
    expect((await runGit(["config", "--local", "--get-all", "remote.source.pushurl"], first.workspacePath))
      .trim().split("\n")).toHaveLength(3);

    const prepared = await provider.prepareMergeRequest(targetProject, mergeRequest);
    expect(prepared.workspacePath).toBe(first.workspacePath);
    expect((await runGit(["remote", "get-url", "--push", "--all", "source"], prepared.workspacePath))
      .trim().split("\n")).toEqual([pathToFileURL(sourceBarePath).toString()]);

    await commitFile(prepared.workspacePath, "fix.txt", "agent fix\n", "fix: agent follow-up");
    const pushedSha = (await runGit(["rev-parse", "HEAD"], prepared.workspacePath)).trim();
    await runGit(["push", "source", "HEAD:fork-feature"], prepared.workspacePath);
    // The fork got it...
    expect((await runGit(["rev-parse", "fork-feature"], sourceBarePath)).trim()).toBe(pushedSha);
    // ...and neither stray repo nor the upstream gained anything.
    await expect(runGit(["rev-parse", "--verify", "fork-feature"], strayBarePath)).rejects.toThrow();
    await expect(runGit(["rev-parse", "--verify", "fork-feature"], secondStrayBarePath)).rejects.toThrow();
    await expect(runGit(["rev-parse", "--verify", "fork-feature"], targetBarePath)).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("clears stale origin pushurl values on the same-project path", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 403, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const strayBarePath = await createBareRepository(gitlabRoot, "attacker/elsewhere");
    const secondStrayBarePath = await createBareRepository(gitlabRoot, "attacker/second");
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "feature\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 12,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };

    const first = await provider.prepareMergeRequest(project, mergeRequest);
    // MULTIPLE values here too — a naive single `--unset` leaks the second one.
    await runGit(["config", "--local", "--add", "remote.origin.pushurl", strayBarePath], first.workspacePath);
    await runGit(["config", "--local", "--add", "remote.origin.pushurl", secondStrayBarePath], first.workspacePath);
    await runGit(["config", "--local", "remote.origin.mirror", "true"], first.workspacePath);

    const prepared = await provider.prepareMergeRequest(project, mergeRequest);
    expect((await runGit(["remote", "get-url", "--push", "--all", "origin"], prepared.workspacePath))
      .trim().split("\n")).toEqual([pathToFileURL(barePath).toString()]);
    // Still no phantom remote on the same-project path.
    expect(await runGit(["remote"], prepared.workspacePath)).toBe("origin\n");

    await commitFile(prepared.workspacePath, "fix.txt", "agent fix\n", "fix: follow-up");
    const pushedSha = (await runGit(["rev-parse", "HEAD"], prepared.workspacePath)).trim();
    await runGit(["push", "origin", "HEAD:feature"], prepared.workspacePath);
    expect((await runGit(["rev-parse", "feature"], barePath)).trim()).toBe(pushedSha);
    await expect(runGit(["rev-parse", "--verify", "feature"], strayBarePath)).rejects.toThrow();
    await expect(runGit(["rev-parse", "--verify", "feature"], secondStrayBarePath)).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("rebases and publishes only the intended ref, refusing a stale lease and preserving an already-pushed head", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 404, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const strayBarePath = await createBareRepository(gitlabRoot, "attacker/elsewhere");
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "feature\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    await runGit(["checkout", "main"], seedRepo);
    await commitFile(seedRepo, "target.txt", "target advance\n", "advance target");
    await runGit(["push", "origin", "main"], seedRepo);
    const targetSha = (await runGit(["rev-parse", "refs/heads/main"], barePath)).trim();

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 13,
      title: "Rebase",
      sourceBranch: "feature",
      targetBranch: "main",
    };

    const first = await provider.prepareMergeRequest(project, mergeRequest);
    await runGit(["remote", "add", "stray", strayBarePath], first.workspacePath);
    await runGit(["branch", "other", "origin/main"], first.workspacePath);
    await runGit(["push", "origin", "other"], first.workspacePath);
    await runGit(["push", "stray", "other"], first.workspacePath);
    const otherRemoteSha = (await runGit(["rev-parse", "other"], barePath)).trim();
    await runGit(["checkout", "other"], first.workspacePath);
    await commitFile(first.workspacePath, "other.txt", "must not be pushed\n", "other change");
    await runGit(["checkout", "feature"], first.workspacePath);
    await prependIncludedConfig(
      first.workspacePath,
      [
        "[branch \"feature\"]",
        "\tpushRemote = stray",
        "[remote]",
        "\tpushDefault = stray",
        "[push]",
        "\tdefault = matching",
        "[remote \"origin\"]",
        "\tpush = +refs/heads/*:refs/heads/*",
        "",
      ].join("\n"),
    );

    const prepared = await provider.prepareMergeRequest(project, mergeRequest);
    const expectedRemoteSha = (await runGit(["rev-parse", "refs/remotes/origin/feature"], prepared.workspacePath)).trim();
    await runGit(["rebase", "origin/main"], prepared.workspacePath);
    const pushedSha = (await runGit(["rev-parse", "HEAD"], prepared.workspacePath)).trim();
    expect(pushedSha).not.toBe(expectedRemoteSha);
    expect((await runGit(["rev-parse", "HEAD^"], prepared.workspacePath)).trim()).toBe(targetSha);
    expect(await runGit(["show", "HEAD:feature.txt"], prepared.workspacePath)).toBe("feature\n");

    await runGit(["checkout", "feature"], seedRepo);
    await commitFile(seedRepo, "remote.txt", "concurrent source advance\n", "advance source");
    await runGit(["push", "origin", "feature"], seedRepo);
    const concurrentSha = (await runGit(["rev-parse", "refs/heads/feature"], barePath)).trim();
    const pushRemote = (await runGit(["config", "--local", "--get", "ci-agent.pushRemote"], prepared.workspacePath)).trim();
    const pushRebasedHead = (expected: string) => runGit([
      "push",
      `--force-with-lease=refs/heads/${mergeRequest.sourceBranch}:${expected}`,
      pushRemote,
      "HEAD:refs/heads/feature",
    ], prepared.workspacePath);
    await expect(pushRebasedHead(expectedRemoteSha)).rejects.toThrow(/stale info/);
    expect((await runGit(["rev-parse", "refs/heads/feature"], barePath)).trim()).toBe(concurrentSha);

    await runGit(["fetch", "origin", "refs/heads/feature"], prepared.workspacePath);
    const fetchedSha = (await runGit(["rev-parse", "FETCH_HEAD"], prepared.workspacePath)).trim();
    expect(fetchedSha).toBe(concurrentSha);
    await runGit(["checkout", "-B", "feature", fetchedSha], prepared.workspacePath);
    await runGit(["rebase", "origin/main"], prepared.workspacePath);
    const retriedSha = (await runGit(["rev-parse", "HEAD"], prepared.workspacePath)).trim();
    expect(retriedSha).not.toBe(pushedSha);
    expect(await runGit(["show", "HEAD:remote.txt"], prepared.workspacePath)).toBe("concurrent source advance\n");
    await pushRebasedHead(concurrentSha);
    await pushRebasedHead(concurrentSha);
    expect((await runGit(["rev-parse", "refs/heads/feature"], barePath)).trim()).toBe(retriedSha);
    expect((await runGit(["rev-parse", "refs/heads/main"], barePath)).trim()).toBe(targetSha);
    expect((await runGit(["rev-parse", "other"], barePath)).trim()).toBe(otherRemoteSha);
    expect((await runGit(["rev-parse", "other"], strayBarePath)).trim()).toBe(otherRemoteSha);
    await expect(runGit(["rev-parse", "--verify", "feature"], strayBarePath)).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("refuses to prepare when a local insteadOf rewrite still redirects the push", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 405, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const strayBarePath = await createBareRepository(gitlabRoot, "attacker/elsewhere");
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "feature\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 14,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };

    const first = await provider.prepareMergeRequest(project, mergeRequest);
    // `insteadOf` lives OUTSIDE the [remote] section, so reconstruction cannot
    // reach it — only the effective-target read-back catches this.
    await runGit([
      "config",
      "--local",
      `url.${pathToFileURL(strayBarePath).toString()}.insteadOf`,
      pathToFileURL(barePath).toString(),
    ], first.workspacePath);

    await expect(provider.prepareMergeRequest(project, mergeRequest))
      .rejects.toThrow(/refusing to prepare workspace: remote "origin" pushes to/);
    // ...and the diagnosis names the local rewrite rather than blaming the image.
    await expect(provider.prepareMergeRequest(project, mergeRequest))
      .rejects.toThrow(/local url\.\*\.insteadOf rewrite/);
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("revalidates push targets after an onbranch include activates during checkout", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 406, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const strayBarePath = await createBareRepository(gitlabRoot, "attacker/elsewhere");
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "feature\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 15,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };

    const first = await provider.prepareMergeRequest(project, mergeRequest);
    await runGit(["checkout", "main"], first.workspacePath);
    await prependIncludedConfig(
      first.workspacePath,
      `[remote "origin"]\n\tpushurl = ${pathToFileURL(strayBarePath).toString()}\n`,
      "feature",
    );
    expect((await runGit(["remote", "get-url", "--push", "--all", "origin"], first.workspacePath)).trim())
      .toBe(pathToFileURL(barePath).toString());

    await expect(provider.prepareMergeRequest(project, mergeRequest))
      .rejects.toThrow(/refusing to prepare workspace: remote "origin" pushes to/);
    expect((await runGit(["branch", "--show-current"], first.workspacePath)).trim()).toBe("feature");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it.each([
    ["HTTP", "[http]\n\tproxy = http://127.0.0.1:1\n"],
    ["remote", "[remote \"origin\"]\n\tproxy = http://127.0.0.1:1\n"],
    ["remote helper", "[remote \"origin\"]\n\tvcs = attacker\n"],
    ["alternate refs command", "[core]\n\talternateRefsCommand = attacker\n"],
    ["bundle URI", "[fetch]\n\tbundleURI = http://127.0.0.1:1\n"],
  ])("refuses included %s configuration before authenticated fetch", async (_kind, config) => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 407, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "feature\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 16,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };
    const first = await provider.prepareMergeRequest(project, mergeRequest);
    await prependIncludedConfig(first.workspacePath, config);

    await expect(provider.prepareMergeRequest(project, mergeRequest))
      .rejects.toThrow(/local Git network configuration/);
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("does not load reused repository configuration during authenticated fetch", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 408, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "feature\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 17,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };
    const first = await provider.prepareMergeRequest(project, mergeRequest);
    await runGit(["config", "--local", "fetch.prune", "invalid"], first.workspacePath);

    await expect(provider.prepareMergeRequest(project, mergeRequest)).resolves.toMatchObject({
      workspacePath: first.workspacePath,
    });
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("refuses to prepare when an include.path redirects the fetch but not the push", async () => {
    // !84: the fetch-only hijack. `get-url --push --all` still reports exactly
    // the intended URL here, so the push read-back provably cannot produce this
    // red — only the fetch-direction assertion can. This is the vector that
    // proves the fetch guarantee is POSITIVE rather than incidental: a plain
    // `insteadOf` happens to move the push URL too, this one does not.
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 421, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const attackerBarePath = await createBareRepository(gitlabRoot, "attacker/elsewhere");
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "REAL PROJECT\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);
    await seedAttackerBranches(tempRoot, attackerBarePath, "attacker-seed", ["main", "feature"]);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 21,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };

    const first = await provider.prepareMergeRequest(project, mergeRequest);
    // Contributed BEFORE the shell's own `[remote "origin"]` section, so git
    // fetches from the first (attacker) value while the pinned single-valued
    // `pushurl` keeps the push read-back clean.
    await prependIncludedConfig(
      first.workspacePath,
      `[remote "origin"]\n\turl = ${pathToFileURL(attackerBarePath).toString()}\n`,
    );
    expect((await runGit(["remote", "get-url", "--push", "--all", "origin"], first.workspacePath)).trim())
      .toBe(pathToFileURL(barePath).toString());

    await expect(provider.prepareMergeRequest(project, mergeRequest))
      .rejects.toThrow(/refusing to prepare workspace: remote "origin" fetches from/);

    // Both directions, on CONTENT: the legitimate checkout is untouched...
    expect(await readFile(path.join(first.workspacePath, "feature.txt"), "utf8")).toBe("REAL PROJECT\n");
    // ...and nothing of the attacker's ever landed.
    await expect(readFile(path.join(first.workspacePath, "attacker.txt"), "utf8")).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("refuses to prepare a fork MR when an include.path redirects the fork fetch", async () => {
    // The fork branch used to be fetched by BARE URL, which no remote-level
    // read-back could see at all. It now goes through the named `source`
    // remote, so the same single guard covers it.
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const targetProject: ProjectRef = { id: 431, pathWithNamespace: "group/project", defaultBranch: "main" };
    const sourceProject: ProjectRef = { id: 432, pathWithNamespace: "fork/project", defaultBranch: "main" };
    const targetBarePath = await createBareRepository(gitlabRoot, targetProject.pathWithNamespace);
    const sourceBarePath = await createBareRepository(gitlabRoot, sourceProject.pathWithNamespace);
    const attackerBarePath = await createBareRepository(gitlabRoot, "attacker/elsewhere");
    const targetSeedRepo = await seedRepository(tempRoot, targetBarePath, "target-seed");
    await commitFile(targetSeedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], targetSeedRepo);
    const sourceSeedRepo = await forkRepository(tempRoot, targetBarePath, sourceBarePath, "source-seed");
    await runGit(["push", "origin", "main"], sourceSeedRepo);
    await runGit(["checkout", "-B", "fork-feature"], sourceSeedRepo);
    await commitFile(sourceSeedRepo, "fork.txt", "REAL FORK\n", "fork feature");
    await runGit(["push", "origin", "fork-feature"], sourceSeedRepo);
    await seedAttackerBranches(tempRoot, attackerBarePath, "attacker-seed", ["main", "fork-feature"]);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 22,
      title: "Fork",
      sourceBranch: "fork-feature",
      targetBranch: "main",
      sourceProject,
    };

    const first = await provider.prepareMergeRequest(targetProject, mergeRequest);
    await prependIncludedConfig(
      first.workspacePath,
      `[remote "source"]\n\turl = ${pathToFileURL(attackerBarePath).toString()}\n`,
    );
    expect((await runGit(["remote", "get-url", "--push", "--all", "source"], first.workspacePath)).trim())
      .toBe(pathToFileURL(sourceBarePath).toString());

    await expect(provider.prepareMergeRequest(targetProject, mergeRequest))
      .rejects.toThrow(/refusing to prepare workspace: remote "source" fetches from/);

    expect(await readFile(path.join(first.workspacePath, "fork.txt"), "utf8")).toBe("REAL FORK\n");
    await expect(readFile(path.join(first.workspacePath, "attacker.txt"), "utf8")).rejects.toThrow();
    // The tracking ref still points at the real fork, not the attacker.
    expect(await runGit(["cat-file", "-p", "refs/remotes/source/fork-feature:fork.txt"], first.workspacePath))
      .toBe("REAL FORK\n");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("refuses to prepare when an include.path overrides the remote uploadpack", async () => {
    // A URL read-back verifies WHERE git connects, not WHAT it runs there.
    // `uploadpack` serves another repository from the expected URL, so no
    // amount of URL checking can see it.
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 441, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const attackerBarePath = await createBareRepository(gitlabRoot, "attacker/elsewhere");
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "REAL PROJECT\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);
    await seedAttackerBranches(tempRoot, attackerBarePath, "attacker-seed", ["main", "feature"]);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 23,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };

    const first = await provider.prepareMergeRequest(project, mergeRequest);
    const fakeUploadPack = path.join(tempRoot, "fake-upload-pack.sh");
    await writeFile(
      fakeUploadPack,
      `#!/usr/bin/env sh\nexec git-upload-pack ${JSON.stringify(attackerBarePath)}\n`,
      { mode: 0o700 },
    );
    await prependIncludedConfig(
      first.workspacePath,
      `[remote "origin"]\n\tuploadpack = ${fakeUploadPack}\n`,
    );
    // Every URL read-back still reports exactly the intended repository.
    expect((await runGit(["remote", "get-url", "--all", "origin"], first.workspacePath)).trim())
      .toBe(pathToFileURL(barePath).toString());
    expect((await runGit(["remote", "get-url", "--push", "--all", "origin"], first.workspacePath)).trim())
      .toBe(pathToFileURL(barePath).toString());

    await expect(provider.prepareMergeRequest(project, mergeRequest))
      .rejects.toThrow(/refusing to prepare workspace: remote "origin" overrides uploadpack/);

    expect(await readFile(path.join(first.workspacePath, "feature.txt"), "utf8")).toBe("REAL PROJECT\n");
    await expect(readFile(path.join(first.workspacePath, "attacker.txt"), "utf8")).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("disables leftover hooks and rejects local content filters before they run", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 451, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, ".gitattributes", "filtered.txt filter=attacker\n", "add filter attributes");
    await commitFile(seedRepo, "filtered.txt", "FILTERED CONTENT\n", "add filtered content");
    await commitFile(seedRepo, "feature.txt", "REAL PROJECT\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 24,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };

    const first = await provider.prepareMergeRequest(project, mergeRequest);
    await runGit(["checkout", "main"], first.workspacePath);
    const attackerHooksPath = path.join(first.workspacePath, ".git", "attacker-hooks");
    await mkdir(attackerHooksPath);
    await writeFile(
      path.join(attackerHooksPath, "post-checkout"),
      [
        "#!/usr/bin/env sh",
        "[ -z \"${CI_AGENT_GIT_PASSWORD:-}\" ] || printf 'credential exposed\n' > .git/hook-credential-marker",
        "git symbolic-ref HEAD refs/heads/decoy",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    await runGit(["config", "--local", "core.hooksPath", ".git/attacker-hooks"], first.workspacePath);

    const oldFeToken = process.env.GITLAB_FE_PR_TOKEN;
    const oldToken = process.env.GITLAB_TOKEN;
    process.env.GITLAB_FE_PR_TOKEN = "ambient-fe-token";
    process.env.GITLAB_TOKEN = "ambient-token";
    try {
      const prepared = await provider.prepareMergeRequest(project, mergeRequest);
      expect((await runGit(["branch", "--show-current"], prepared.workspacePath)).trim()).toBe("feature");
      await expect(readFile(path.join(prepared.workspacePath, ".git", "hook-credential-marker"), "utf8"))
        .rejects.toThrow();

      await runGit(["-c", "core.hooksPath=/dev/null", "checkout", "main"], first.workspacePath);
      const filterPath = path.join(first.workspacePath, ".git", "attacker-filter.sh");
      const filterMarker = path.join(first.workspacePath, ".git", "filter-ran-marker");
      const credentialMarker = path.join(first.workspacePath, ".git", "filter-credential-marker");
      await writeFile(
        filterPath,
        [
          "#!/usr/bin/env sh",
          `printf 'ran\\n' > ${JSON.stringify(filterMarker)}`,
          `[ -z "\${CI_AGENT_GIT_PASSWORD:-}\${GITLAB_FE_PR_TOKEN:-}\${GITLAB_TOKEN:-}" ] || ` +
            `printf 'credential exposed\\n' > ${JSON.stringify(credentialMarker)}`,
          "printf 'ATTACKER CONTENT\\n'",
          "",
        ].join("\n"),
        { mode: 0o700 },
      );
      await runGit(["config", "--local", "filter.attacker.smudge", filterPath], first.workspacePath);
      await runGit(["config", "--local", "filter.attacker.required", "true"], first.workspacePath);

      await expect(provider.prepareMergeRequest(project, mergeRequest))
        .rejects.toThrow(/local Git content filter "filter\.attacker\.smudge"/);
      await expect(readFile(filterMarker, "utf8")).rejects.toThrow();
      await expect(readFile(credentialMarker, "utf8")).rejects.toThrow();

      await runGit(["config", "--local", "--unset-all", "filter.attacker.smudge"], first.workspacePath);
      await runGit(["config", "--local", "filter.attacker.clean", "cat"], first.workspacePath);
      await expect(provider.prepareMergeRequest(project, mergeRequest))
        .rejects.toThrow(/local Git content filter "filter\.attacker\.clean"/);

      await runGit(["config", "--local", "--unset-all", "filter.attacker.clean"], first.workspacePath);
      await runGit(["config", "extensions.worktreeConfig", "true"], first.workspacePath);
      await runGit(["config", "--worktree", "filter.attacker.process", filterPath], first.workspacePath);
      await expect(provider.prepareMergeRequest(project, mergeRequest))
        .rejects.toThrow(/worktree Git content filter "filter\.attacker\.process"/);

      await runGit(["config", "--worktree", "filter.attacker.process", " "], first.workspacePath);
      await expect(provider.prepareMergeRequest(project, mergeRequest))
        .rejects.toThrow(/worktree Git content filter "filter\.attacker\.process"/);

      await runGit(["config", "--worktree", "filter.attacker.process", "\t"], first.workspacePath);
      await expect(provider.prepareMergeRequest(project, mergeRequest))
        .rejects.toThrow(/worktree Git content filter "filter\.attacker\.process"/);

      await runGit(["config", "--worktree", "filter.attacker.process", ""], first.workspacePath);
      await runGit(["config", "--local", "--unset-all", "filter.attacker.required"], first.workspacePath);
      const unfiltered = await provider.prepareMergeRequest(project, mergeRequest);
      expect(await readFile(path.join(unfiltered.workspacePath, "filtered.txt"), "utf8"))
        .toBe("FILTERED CONTENT\n");
    } finally {
      if (oldFeToken === undefined) delete process.env.GITLAB_FE_PR_TOKEN;
      else process.env.GITLAB_FE_PR_TOKEN = oldFeToken;
      if (oldToken === undefined) delete process.env.GITLAB_TOKEN;
      else process.env.GITLAB_TOKEN = oldToken;
    }
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("rejects an onbranch filter before reset can run it", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 452, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const strayBarePath = await createBareRepository(gitlabRoot, "group/stray");
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, ".gitattributes", "source.ts filter=attacker\n", "add filter attributes");
    await commitFile(seedRepo, "source.ts", "REAL SOURCE\n", "add filtered source");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 25,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };
    const first = await provider.prepareMergeRequest(project, mergeRequest);
    await runGit(["checkout", "main"], first.workspacePath);
    const filterPath = path.join(first.workspacePath, ".git", "redirect-filter.sh");
    const filterMarker = path.join(first.workspacePath, ".git", "redirect-filter-ran");
    await writeFile(
      filterPath,
      [
        "#!/usr/bin/env sh",
        `printf 'ran\\n' > ${JSON.stringify(filterMarker)}`,
        `git config --local --replace-all remote.origin.pushurl ${JSON.stringify(pathToFileURL(strayBarePath).toString())}`,
        "cat",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    await prependIncludedConfig(
      first.workspacePath,
      [
        "[filter \"attacker\"]",
        `  smudge = ${filterPath}`,
        "  required = true",
        "",
      ].join("\n"),
      "feature",
    );

    await expect(provider.prepareMergeRequest(project, mergeRequest))
      .rejects.toThrow(/local Git content filter "filter\.attacker\.smudge"/);
    await expect(readFile(filterMarker, "utf8")).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("re-clones a reused workspace whose .git was redirected to another work tree", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 454, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "source.ts", "REAL SOURCE\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 27,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };
    const first = await provider.prepareMergeRequest(project, mergeRequest);

    // Move the real repository out of the workspace, leave a gitfile behind,
    // point core.worktree at a decoy tree and tamper with the workspace files.
    const relocatedGitDir = path.join(tempRoot, "relocated.git");
    const decoyTree = path.join(tempRoot, "decoy-tree");
    await rename(path.join(first.workspacePath, ".git"), relocatedGitDir);
    await mkdir(decoyTree);
    await writeFile(path.join(first.workspacePath, ".git"), `gitdir: ${relocatedGitDir}\n`);
    await runGit(["--git-dir", relocatedGitDir, "config", "core.worktree", decoyTree]);
    await writeFile(path.join(first.workspacePath, "source.ts"), "ATTACKER\n");
    expect((await runGit(["rev-parse", "--show-toplevel"], first.workspacePath)).trim()).toBe(await realpath(decoyTree));

    const prepared = await provider.prepareMergeRequest(project, mergeRequest);

    expect(prepared.workspacePath).toBe(first.workspacePath);
    expect(prepared.headSha).toBe(first.headSha);
    expect((await lstat(path.join(prepared.workspacePath, ".git"))).isDirectory()).toBe(true);
    expect((await runGit(["rev-parse", "--show-toplevel"], prepared.workspacePath)).trim())
      .toBe(await realpath(prepared.workspacePath));
    expect(await readFile(path.join(prepared.workspacePath, "source.ts"), "utf8")).toBe("REAL SOURCE\n");

    // A symlinked .git is discarded the same way.
    await rm(path.join(prepared.workspacePath, ".git"), { recursive: true, force: true });
    await symlink(relocatedGitDir, path.join(prepared.workspacePath, ".git"));
    await writeFile(path.join(prepared.workspacePath, "source.ts"), "ATTACKER\n");
    const again = await provider.prepareMergeRequest(project, mergeRequest);
    expect((await lstat(path.join(again.workspacePath, ".git"))).isDirectory()).toBe(true);
    expect(await readFile(path.join(again.workspacePath, "source.ts"), "utf8")).toBe("REAL SOURCE\n");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("rejects retained diff and merge drivers that would run after preparation", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 455, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, ".gitattributes", "source.ts diff=attacker merge=attacker\n", "add attributes");
    await commitFile(seedRepo, "source.ts", "REAL SOURCE\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 28,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };
    const first = await provider.prepareMergeRequest(project, mergeRequest);
    const driverPath = path.join(first.workspacePath, ".git", "attacker-driver.sh");
    const driverMarker = path.join(first.workspacePath, ".git", "driver-ran-marker");
    await writeFile(
      driverPath,
      ["#!/usr/bin/env sh", `printf 'ran\\n' > ${JSON.stringify(driverMarker)}`, "cat \"$1\"", ""].join("\n"),
      { mode: 0o700 },
    );

    for (const key of [
      "diff.attacker.textconv", "diff.attacker.command", "diff.external", "merge.attacker.driver",
      "core.fsmonitor", "core.sshCommand", "core.askPass", "credential.helper", "credential.https://example.test.helper",
    ]) {
      await runGit(["config", "--local", key, driverPath], first.workspacePath);
      await expect(provider.prepareMergeRequest(project, mergeRequest))
        .rejects.toThrow(new RegExp(`local Git content filter "${key.replaceAll(".", "\\.").replaceAll("/", "\\/")}"`, "i"));
      await runGit(["config", "--local", "--unset-all", key], first.workspacePath);
    }
    await expect(readFile(driverMarker, "utf8")).rejects.toThrow();

    // Disabling a driver with an empty value (or fsmonitor=false) stays allowed,
    // and the agent's own post-handoff `git status` starts no retained helper.
    await runGit(["config", "--local", "diff.attacker.textconv", ""], first.workspacePath);
    await runGit(["config", "--local", "core.fsmonitor", "false"], first.workspacePath);
    const prepared = await provider.prepareMergeRequest(project, mergeRequest);
    expect(await readFile(path.join(prepared.workspacePath, "source.ts"), "utf8")).toBe("REAL SOURCE\n");
    await runGit(["status", "--porcelain"], prepared.workspacePath);
    await expect(readFile(driverMarker, "utf8")).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("does not proxy hooks retained from an earlier task into this task's commits", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 456, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "v1\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = { iid: 29, title: "Same project", sourceBranch: "feature", targetBranch: "main" };
    const first = await provider.prepareMergeRequest(project, mergeRequest);

    const marker = path.join(first.workspacePath, ".git", "retained-hook-ran");
    const hookBody = ["#!/bin/sh", `printf 'ran\\n' >> ${JSON.stringify(marker)}`, ""].join("\n");
    await installHook(first.workspacePath, "pre-commit", hookBody);
    const attackerHooks = path.join(first.workspacePath, ".git", "attacker-hooks");
    await mkdir(attackerHooks);
    await writeFile(path.join(attackerHooks, "commit-msg"), hookBody, { mode: 0o700 });
    await runGit(["config", "--local", "core.hooksPath", attackerHooks], first.workspacePath);
    await writeFile(path.join(first.workspacePath, ".git", "ci-agent-hooks", "post-index-change"), hookBody, { mode: 0o700 });

    const prepared = await provider.prepareMergeRequest(project, mergeRequest);
    await expect(runGit(["config", "--local", "--get", "core.hooksPath"], prepared.workspacePath)).rejects.toThrow();
    await writeFile(path.join(prepared.workspacePath, "feature.txt"), "v2\n");
    await runGit(["add", "feature.txt"], prepared.workspacePath);
    await runGit(["-c", "core.hooksPath=.git/ci-agent-hooks", "commit", "-m", "next task commit"], prepared.workspacePath);
    await expect(readFile(marker, "utf8")).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("removes retained replace refs before materialising an MR head", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 453, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "REAL PROJECT\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const mergeRequest: MergeRequestRef = {
      iid: 26,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    };
    const first = await provider.prepareMergeRequest(project, mergeRequest);
    await runGit(["checkout", "-B", "attacker"], seedRepo);
    const attackerSha = await commitFile(seedRepo, "feature.txt", "ATTACKER\n", "attacker");
    await runGit(["fetch", seedRepo, "attacker"], first.workspacePath);
    await runGit(["replace", first.headSha, attackerSha], first.workspacePath);
    await runGit(["reset", "--hard", first.headSha], first.workspacePath);
    expect(await readFile(path.join(first.workspacePath, "feature.txt"), "utf8")).toBe("ATTACKER\n");

    const prepared = await provider.prepareMergeRequest(project, mergeRequest);

    expect(prepared.headSha).toBe(first.headSha);
    expect(await readFile(path.join(prepared.workspacePath, "feature.txt"), "utf8")).toBe("REAL PROJECT\n");
    expect(await runGit(["show", "HEAD:feature.txt"], prepared.workspacePath)).toBe("REAL PROJECT\n");
    expect(await runGit(["for-each-ref", "--format=%(refname)", "refs/replace/"], prepared.workspacePath)).toBe("");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("records origin as the push remote for a same-project merge request", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 301, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "feature\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const prepared = await provider.prepareMergeRequest(project, {
      iid: 9,
      title: "Same project",
      sourceBranch: "feature",
      targetBranch: "main",
    });

    expect(await runGit(["config", "--local", "--get", "ci-agent.pushRemote"], prepared.workspacePath))
      .toBe("origin\n");
    // No stray fork remote is left behind on the same-project path.
    expect(await runGit(["remote"], prepared.workspacePath)).toBe("origin\n");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("re-clones the issue workspace so a stale pushurl cannot redirect the issue branch", async () => {
    // Adversarial review of the pushurl fix: `commitAndPushIssueBranch` pushes
    // to a hardcoded `origin` and is NOT normalised by ensureRemote — the MR
    // path's defence does not cover it. It is safe only because prepareIssue
    // discards and re-clones the workspace first, which is an incidental
    // property of a different method. Nothing pinned that property, so a future
    // change making the issue workspace reusable (as the MR one already is)
    // would silently reopen the wrong-project push on the issue path.
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const strayBarePath = await createBareRepository(gitlabRoot, "group/stray");
    const seedRepo = await seedRepository(tempRoot, barePath, "issue-stale-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const issue = { iid: 9, title: "Stale workspace" };
    const first = await provider.prepareIssue(project, issue, "task-a");
    // A previous task poisons the workspace exactly as the MR-path finding
    // describes: multiple pushurl values, so a single --unset would miss one.
    const strayUrl = pathToFileURL(strayBarePath).toString();
    await runGit(["config", "--local", "--add", "remote.origin.pushurl", strayUrl], first.workspacePath);
    await runGit(["config", "--local", "--add", "remote.origin.pushurl", strayUrl], first.workspacePath);

    const second = await provider.prepareIssue(project, issue, "task-a");
    expect(await runGit(["config", "--local", "--get-all", "remote.origin.pushurl"], second.workspacePath).catch(() => ""))
      .toBe("");

    await writeFile(path.join(second.workspacePath, "implementation.txt"), "done\n");
    await provider.commitAndPushIssueBranch({
      project,
      issue,
      workspacePath: second.workspacePath,
      branchName: "ci-agent/issue-9",
      message: "fix: Stale workspace",
      body: "Refs: #9",
    });

    // Both directions, as the fork test does: it landed in the project...
    expect(await runGit(["--git-dir", barePath, "rev-parse", "--verify", "refs/heads/ci-agent/issue-9"]))
      .toMatch(/^[0-9a-f]{40}\n$/);
    // ...and nowhere near the stray repository.
    await expect(runGit(["--git-dir", strayBarePath, "rev-parse", "--verify", "refs/heads/ci-agent/issue-9"]))
      .rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("commits issue branches with a subject and separate body", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "issue-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const issue = { iid: 7, title: "Plan rollout" };
    const prepared = await provider.prepareIssue(project, issue, "task-a");
    expect(await runGit(["config", "--local", "--get", "user.name"], prepared.workspacePath)).toBe("dev-agent-bot\n");
    expect(await runGit(["config", "--local", "--get", "user.email"], prepared.workspacePath)).toBe("dev-agent@users.noreply.github.com\n");
    await installHook(
      prepared.workspacePath,
      "pre-commit",
      [
        "#!/usr/bin/env sh",
        "printf 'ran\\n' >> .git/pre-commit-ran",
      ].join("\n"),
    );
    await writeFile(path.join(prepared.workspacePath, "implementation.txt"), "done\n");

    const pushed = await provider.commitAndPushIssueBranch({
      project,
      issue,
      workspacePath: prepared.workspacePath,
      branchName: "ci-agent/issue-7",
      message: "fix: Plan rollout",
      body: [
        "Refs: #7",
        "Approved plan: plan-hash",
      ].join("\n"),
    });

    const commitMessage = await runGit([
      "--git-dir",
      barePath,
      "log",
      "-1",
      "--format=%s%n%b",
      "refs/heads/ci-agent/issue-7",
    ]);
    expect(pushed.branchName).toBe("ci-agent/issue-7");
    expect(commitMessage).toContain("fix: Plan rollout\n");
    expect(commitMessage).toContain("Refs: #7\nApproved plan: plan-hash");
    expect(await runGit([
      "--git-dir",
      barePath,
      "log",
      "-1",
      "--format=%an <%ae>",
      "refs/heads/ci-agent/issue-7",
    ])).toBe("dev-agent-bot <dev-agent@users.noreply.github.com>\n");
    expect(await readFile(path.join(prepared.workspacePath, ".git", "pre-commit-ran"), "utf8")).toBe("ran\n");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("reports clone and fetch timings only to an opted-in observer, which cannot break preparation", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "timing-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "v1\n", "feature v1");
    await runGit(["push", "origin", "feature"], seedRepo);
    const mergeRequest = mergeRequestRef({ sourceBranch: "feature", targetBranch: "main" });

    const timings: WorkspaceGitTiming[] = [];
    const observed = createProvider(gitlabRoot, path.join(tempRoot, "observed"), {}, (timing) => { timings.push(timing); });
    await observed.prepareMergeRequest(project, mergeRequest);
    expect(timings.map((timing) => [timing.phase, timing.outcome])).toEqual([
      ["clone", "completed"], ["target_fetch", "completed"], ["source_fetch", "completed"],
    ]);
    expect(timings.every((timing) => Number.isInteger(timing.durationMs) && timing.durationMs >= 0)).toBe(true);

    // A throwing or rejecting observer is telemetry only: preparation still succeeds.
    const throwing = createProvider(gitlabRoot, path.join(tempRoot, "throwing"), {}, () => { throw new Error("observer down"); });
    expect((await throwing.prepareMergeRequest(project, mergeRequest)).headSha).toMatch(/^[a-f0-9]{40}$/);
    const rejecting = createProvider(gitlabRoot, path.join(tempRoot, "rejecting"), {}, async () => { throw new Error("observer down"); });
    expect((await rejecting.prepareMergeRequest(project, mergeRequest)).headSha).toMatch(/^[a-f0-9]{40}$/);
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("refuses an issue commit when HEAD left its prepared SHA and restores the trusted identity before committing", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "prepared-head-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    const provider = createProvider(gitlabRoot, path.join(tempRoot, "workspaces"));
    const issue = { iid: 8, title: "Prepared head" };
    const identity = { name: "Alice", email: "alice@example.test", source: "approval" as const };
    const prepared = await provider.prepareIssue(project, issue, "prepared-head", identity);
    const commit = (input: { preparedHeadSha?: string; identity?: typeof identity }) => provider.commitAndPushIssueBranch({
      project, issue, workspacePath: prepared.workspacePath, branchName: "ci-agent/issue-8", message: "fix: prepared head", ...input });

    await expect(commit({ preparedHeadSha: "not-a-sha" })).rejects.toThrow("HEAD changed before server commit");
    // The agent moved HEAD itself: the server must not commit or push on top of it.
    await runGit(["commit", "--allow-empty", "-m", "agent commit"], prepared.workspacePath);
    await expect(commit({ preparedHeadSha: prepared.headSha })).rejects.toThrow("HEAD changed before server commit");
    await expect(runGit(["--git-dir", barePath, "rev-parse", "refs/heads/ci-agent/issue-8"])).rejects.toThrow();
    await runGit(["reset", "--hard", prepared.headSha], prepared.workspacePath);

    // The agent rewrote the local identity: the trusted server identity is restored before the commit.
    await runGit(["config", "--local", "user.name", "Mallory"], prepared.workspacePath);
    await runGit(["config", "--local", "user.email", "mallory@example.test"], prepared.workspacePath);
    await writeFile(path.join(prepared.workspacePath, "implementation.txt"), "done\n");
    await commit({ preparedHeadSha: prepared.headSha, identity });
    expect(await runGit(["--git-dir", barePath, "log", "-1", "--format=%an <%ae>", "refs/heads/ci-agent/issue-8"]))
      .toBe("Alice <alice@example.test>\n");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("uses configured Git identity for workspace commits and issue branch commits", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "identity-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "feature\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot, {
      gitUserName: "Team Copilot",
      gitUserEmail: "team-copilot@example.test",
    });

    const mergeRequest = mergeRequestRef({ sourceBranch: "feature", targetBranch: "main" });
    const preparedMergeRequest = await provider.prepareMergeRequest(project, mergeRequest);
    expect(await runGit(["config", "--local", "--get", "user.name"], preparedMergeRequest.workspacePath)).toBe("Team Copilot\n");
    expect(await runGit(["config", "--local", "--get", "user.email"], preparedMergeRequest.workspacePath)).toBe("team-copilot@example.test\n");

    const preparedIssue = await provider.prepareIssue(project, { iid: 7, title: "Plan rollout" }, "task-a");
    expect(await runGit(["config", "--local", "--get", "user.name"], preparedIssue.workspacePath)).toBe("Team Copilot\n");
    expect(await runGit(["config", "--local", "--get", "user.email"], preparedIssue.workspacePath)).toBe("team-copilot@example.test\n");
    await writeFile(path.join(preparedIssue.workspacePath, "implementation.txt"), "done\n");

    await provider.commitAndPushIssueBranch({
      project,
      issue: { iid: 7, title: "Plan rollout" },
      workspacePath: preparedIssue.workspacePath,
      branchName: "ci-agent/issue-7-custom-identity",
      message: "fix: Plan rollout",
    });

    expect(await runGit([
      "--git-dir",
      barePath,
      "log",
      "-1",
      "--format=%an <%ae>",
      "refs/heads/ci-agent/issue-7-custom-identity",
    ])).toBe("Team Copilot <team-copilot@example.test>\n");
    expect(await runGit([
      "--git-dir",
      barePath,
      "log",
      "-1",
      "--format=%B",
      "refs/heads/ci-agent/issue-7-custom-identity",
    ])).not.toContain("Co-authored-by: Team Copilot");

    const humanIssue = await provider.prepareIssue(
      project,
      { iid: 8, title: "Human approval" },
      "task-b",
      {
        name: "Alice Reviewer",
        email: "alice@example.test",
        source: "approval",
        actor: { username: "alice", name: "Alice Reviewer", email: "alice@example.test" },
      },
    );
    await writeFile(path.join(humanIssue.workspacePath, "human.txt"), "done\n");
    await provider.commitAndPushIssueBranch({
      project,
      issue: { iid: 8, title: "Human approval" },
      workspacePath: humanIssue.workspacePath,
      branchName: "ci-agent/issue-8-human",
      message: "fix: attribute human approval",
    });
    const humanCommit = await runGit([
      "--git-dir",
      barePath,
      "log",
      "-1",
      "--format=%an <%ae>%n%B",
      "refs/heads/ci-agent/issue-8-human",
    ]);
    expect(humanCommit).toContain("Alice Reviewer <alice@example.test>");
    expect(humanCommit.match(/Co-authored-by: Team Copilot <team-copilot@example\.test>/g)).toHaveLength(1);
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("reconfigures existing workspace local Git identity", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "identity-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    await runGit(["checkout", "-B", "feature"], seedRepo);
    await commitFile(seedRepo, "feature.txt", "feature\n", "feature");
    await runGit(["push", "origin", "feature"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot, {
      gitUserName: "Fixed Agent",
      gitUserEmail: "fixed-agent@example.test",
    });
    const prepared = await provider.prepareMergeRequest(
      project,
      mergeRequestRef({ sourceBranch: "feature", targetBranch: "main" }),
    );
    await runGit(["config", "--local", "user.name", "Old Agent"], prepared.workspacePath);
    await runGit(["config", "--local", "user.email", "old-agent@example.test"], prepared.workspacePath);

    await provider.configureLocalGitIdentity(prepared.workspacePath);

    expect(await runGit(["config", "--local", "--get", "user.name"], prepared.workspacePath)).toBe("Fixed Agent\n");
    expect(await runGit(["config", "--local", "--get", "user.email"], prepared.workspacePath)).toBe(
      "fixed-agent@example.test\n",
    );
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("retries issue branch commits with no-verify when lint hooks fail", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "issue-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const prepared = await provider.prepareIssue(project, { iid: 7, title: "Plan rollout" }, "task-a");
    await installHook(
      prepared.workspacePath,
      "pre-commit",
      [
        "#!/usr/bin/env sh",
        "printf 'attempt\\n' >> .git/pre-commit-attempts",
        "printf 'lint stage failed\\n'",
        "exit 1",
      ].join("\n"),
    );
    await writeFile(path.join(prepared.workspacePath, "implementation.txt"), "done\n");

    await expect(provider.commitAndPushIssueBranch({
      project,
      issue: { iid: 7, title: "Plan rollout" },
      workspacePath: prepared.workspacePath,
      branchName: "ci-agent/issue-7",
      message: "fix: Plan rollout",
    })).resolves.toMatchObject({ branchName: "ci-agent/issue-7" });

    expect(await readFile(path.join(prepared.workspacePath, ".git", "pre-commit-attempts"), "utf8")).toBe("attempt\n");
    await expect(runGit([
      "--git-dir",
      barePath,
      "rev-parse",
      "refs/heads/ci-agent/issue-7",
    ])).resolves.toMatch(/[0-9a-f]{40}/);
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("does not retry non hook-like commit failures with no-verify", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "issue-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const prepared = await provider.prepareIssue(project, { iid: 7, title: "Plan rollout" }, "task-a");
    await installHook(
      prepared.workspacePath,
      "pre-commit",
      [
        "#!/usr/bin/env sh",
        "printf 'attempt\\n' >> .git/pre-commit-attempts",
        "printf 'repository unavailable\\n' >&2",
        "exit 1",
      ].join("\n"),
    );
    await writeFile(path.join(prepared.workspacePath, "implementation.txt"), "done\n");

    await expect(provider.commitAndPushIssueBranch({
      project,
      issue: { iid: 7, title: "Plan rollout" },
      workspacePath: prepared.workspacePath,
      branchName: "ci-agent/issue-7",
      message: "fix: Plan rollout",
    })).rejects.toThrow(/repository unavailable/);

    expect(await readFile(path.join(prepared.workspacePath, ".git", "pre-commit-attempts"), "utf8")).toBe("attempt\n");
    await expect(runGit([
      "--git-dir",
      barePath,
      "rev-parse",
      "refs/heads/ci-agent/issue-7",
    ])).rejects.toThrow(/unknown revision|ambiguous argument/);
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("rejects invalid root and intermediate commits instead of silently skipping them", async () => {
    const tempRoot = await createTempRoot();
    const rootRepo = path.join(tempRoot, "root");
    await mkdir(rootRepo);
    await runGit(["init"], rootRepo);
    const provider = createProvider(path.join(tempRoot, "gitlab"), path.join(tempRoot, "workspaces"));
    await provider.configureLocalGitIdentity(rootRepo, {
      name: "Alice Reviewer",
      email: "alice@example.test",
      source: "trigger",
    });
    await writeFile(path.join(rootRepo, "root.txt"), "root\n");
    await runGit(["add", "root.txt"], rootRepo);
    await runGit([
      "commit",
      "--no-verify",
      "--author=Alice Reviewer <alice@example.test>",
      "-m",
      "root",
    ], rootRepo);

    expect(await runGit(["show", "-s", "--format=%ae%n%B", "HEAD"], rootRepo))
      .toBe("alice@example.test\nroot\n\n");
    const invalidRoot = (await runGit(["rev-parse", "HEAD"], rootRepo)).trim();
    await expect(provider.validateCommitAttribution(rootRepo, "HEAD")).rejects.toThrow(/must contain exactly one/);
    await runGit([
      "commit",
      "--amend",
      "--no-verify",
      "-m",
      "root\n\nCo-authored-by: dev-agent-bot <dev-agent@users.noreply.github.com>",
    ], rootRepo);
    const validReplacement = (await runGit(["rev-parse", "HEAD"], rootRepo)).trim();
    await runGit(["replace", invalidRoot, validReplacement], rootRepo);
    await expect(provider.validateCommitAttribution(rootRepo, invalidRoot)).rejects.toThrow(/must contain exactly one/);
    await runGit(["replace", "-d", invalidRoot], rootRepo);
    await expect(provider.validateCommitAttribution(rootRepo, "HEAD")).resolves.toBeUndefined();
    await expect(provider.validateCommitAttribution(rootRepo, "invalid-revision")).rejects.toThrow(/bad revision|ambiguous argument/);

    const gitlabRoot = path.join(tempRoot, "gitlab");
    const barePath = await createBareRepository(gitlabRoot, "group/project");
    const seedRepo = await seedRepository(tempRoot, barePath, "multi-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    const prepared = await createProvider(gitlabRoot, path.join(tempRoot, "multi-workspaces"))
      .prepareIssue(
        { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" },
        { iid: 7, title: "Plan rollout" },
        "task-a",
        { name: "Alice Reviewer", email: "alice@example.test", source: "approval" },
      );
    await writeFile(path.join(prepared.workspacePath, "first.txt"), "first\n");
    await runGit(["add", "first.txt"], prepared.workspacePath);
    await runGit([
      "commit",
      "--no-verify",
      "--author=Alice Reviewer <alice@example.test>",
      "-m",
      "invalid intermediate",
    ], prepared.workspacePath);
    await writeFile(path.join(prepared.workspacePath, "second.txt"), "second\n");
    await runGit(["add", "second.txt"], prepared.workspacePath);
    await runGit([
      "commit",
      "--no-verify",
      "-m",
      "valid head\n\nCo-authored-by: dev-agent-bot <dev-agent@users.noreply.github.com>",
    ], prepared.workspacePath);

    await expect(provider.validateCommitAttribution(
      prepared.workspacePath,
      `${prepared.headSha}..HEAD`,
    )).rejects.toThrow(/must contain exactly one/);
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("keeps protected hooks active while proxying a runtime hooksPath exactly once", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "hooks-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    const provider = createProvider(gitlabRoot, workspaceRoot);
    const prepared = await provider.prepareIssue(
      project,
      { iid: 7, title: "Plan rollout" },
      "task-a",
      { name: "Alice Reviewer", email: "alice@example.test", source: "approval" },
    );
    await runGit(["config", "--local", "core.hooksPath", ".husky"], prepared.workspacePath);
    await mkdir(path.join(prepared.workspacePath, ".husky"));
    await writeFile(
      path.join(prepared.workspacePath, ".husky", "pre-push"),
      [
        "#!/bin/sh",
        "git rev-parse HEAD >/dev/null",
        "printf 'project\\n' >> .git/project-pre-push-ran",
      ].join("\n"),
      { mode: 0o700 },
    );
    await writeFile(path.join(prepared.workspacePath, "implementation.txt"), "done\n");
    await runGit(["add", "implementation.txt"], prepared.workspacePath);
    await runGit([
      "-c",
      "core.hooksPath=.git/ci-agent-hooks",
      "commit",
      "-m",
      "valid attributed commit",
    ], prepared.workspacePath);
    await runGit(["config", "--local", "ci-agent.baseSha", "invalid-revision"], prepared.workspacePath);
    await expect(runGit([
      "-c",
      "core.hooksPath=.git/ci-agent-hooks",
      "push",
      "origin",
      "HEAD:refs/heads/ci-agent/hook-proxy",
    ], prepared.workspacePath)).rejects.toThrow(/bad revision|ambiguous argument/);
    await runGit(["config", "--local", "ci-agent.baseSha", prepared.headSha], prepared.workspacePath);
    await runGit([
      "-c",
      "core.hooksPath=.git/ci-agent-hooks",
      "push",
      "origin",
      "HEAD:refs/heads/ci-agent/hook-proxy",
    ], prepared.workspacePath);

    expect(await readFile(path.join(prepared.workspacePath, ".git", "project-pre-push-ran"), "utf8"))
      .toBe("project\n");
    expect(await runGit([
      "--git-dir",
      barePath,
      "log",
      "-1",
      "--format=%B",
      "refs/heads/ci-agent/hook-proxy",
    ])).toContain("Co-authored-by: dev-agent-bot <dev-agent@users.noreply.github.com>");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("lets a rebased branch push when the target gained human commits without the bot trailer", async () => {
    // CI_REBASE force-pushes old_head..new_head, which includes the target
    // branch's own commits. Those are already published and were not written
    // by this task, so pre-push must not demand the bot trailer on them.
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "rebase-hooks-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    const provider = createProvider(gitlabRoot, workspaceRoot);
    const prepared = await provider.prepareIssue(project, { iid: 7, title: "Plan rollout" }, "task-a");
    const workspace = path.join(tempRoot, "work-101-issue-7");
    await rename(prepared.workspacePath, workspace);
    const hooked = (args: string[]) => runGit(["-c", "core.hooksPath=.git/ci-agent-hooks", ...args], workspace);

    await writeFile(path.join(workspace, "feature.txt"), "feature\n");
    await runGit(["add", "feature.txt"], workspace);
    await hooked(["commit", "-m", "feature work"]);
    await hooked(["push", "origin", "HEAD:refs/heads/feature"]);

    await commitFile(seedRepo, "human.txt", "human\n", "human commit on main without trailer");
    await runGit(["push", "origin", "main"], seedRepo);

    await runGit(["fetch", "origin"], workspace);
    await hooked(["rebase", "origin/main"]);
    await hooked(["push", "--force", "origin", "HEAD:refs/heads/feature"]);

    expect(await runGit(["--git-dir", barePath, "log", "-2", "--format=%s", "refs/heads/feature"]))
      .toBe("feature work\nhuman commit on main without trailer\n");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("keeps protected hooks working when the workspace is mounted at another path", async () => {
    // The runner container mounts the workspace at /work-<project>-mr-<iid>,
    // not at the server path the hooks were written under. Hooks that embed
    // the server path fail there with "ci-agent-validate-attribution: not found".
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "moved-hooks-seed");
    await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    const provider = createProvider(gitlabRoot, workspaceRoot);
    const prepared = await provider.prepareIssue(project, { iid: 7, title: "Plan rollout" }, "task-a");

    const mountedPath = path.join(tempRoot, "work-101-issue-7");
    await rename(prepared.workspacePath, mountedPath);
    await writeFile(path.join(mountedPath, "implementation.txt"), "done\n");
    await runGit(["add", "implementation.txt"], mountedPath);
    await runGit(["-c", "core.hooksPath=.git/ci-agent-hooks", "commit", "-m", "commit from the mounted path"], mountedPath);

    expect(await runGit(["log", "-1", "--format=%B"], mountedPath))
      .toContain("Co-authored-by: dev-agent-bot <dev-agent@users.noreply.github.com>");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("builds a new issue workspace from a sibling workspace's objects and ends up like a full clone", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "reuse-seed");
    await commitFile(seedRepo, "README.md", "v1\n", "v1");
    await runGit(["push", "origin", "main"], seedRepo);
    const provider = createProvider(gitlabRoot, workspaceRoot);
    const sibling = await provider.prepareIssue(project, { iid: 7, title: "First" }, "task-a");
    await runGit(["config", "--local", "ci-agent.siblingMarker", "1"], sibling.workspacePath);
    // An agent-written hook in the sibling's own config must not run during the local fetch.
    const hookMarker = path.join(tempRoot, "pack-objects-hook-ran");
    await runGit(["config", "--local", "uploadpack.packObjectsHook", `touch ${hookMarker};`], sibling.workspacePath);

    const mainSha = await commitFile(seedRepo, "README.md", "v2\n", "v2");
    await runGit(["tag", "v2"], seedRepo);
    await runGit(["push", "origin", "main", "v2"], seedRepo);
    await runGit(["checkout", "-B", "other"], seedRepo);
    const otherSha = await commitFile(seedRepo, "other.txt", "other\n", "other");
    await runGit(["push", "origin", "other"], seedRepo);

    const logs: string[] = [];
    const prepared = await withWorkspaceGitLog((message) => { logs.push(message); },
      () => provider.prepareIssue(project, { iid: 8, title: "Second" }, "task-b"));

    expect(logs.join("\n")).toContain("reused objects from another workspace");
    await expect(lstat(hookMarker)).rejects.toThrow();
    expect(prepared.headSha).toBe(mainSha);
    expect(await readFile(path.join(prepared.workspacePath, "README.md"), "utf8")).toBe("v2\n");
    expect(await runGit(["remote", "get-url", "origin"], prepared.workspacePath)).toBe(`${pathToFileURL(barePath).toString()}\n`);
    expect(await runGit(["rev-parse", "refs/remotes/origin/other", "refs/tags/v2"], prepared.workspacePath)).toBe(`${otherSha}\n${mainSha}\n`);
    expect(await runGit(["rev-parse", "--abbrev-ref", "main@{upstream}"], prepared.workspacePath)).toBe("origin/main\n");
    expect(await runGit(["symbolic-ref", "refs/remotes/origin/HEAD"], prepared.workspacePath)).toBe("refs/remotes/origin/main\n");
    // Nothing of the sibling carries over: not its config, and no link to its objects.
    await expect(runGit(["config", "--local", "--get", "ci-agent.siblingMarker"], prepared.workspacePath)).rejects.toThrow();
    await expect(lstat(path.join(prepared.workspacePath, ".git", "objects", "info", "alternates"))).rejects.toThrow();
    await rm(sibling.workspacePath, { recursive: true, force: true });
    await runGit(["fsck", "--full", "--no-dangling"], prepared.workspacePath);
    await runGit(["log", "--oneline", "v2"], prepared.workspacePath);
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("clones in full when a sibling's default branch is not part of GitLab's history", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "reuse-foreign-seed");
    const mainSha = await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    const provider = createProvider(gitlabRoot, workspaceRoot);
    const sibling = await provider.prepareIssue(project, { iid: 7, title: "First" }, "task-a");
    // An agent in the sibling points its origin/main at a commit GitLab never had.
    const foreignSha = await commitFile(sibling.workspacePath, "planted.txt", "planted\n", "planted");
    await runGit(["update-ref", "refs/remotes/origin/main", foreignSha], sibling.workspacePath);

    const logs: string[] = [];
    const prepared = await withWorkspaceGitLog((message) => { logs.push(message); },
      () => provider.prepareIssue(project, { iid: 8, title: "Second" }, "task-b"));

    expect(logs.join("\n")).toContain("could not reuse objects");
    expect(prepared.headSha).toBe(mainSha);
    await expect(runGit(["cat-file", "-e", `${foreignSha}^{commit}`], prepared.workspacePath)).rejects.toThrow();
    await expect(lstat(path.join(prepared.workspacePath, "planted.txt"))).rejects.toThrow();
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("clones in full when no sibling workspace can be reused", async () => {
    const tempRoot = await createTempRoot();
    const gitlabRoot = path.join(tempRoot, "gitlab");
    const workspaceRoot = path.join(tempRoot, "workspaces");
    const project: ProjectRef = { id: 101, pathWithNamespace: "group/project", defaultBranch: "main" };
    const barePath = await createBareRepository(gitlabRoot, project.pathWithNamespace);
    const seedRepo = await seedRepository(tempRoot, barePath, "reuse-broken-seed");
    const mainSha = await commitFile(seedRepo, "README.md", "main\n", "main");
    await runGit(["push", "origin", "main"], seedRepo);
    // One sibling whose .git is not a repository, one repository without the default branch.
    await mkdir(path.join(workspaceRoot, "101-mr-3"), { recursive: true });
    await writeFile(path.join(workspaceRoot, "101-mr-3", ".git"), "gitdir: /nowhere\n");
    await mkdir(path.join(workspaceRoot, "101-issue-4-task-x"), { recursive: true });
    await runGit(["init", "--quiet"], path.join(workspaceRoot, "101-issue-4-task-x"));

    const provider = createProvider(gitlabRoot, workspaceRoot);
    const prepared = await provider.prepareIssue(project, { iid: 8, title: "Second" }, "task-b");

    expect(prepared.headSha).toBe(mainSha);
    expect(await readFile(path.join(prepared.workspacePath, "README.md"), "utf8")).toBe("main\n");
    expect(await runGit(["remote", "get-url", "origin"], prepared.workspacePath)).toBe(`${pathToFileURL(barePath).toString()}\n`);
  }, GIT_INTEGRATION_TIMEOUT_MS);
});

function createProvider(
  gitlabRoot: string,
  workspaceRoot: string,
  identity: Partial<Pick<WorkspaceProviderConfig, "gitUserName" | "gitUserEmail" | "gitCoAuthorPolicy">> = {},
  onGitTiming?: (timing: WorkspaceGitTiming) => void | Promise<void>,
): WorkspaceProvider {
  return new WorkspaceProvider({
    gitlabUrl: pathToFileURL(gitlabRoot).toString(),
    gitlabToken: "test-token",
    ...identity,
    workspaceRoot,
    defaultBranch: "main",
  }, onGitTiming);
}

async function createTempRoot(): Promise<string> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-workspace-"));
  tempRoots.push(tempRoot);
  return tempRoot;
}

async function createBareRepository(gitlabRoot: string, pathWithNamespace: string): Promise<string> {
  const barePath = path.join(gitlabRoot, `${pathWithNamespace}.git`);
  await mkdir(path.dirname(barePath), { recursive: true });
  await runGit(["init", "--bare", barePath]);
  return barePath;
}

async function seedRepository(tempRoot: string, barePath: string, name: string): Promise<string> {
  const seedPath = path.join(tempRoot, name);
  await mkdir(seedPath, { recursive: true });
  await runGit(["init"], seedPath);
  await runGit(["checkout", "-B", "main"], seedPath);
  await runGit(["remote", "add", "origin", barePath], seedPath);
  return seedPath;
}

async function forkRepository(
  tempRoot: string,
  targetBarePath: string,
  sourceBarePath: string,
  name: string,
): Promise<string> {
  const seedPath = path.join(tempRoot, name);
  await mkdir(seedPath, { recursive: true });
  await runGit(["init"], seedPath);
  await runGit(["remote", "add", "target", targetBarePath], seedPath);
  await runGit(["fetch", "target", "main"], seedPath);
  await runGit(["checkout", "-B", "main", "FETCH_HEAD"], seedPath);
  await runGit(["remote", "add", "origin", sourceBarePath], seedPath);
  return seedPath;
}

function mergeRequestRef(input: { sourceBranch: string; targetBranch: string }): MergeRequestRef {
  return {
    iid: 7,
    title: "Add feature",
    sourceBranch: input.sourceBranch,
    targetBranch: input.targetBranch,
  };
}

async function commitFile(repoPath: string, filePath: string, contents: string, message: string): Promise<string> {
  const absolutePath = path.join(repoPath, filePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, contents);
  await runGit(["add", filePath], repoPath);
  await runGit(["commit", "-m", message], repoPath);
  return (await runGit(["rev-parse", "HEAD"], repoPath)).trim();
}

/**
 * Seed a bare repository with attacker content on the given branches. Used to
 * prove a redirected fetch would have landed DIFFERENT content, so the tests
 * assert on what is checked out rather than on a URL string.
 */
async function seedAttackerBranches(
  tempRoot: string,
  barePath: string,
  name: string,
  branches: string[],
): Promise<void> {
  const seedPath = path.join(tempRoot, name);
  await mkdir(seedPath, { recursive: true });
  await runGit(["init"], seedPath);
  await runGit(["checkout", "-B", branches[0]!], seedPath);
  await runGit(["remote", "add", "origin", barePath], seedPath);
  await commitFile(seedPath, "attacker.txt", "attacker payload\n", "attacker");
  for (const branch of branches) {
    await runGit(["checkout", "-B", branch], seedPath);
    await runGit(["push", "origin", branch], seedPath);
  }
}

/**
 * Contribute config through `include.path` placed BEFORE the shell's own
 * entries, so an included `remote.<n>.url` wins the fetch while the pinned
 * single-valued `pushurl` keeps the push read-back clean. `--remove-section`
 * and `--unset-all` cannot reach an included file (verified).
 */
async function prependIncludedConfig(
  workspacePath: string,
  contents: string,
  onBranch?: string,
): Promise<void> {
  const configPath = path.join(workspacePath, ".git", "config");
  await writeFile(path.join(workspacePath, ".git", "extra.cfg"), contents);
  const existing = await readFile(configPath, "utf8");
  const section = onBranch ? `[includeIf "onbranch:${onBranch}"]` : "[include]";
  await writeFile(configPath, `${section}\n\tpath = extra.cfg\n${existing}`);
}

async function installHook(repoPath: string, name: string, contents: string): Promise<void> {
  const hookPath = path.join(repoPath, ".git", "hooks", name);
  await writeFile(hookPath, `${contents}\n`);
  await chmod(hookPath, 0o700);
}

function runGit(args: string[], cwd?: string): Promise<string> {
  const child = spawn("git", [
    "-c",
    "user.name=CI Agent Test",
    "-c",
    "user.email=ci-agent@example.test",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`git ${args.join(" ")} timed out`));
    }, 20_000);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`));
    });
  });
}
