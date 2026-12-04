import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { WorkspaceProvider } from "../apps/server/src/workspace.ts";

const execFileAsync = promisify(execFile);

/**
 * Every case here drives real `git` against a temp repo, so the budget has to
 * survive CI contention rather than an idle laptop. Measured: the heaviest
 * case (two clones for owner isolation) runs 2.2s locally and 10.8s on the
 * shared runner — it failed the previous 10s budget by 8%. Named like the
 * sibling git suite so the two stay comparable.
 */
const GIT_POLICY_TIMEOUT_MS = 30_000;

describe("WorkspaceProvider issue workspace policy hooks", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((tempRoot) => rm(tempRoot, { recursive: true, force: true })));
  });

  it("passes clean issue workspaces and discards them", async () => {
    const { provider, workspacePath, headSha } = await createGitWorkspace(tempRoots);

    await expect(provider.isWorkspaceDirty(workspacePath, headSha)).resolves.toBe(false);
    await provider.discardIssueWorkspace(workspacePath);

    await expect(access(workspacePath)).rejects.toMatchObject({ code: "ENOENT" });
  }, GIT_POLICY_TIMEOUT_MS);

  it("discards disposable issue workspaces when Git preparation fails", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-policy-"));
    tempRoots.push(tempRoot);
    const remoteRoot = path.join(tempRoot, "remotes");
    await createBareRemote(path.join(remoteRoot, "group", "project.git"));
    const workspacePath = path.join(tempRoot, "123-issue-7-task-a");
    const provider = new WorkspaceProvider({
      gitlabUrl: `file://${remoteRoot}`,
      gitlabToken: "token",
      workspaceRoot: tempRoot,
      defaultBranch: "main",
    });

    await expect(
      provider.prepareIssue(
        { id: 123, pathWithNamespace: "group/project", defaultBranch: "missing-branch" },
        { iid: 7, title: "Plan work" },
        "task-a",
      ),
    ).rejects.toThrow(/fetch|origin/i);
    await expect(access(workspacePath)).rejects.toMatchObject({ code: "ENOENT" });
  }, GIT_POLICY_TIMEOUT_MS);

  it("discards disposable issue workspaces when initial clone setup fails", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-policy-"));
    tempRoots.push(tempRoot);
    const remoteRoot = path.join(tempRoot, "remotes");
    const workspacePath = path.join(tempRoot, "123-issue-8-task-a");
    await mkdir(workspacePath, { recursive: true });
    await writeFile(path.join(workspacePath, "partial.txt"), "partial clone\n");
    const provider = new WorkspaceProvider({
      gitlabUrl: `file://${remoteRoot}`,
      gitlabToken: "token",
      workspaceRoot: tempRoot,
      defaultBranch: "main",
    });

    await expect(
      provider.prepareIssue(
        { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" },
        { iid: 8, title: "Plan work" },
        "task-a",
      ),
    ).rejects.toThrow(/clone|repository|No such/i);
    await expect(access(workspacePath)).rejects.toMatchObject({ code: "ENOENT" });
  }, GIT_POLICY_TIMEOUT_MS);

  it("uses non-persistent askpass credentials for Git operations", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-policy-"));
    tempRoots.push(tempRoot);
    const fakeBin = path.join(tempRoot, "bin");
    const logPath = path.join(tempRoot, "fake-git.log");
    await mkdir(fakeBin, { recursive: true });
    const fakeGit = path.join(fakeBin, "git");
    await writeFile(
      fakeGit,
      [
        "#!/usr/bin/env sh",
        "{",
        "  printf 'args=%s\\n' \"$*\"",
        "  printf 'askpass=%s\\n' \"${GIT_ASKPASS:-}\"",
        "  printf 'terminal=%s\\n' \"${GIT_TERMINAL_PROMPT:-}\"",
        "  printf 'username=%s\\n' \"${CI_AGENT_GIT_USERNAME:-}\"",
        "  printf 'password=%s\\n' \"${CI_AGENT_GIT_PASSWORD:-}\"",
        `} >> ${JSON.stringify(logPath)}`,
        "case \" $* \" in",
        "  *' clone '*) exit 42 ;;",
        "  *) exit 1 ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    await chmod(fakeGit, 0o700);
    const oldPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${path.delimiter}${oldPath ?? ""}`;
    try {
      const provider = new WorkspaceProvider({
        gitlabUrl: "https://gitlab.example",
        gitlabToken: "secret-token",
        gitlabUsername: "labmate",
        workspaceRoot: path.join(tempRoot, "workspaces"),
        defaultBranch: "main",
      });

      await expect(
        provider.prepareIssue(
          { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" },
          { iid: 8, title: "Plan work" },
          "task-a",
        ),
      ).rejects.toThrow(/git clone/);
    } finally {
      if (oldPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = oldPath;
      }
    }

    const log = await readFile(logPath, "utf8");
    expect(log).toContain(
      "args=-c core.hooksPath=/dev/null -c credential.helper= -c core.fsmonitor=false " +
      "clone --no-checkout https://gitlab.example/group/project.git",
    );
    expect(log).not.toContain("PRIVATE-TOKEN");
    expect(log).toContain("terminal=0");
    expect(log).toContain("username=labmate");
    expect(log).toContain("password=secret-token");
    const askPassPath = /^askpass=(.+)$/m.exec(log)?.[1];
    expect(askPassPath).toBeTruthy();
    await expect(access(askPassPath ?? "")).rejects.toMatchObject({ code: "ENOENT" });
  }, GIT_POLICY_TIMEOUT_MS);

  it("starts issue preparation from a fresh disposable workspace", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-policy-"));
    tempRoots.push(tempRoot);
    const remoteRoot = path.join(tempRoot, "remotes");
    const remotePath = path.join(remoteRoot, "group", "project.git");
    await createBareRemote(remotePath);
    const workspacePath = path.join(tempRoot, "123-issue-9-task-a");
    await runGit(tempRoot, ["init", workspacePath]);
    await writeFile(path.join(workspacePath, "stale.txt"), "left behind\n");
    await writeFile(path.join(workspacePath, ".gitignore"), "ignored.txt\n");
    await writeFile(path.join(workspacePath, "ignored.txt"), "ignored stale\n");
    const provider = new WorkspaceProvider({
      gitlabUrl: `file://${remoteRoot}`,
      gitlabToken: "token",
      workspaceRoot: tempRoot,
      defaultBranch: "main",
    });

    const prepared = await provider.prepareIssue(
      { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" },
      { iid: 9, title: "Plan work" },
      "task-a",
    );

    expect(prepared.workspacePath).toBe(workspacePath);
    await expect(access(path.join(workspacePath, "README.md"))).resolves.toBeUndefined();
    await expect(access(path.join(workspacePath, "stale.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(path.join(workspacePath, "ignored.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  }, GIT_POLICY_TIMEOUT_MS);

  it("keeps same-issue disposable workspaces isolated by owner id", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-policy-"));
    tempRoots.push(tempRoot);
    const remoteRoot = path.join(tempRoot, "remotes");
    const remotePath = path.join(remoteRoot, "group", "project.git");
    await createBareRemote(remotePath);
    const provider = new WorkspaceProvider({
      gitlabUrl: `file://${remoteRoot}`,
      gitlabToken: "token",
      workspaceRoot: tempRoot,
      defaultBranch: "main",
    });
    const project = { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" };
    const issue = { iid: 10, title: "Plan work" };

    const first = await provider.prepareIssue(project, issue, "task-a");
    const second = await provider.prepareIssue(project, issue, "task-b");
    await provider.discardIssueWorkspace(first.workspacePath);

    expect(first.workspacePath).toBe(path.join(tempRoot, "123-issue-10-task-a"));
    expect(second.workspacePath).toBe(path.join(tempRoot, "123-issue-10-task-b"));
    await expect(access(first.workspacePath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(path.join(second.workspacePath, "README.md"))).resolves.toBeUndefined();
  }, GIT_POLICY_TIMEOUT_MS);

  it("refuses to discard paths outside the workspace root", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-policy-"));
    tempRoots.push(tempRoot);
    const provider = new WorkspaceProvider({
      gitlabUrl: "https://gitlab.example",
      gitlabToken: "token",
      workspaceRoot: path.join(tempRoot, "root"),
      defaultBranch: "main",
    });

    await expect(provider.discardIssueWorkspace(tempRoot)).rejects.toThrow(/outside workspace root/i);
    await expect(provider.discardIssueWorkspace(path.join(tempRoot, "root"))).rejects.toThrow(/outside workspace root/i);
  });

  it("detects dirty issue workspaces", async () => {
    const { provider, workspacePath, headSha } = await createGitWorkspace(tempRoots);
    await writeFile(path.join(workspacePath, "plan.md"), "mutated plan\n");

    await expect(provider.isWorkspaceDirty(workspacePath, headSha)).resolves.toBe(true);
    await expect(provider.getWorkspaceChanges(workspacePath, headSha)).resolves.toMatchObject({
      entries: [
        {
          raw: "?? plan.md",
          status: "??",
          path: "plan.md",
        },
      ],
      headChanged: false,
      preparedHeadSha: headSha,
      currentHeadSha: headSha,
    });
  }, GIT_POLICY_TIMEOUT_MS);

  it("detects modified and staged tracked files as dirty", async () => {
    const { provider, workspacePath } = await createGitWorkspace(tempRoots);
    await writeFile(path.join(workspacePath, "plan.md"), "clean plan\n");
    await runGit(workspacePath, ["add", "plan.md"]);
    await commitAll(workspacePath, "seed plan");
    const trackedHeadSha = (await runGit(workspacePath, ["rev-parse", "HEAD"])).trim();

    await writeFile(path.join(workspacePath, "plan.md"), "mutated plan\n");
    await expect(provider.isWorkspaceDirty(workspacePath, trackedHeadSha)).resolves.toBe(true);
    await expect(provider.getWorkspaceChanges(workspacePath, trackedHeadSha)).resolves.toMatchObject({
      entries: [
        {
          raw: " M plan.md",
          status: "M",
          path: "plan.md",
        },
      ],
      headChanged: false,
    });
    await runGit(workspacePath, ["add", "plan.md"]);
    await expect(provider.isWorkspaceDirty(workspacePath, trackedHeadSha)).resolves.toBe(true);
    await expect(provider.getWorkspaceChanges(workspacePath, trackedHeadSha)).resolves.toMatchObject({
      entries: [
        {
          raw: "M  plan.md",
          status: "M",
          path: "plan.md",
        },
      ],
      headChanged: false,
    });
  }, GIT_POLICY_TIMEOUT_MS);

  it("detects committed issue workspace mutations as dirty", async () => {
    const { provider, workspacePath, headSha } = await createGitWorkspace(tempRoots);
    await writeFile(path.join(workspacePath, "plan.md"), "committed mutation\n");
    await runGit(workspacePath, ["add", "plan.md"]);
    await commitAll(workspacePath, "commit issue mutation");
    await expect(runGit(workspacePath, ["status", "--porcelain"])).resolves.toBe("");

    await expect(provider.isWorkspaceDirty(workspacePath, headSha)).resolves.toBe(true);
    const currentHeadSha = (await runGit(workspacePath, ["rev-parse", "HEAD"])).trim();
    await expect(provider.getWorkspaceChanges(workspacePath, headSha)).resolves.toMatchObject({
      entries: [],
      headChanged: true,
      preparedHeadSha: headSha,
      currentHeadSha,
    });
  }, GIT_POLICY_TIMEOUT_MS);
});

async function createGitWorkspace(tempRoots: string[]): Promise<{
  provider: WorkspaceProvider;
  workspacePath: string;
  headSha: string;
}> {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-policy-"));
  tempRoots.push(tempRoot);
  const workspacePath = path.join(tempRoot, "workspace");
  await runGit(tempRoot, ["init", "workspace"]);
  await writeFile(path.join(workspacePath, "README.md"), "base\n");
  await runGit(workspacePath, ["add", "README.md"]);
  await commitAll(workspacePath, "seed workspace");
  const headSha = (await runGit(workspacePath, ["rev-parse", "HEAD"])).trim();
  const provider = new WorkspaceProvider({
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    workspaceRoot: tempRoot,
    defaultBranch: "main",
  });
  return { provider, workspacePath, headSha };
}

async function createBareRemote(remotePath: string): Promise<void> {
  const sourcePath = path.join(path.dirname(remotePath), "source");
  await mkdir(path.dirname(remotePath), { recursive: true });
  await runGit(path.dirname(remotePath), ["init", "source"]);
  await writeFile(path.join(sourcePath, "README.md"), "base\n");
  await runGit(sourcePath, ["add", "README.md"]);
  await commitAll(sourcePath, "seed remote");
  await runGit(sourcePath, ["branch", "-M", "main"]);
  await runGit(path.dirname(remotePath), ["init", "--bare", remotePath]);
  await runGit(sourcePath, ["remote", "add", "origin", remotePath]);
  await runGit(sourcePath, ["push", "origin", "main"]);
}

async function commitAll(cwd: string, message: string): Promise<void> {
  await runGit(cwd, [
    "-c",
    "user.name=CI Agent",
    "-c",
    "user.email=ci-agent@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    message,
  ]);
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout;
}
