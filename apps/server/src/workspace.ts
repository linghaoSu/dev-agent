import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

import { DEFAULT_AGENT_GIT_USER_EMAIL, DEFAULT_AGENT_GIT_USER_NAME } from "./agent-git-identity.ts";
import type { IssueRef, MergeRequestRef, ProjectRef } from "@ci-agent/shared";
import type { GitIdentity } from "./actor-identity.ts";
import type { FrozenRebaseRefs } from "./rebase-task-payload.ts";
import { parseGitStatusPorcelain, type WorkspaceChangeSummary } from "./workspace-changes.ts";
import { logWorkspaceGit, withWorkspaceGitRetry } from "./workspace-git-retry.ts";

export interface WorkspaceProviderConfig {
  gitlabUrl: string;
  gitlabToken: string;
  gitlabUsername?: string;
  gitUserName?: string;
  gitUserEmail?: string;
  /**
   * Deployment-wide co-author policy for human-attributed agent commits.
   * `required` (default) appends exactly one bot `Co-authored-by` trailer;
   * `forbid` adds none and rejects any co-author metadata before push.
   */
  gitCoAuthorPolicy?: "required" | "forbid";
  workspaceRoot: string;
  defaultBranch: string;
}

interface GitAuth {
  boundedTransfer?: "fetch" | "bundle";
  token: string;
  username: string;
  hardenPreparation?: boolean;
  isolateConfig?: boolean;
}

export interface MrAttempt {
  taskId: string;
  runOwner: string;
}

export interface PreparedWorkspace {
  workspacePath: string;
  headSha: string;
}

export interface WorkspaceGitTiming {
  phase: "clone" | "target_fetch" | "source_fetch" | "commits_fetch";
  durationMs: number;
  outcome: "completed" | "failed";
}

export interface CommitAndPushIssueBranchInput {
  project: ProjectRef;
  issue: IssueRef;
  workspacePath: string;
  branchName: string;
  message: string;
  body?: string;
  /** Agent must leave HEAD at its prepared commit. */
  preparedHeadSha?: string;
  beforePush?(headSha: string, candidateTree: string): Promise<void>;
  /** Trusted server identity restored after Agent workspace edits. */
  identity?: GitIdentity;
  /** Override the push credential (e.g. the triggering user's OAuth token) instead of the bot token. */
  auth?: { token: string; username: string };
}

export interface VerifiedImplementationCommitInput {
  workspacePath: string;
  baseSha: string;
  candidateTree: string;
  approvedAt: string;
  identity: Pick<GitIdentity, "name" | "email">;
  subject: string;
  body: string;
}

export interface PublishVerifiedRebaseInput {
  workspacePath: string;
  sourceProject: ProjectRef;
  targetProject: ProjectRef;
  sourceBranch: string;
  targetBranch: string;
  sourceSha: string;
  targetSha: string;
  candidateSha: string;
  candidateTree: string;
  requireTargetAncestor?: boolean;
  auth: { token: string; username: string };
}

export interface CommitAndPushIssueBranchResult {
  branchName: string;
  headSha: string;
}

export const PROTECTED_GIT_HOOKS_PATH = ".git/ci-agent-hooks";
const PROXIED_GIT_HOOKS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "post-rewrite",
] as const;

const PREPARATION_GIT_ENV = /^(?:PATH|HOME|TMPDIR|TMP|TEMP|LANG|LANGUAGE|LC_.+)$/;
// Network-only values are inherited only by clone/fetch; checkout filters and
// other reused-config subprocesses receive neither them nor server secrets.
const PREPARATION_NETWORK_ENV = /^(?:HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|CURL_CA_BUNDLE|GIT_SSL_CAINFO|GIT_SSL_CAPATH)$/i;

export function protectedGitHooksEnv(): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: PROTECTED_GIT_HOOKS_PATH,
  };
}

export class WorkspaceProvider {
  constructor(private readonly config: WorkspaceProviderConfig,
    private readonly onGitTiming?: (timing: WorkspaceGitTiming) => void | Promise<void>) {}

  private async measureGit<T>(phase: WorkspaceGitTiming["phase"], operation: () => Promise<T>): Promise<T> {
    if (!this.onGitTiming) return operation();
    const started = performance.now();
    let outcome: WorkspaceGitTiming["outcome"] = "completed";
    try { return await operation(); }
    catch (error) { outcome = "failed"; throw error; }
    finally {
      // Telemetry must not delay preparation or replace its original result.
      try {
        void Promise.resolve(this.onGitTiming({ phase, durationMs: Math.max(0, Math.round(performance.now() - started)), outcome }))
          .catch(() => {});
      } catch { /* Observational only. */ }
    }
  }

  async prepareMergeRequest(
    project: ProjectRef,
    mergeRequest: MergeRequestRef,
    generation = 1,
    identity?: GitIdentity,
    attempt?: MrAttempt,
  ): Promise<PreparedWorkspace> {
    if (mergeRequest.targetProject && !isSameProject(mergeRequest.targetProject, project)) {
      throw new Error("merge request target project does not match task project");
    }
    const targetProject = project;
    if (mergeRequest.sourceProject && hasConflictingProjectIdentity(mergeRequest.sourceProject, targetProject)) {
      throw new Error("merge request source project conflicts with task project");
    }
    const sourceProject = mergeRequest.sourceProject ?? targetProject;
    const sourceRemote = isSameProject(sourceProject, targetProject) ? "origin" : "source";
    const sourceRef = remoteBranchRef(sourceRemote, mergeRequest.sourceBranch);
    const workspacePath = await this.ensureProjectWorkspace(
      targetProject,
      mergeRequestWorkspaceSuffix(mergeRequest.iid, generation) + attemptSuffix(attempt),
    );
    const auth = this.preparationGitAuth();
    const networkAuth = this.preparationGitAuth(true);
    await clearReplaceRefs(workspacePath, auth);
    await clearRetainedHooks(workspacePath, auth);
    // Normalise `origin` on EVERY path, before any fetch. !84 only ever took
    // the `source` branch of ensureRemote, so a stale `remote.origin.pushurl`
    // left by an earlier task in this reused workspace was never re-pointed —
    // and same-project is the common case.
    const targetUrl = repoUrl(this.config.gitlabUrl, targetProject.pathWithNamespace);
    await ensureRemote(workspacePath, auth, "origin", targetUrl);
    await assertRemoteTargets(workspacePath, auth, "origin", targetUrl);
    await this.measureGit("target_fetch", () => fetchBranch(workspacePath, auth, networkAuth, targetUrl, "origin", mergeRequest.targetBranch));
    if (sourceRemote === "origin") {
      await this.measureGit("source_fetch", () => fetchBranch(workspacePath, auth, networkAuth, targetUrl, "origin", mergeRequest.sourceBranch));
    } else {
      // #60 follow-up: a fork MR must be pushable. The fork branch used to be
      // fetched by BARE URL, which writes refs/remotes/source/* without ever
      // creating a remote named `source`, so any instruction naming that remote
      // failed with "source does not appear to be a git repository". Register
      // the remote first so the name resolves — and so it resolves to the FORK,
      // making a push into the upstream project impossible by construction
      // rather than merely forbidden by prose.
      //
      // !84 follow-up: the fetch itself now goes through that named remote too.
      // A bare-URL fetch is rewritten by `url.*.insteadOf` exactly as a named
      // one is, but NO remote-level read-back can see it — it was the one
      // network operation outside the guard. Routing it through `source` means
      // a single guard covers every fetch and every push by construction,
      // instead of two mechanisms that can drift apart.
      const forkUrl = repoUrl(this.config.gitlabUrl, sourceProject.pathWithNamespace);
      await ensureRemote(workspacePath, auth, sourceRemote, forkUrl);
      await assertRemoteTargets(workspacePath, auth, sourceRemote, forkUrl);
      await this.measureGit("source_fetch", () => fetchBranch(workspacePath, auth, networkAuth, forkUrl, sourceRemote, mergeRequest.sourceBranch));
    }
    // A cancelled or killed task can leave uncommitted edits in this reused
    // workspace; git refuses a plain `checkout -B` over them. Clear the
    // leftover tracked/untracked state first, then switch branches, so
    // preparation always starts from a pristine source ref.
    //
    // Reset against `sourceRef` rather than HEAD: a server restart that lands
    // mid-`checkout -B` on a fresh `clone --no-checkout` leaves HEAD pointing
    // at an unborn branch with the index already populated. `rev-parse HEAD`
    // fails there, so a HEAD-gated reset skipped the cleanup and every later
    // `checkout -B` aborted with "local changes would be overwritten"
    // (observed on !113 after the 2026-09-08 startup incident). `sourceRef`
    // was just fetched, so it always resolves. `--mixed` clears the index
    // without touching files git would need HEAD to compare; `clean -fd` and
    // the `reset --hard` below then remove the rest.
    await assertNoLocalContentFilters(workspacePath, auth);
    await runGit(["reset", "--mixed", "-q", sourceRef], workspacePath, auth);
    await runGit(["clean", "-fd"], workspacePath, auth);
    // Activate `includeIf onbranch:` without materialising files, then reject
    // any newly visible retained filter before checkout/reset can execute it.
    await runGit(["symbolic-ref", "HEAD", `refs/heads/${mergeRequest.sourceBranch}`], workspacePath, auth);
    await assertNoLocalContentFilters(workspacePath, auth);
    await runGit(
      ["checkout", "-B", mergeRequest.sourceBranch, sourceRef],
      workspacePath,
      auth,
    );
    // Clear sparse-checkout and manually retained skip-worktree bits before
    // the final reset, otherwise attacker-written files can survive as clean.
    await runGit(["sparse-checkout", "disable"], workspacePath, auth);
    await runGit(["reset", "--hard", sourceRef], workspacePath, auth);
    // The earlier clean ran against whatever ignore rules the previous task
    // left in the work tree: an untracked `.gitignore` containing `*` hides
    // every other untracked file from it. `reset --hard` restores the tracked
    // ignore files but removes nothing untracked itself, so evict the leftovers
    // now that the rules are trusted.
    await cleanUntrackedIncludingStrayIgnoreFiles(workspacePath, auth);
    // Revalidate after materialising the tree so no Git subprocess can leave a
    // redirected remote for the task's later push.
    await assertRemoteTargets(workspacePath, auth, "origin", targetUrl);
    if (sourceRemote !== "origin") {
      await assertRemoteTargets(
        workspacePath,
        auth,
        sourceRemote,
        repoUrl(this.config.gitlabUrl, sourceProject.pathWithNamespace),
      );
    }
    await assertCheckedOut(workspacePath, mergeRequest.sourceBranch, sourceRef, auth);
    await runGit(["config", "--local", "ci-agent.baseSha", await revParseHead(workspacePath, auth)], workspacePath, auth);
    // The single source of truth for "where may this task push?". The prompt
    // tells the agent to read this key rather than naming a remote, so the
    // instruction cannot drift out of sync with what the workspace actually has.
    await runGit(["config", "--local", "ci-agent.pushRemote", sourceRemote], workspacePath, auth);
    await this.configureLocalGitIdentity(workspacePath, identity);
    return {
      workspacePath,
      headSha: await revParseHead(workspacePath, auth),
    };
  }

  async prepareIssue(project: ProjectRef, issue: IssueRef, ownerId: string, identity?: GitIdentity): Promise<PreparedWorkspace> {
    const suffix = `issue-${issue.iid}-${ownerId}`;
    const workspacePath = this.projectWorkspacePath(project, suffix);
    await this.discardIssueWorkspace(workspacePath);
    try {
      const defaultBranch = project.defaultBranch ?? this.config.defaultBranch;
      await this.ensureProjectWorkspace(project, suffix, defaultBranch);
      const auth = this.preparationGitAuth();
      await withWorkspaceGitRetry("fetch origin (issue base)", () =>
        runGit(["fetch", "origin", defaultBranch, "--force"], workspacePath, this.preparationGitAuth(true)));
      await runGit(["checkout", "-B", defaultBranch, "FETCH_HEAD"], workspacePath, auth);
      await runGit(["reset", "--hard", "FETCH_HEAD"], workspacePath, auth);
      await runGit(["config", "--local", "ci-agent.baseSha", await revParseHead(workspacePath, auth)], workspacePath, auth);
      await this.configureLocalGitIdentity(workspacePath, identity);
      return {
        workspacePath,
        headSha: await revParseHead(workspacePath, auth),
      };
    } catch (error) {
      await this.discardIssueWorkspace(workspacePath);
      throw error;
    }
  }

  /**
   * project-profile-design §2.5.3: a project's default branch, one commit
   * deep, in a throwaway repository under `dir` (the caller removes it). No
   * history is kept between scans, so nothing accumulates on the deployment
   * machine.
   */
  async prepareDefaultBranchSnapshot(project: ProjectRef, dir: string): Promise<{ workspacePath: string; headSha: string }> {
    const defaultBranch = project.defaultBranch ?? this.config.defaultBranch;
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const auth = this.preparationGitAuth();
    await runGit(["init", "--quiet", dir], undefined, auth);
    // A stalled transfer (connection open, no data) aborts after a minute instead of holding the
    // side queue's slot until the container timeout that only starts later.
    await withWorkspaceGitRetry("fetch default branch snapshot", () => runGit(
      ["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60", "fetch", "--depth", "1", "--no-tags", repoUrl(this.config.gitlabUrl, project.pathWithNamespace), defaultBranch],
      dir,
      this.preparationGitAuth(true),
      // The low-speed limit above exists so a stalled remote frees the side queue's
      // slot after a minute; retrying that timeout would hold it three times as long.
    ), { retryTimeouts: false });
    return { workspacePath: dir, headSha: (await runGit(["rev-parse", "FETCH_HEAD"], dir, auth)).trim() };
  }

  /**
   * review-view-design §17.2: fetch commits by sha into a review view
   * snapshot (`repoPath`, a scratch repository, never an MR workspace) when
   * the MR workspace does not have them. Source project first, then target.
   */
  async fetchMergeRequestCommits(
    repoPath: string,
    project: ProjectRef,
    mergeRequest: MergeRequestRef,
    shas: string[],
    signal?: AbortSignal,
  ): Promise<void> {
    const networkAuth = this.preparationGitAuth(true);
    const sourceProject = mergeRequest.sourceProject ?? project;
    const urls = [...new Set([
      repoUrl(this.config.gitlabUrl, sourceProject.pathWithNamespace),
      repoUrl(this.config.gitlabUrl, project.pathWithNamespace),
    ])];
    let lastError: unknown;
    for (const url of urls) {
      try {
        await withWorkspaceGitRetry("fetch review commits", () => {
          signal?.throwIfAborted();
          return runGit(["fetch", "-q", "--no-tags", url, ...shas], repoPath, networkAuth, {}, signal);
        });
        return;
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error;
      }
    }
    throw lastError ?? new Error("no repository to fetch from");
  }

  /** The target is a clean checkout. Import Git changes only, never the old Git configuration or session directories. */
  async restoreMrChanges(source: string, target: string, head: string): Promise<"inherit" | "missing"> {
    if (!await mrWorkspacePresent(source)) return "missing";
    const auth = { ...this.preparationGitAuth(), isolateConfig: true };
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-recovery-"));
    try {
      const snapshot = async (cwd: string, prefix: string) => {
        if (!await isReusableWorkspace(cwd, auth) || await this.readDockerHead(cwd) !== head
          || !(await lstat(path.join(cwd, ".git", "index"))).isFile()) throw new Error("无法确认原工作区和基线。");
        await assertNoLocalContentFilters(cwd, auth);
        const index = path.join(root, prefix + ".index");
        await copyFile(path.join(cwd, ".git", "index"), index);
        const env = { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: "0" };
        const git = (args: string[]) => runGit(["-c", "protocol.allow=never", ...args], cwd, auth, env);
        if (await git(["ls-files", "--unmerged"])) throw new Error("原工作区有未解决的合并冲突。");
        const untracked = (await git(["ls-files", "--others", "--exclude-standard", "-z"])).split("\0")
          .filter(file => file && !/(^|\/)(?:\.git|\.ci-agent|\.codegraph|\.codex|\.claude|\.ssh|\.config|node_modules|\.env(?:\..*)?|\.npmrc|\.netrc|auth\.json)(?:\/|$)/i.test(file));
        const digest = createHash("sha256");
        const patches: string[] = [];
        for (const staged of [true, false]) {
          if (!staged && untracked.length) {
            const paths = path.join(root, prefix + ".paths");
            await writeFile(paths, untracked.join("\0") + "\0");
            await git(["--literal-pathspecs", "add", "-N", "--pathspec-from-file=" + paths, "--pathspec-file-nul"]);
          }
          const file = path.join(root, prefix + (staged ? ".index.patch" : ".work.patch"));
          await git(["diff", "--binary", "--full-index", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
            "--src-prefix=a/", "--dst-prefix=b/", "--output=" + file, ...(staged ? ["--cached", head] : []), "--"]);
          const { size } = await stat(file);
          if (size > 32 * 1024 * 1024) throw new Error("工作区改动过大，原件已保留。");
          digest.update(String(size) + ":").update(await readFile(file));
          patches.push(file);
        }
        return { digest: digest.digest("hex"), patches };
      };
      const before = await snapshot(source, "source");
      for (const [i, file] of before.patches.entries()) {
        if ((await stat(file)).size) await runGit(["apply", "--whitespace=nowarn", ...(i ? [] : ["--index"]), file], target, auth);
      }
      if ((await snapshot(target, "target")).digest !== before.digest) throw new Error("继承的修改与原工作区不一致，已停止。");
      return "inherit";
    } finally { await rm(root, { recursive: true, force: true }); }
  }

  async readDockerHead(workspacePath: string): Promise<string> {
    // A ref alone may point to a missing object. Do not fetch to fill the gap.
    return (await runGit(["-c", "protocol.allow=never", "rev-parse", "--verify", "HEAD^{commit}"],
      workspacePath, { ...this.preparationGitAuth(), isolateConfig: true })).trim();
  }

  async verifyDockerCommitsHead(workspacePath: string, original: string, published: string, rebase: boolean): Promise<string> {
    if (![original, published].every(value => /^[a-f0-9]{40}$/.test(value))) throw new Error("无法核实整理结果的提交 ID。");
    const auth = { ...this.preparationGitAuth(), isolateConfig: true };
    if (await revParseHead(workspacePath, auth) !== published) {
      throw new Error("源分支已被其他提交更新，未覆盖远端提交。");
    }
    const trees = await runGit(["--no-replace-objects", "-c", "protocol.allow=never", "rev-parse", original + "^{tree}", published + "^{tree}"], workspacePath, auth);
    const [before, after] = trees.trim().split("\n");
    if (!after || !/^[a-f0-9]{40}$/.test(after) || (!rebase && before !== after)) {
      throw new Error("整理后的文件树与原始提交不一致，请检查 MR 变更。");
    }
    return after;
  }

  /** Read only objects from the retained checkout. Never use its refs, aliases, hooks or remotes for publication. */
  async exportDockerCommitsCandidate(
    workspacePath: string, refs: Pick<FrozenRebaseRefs, "sourceSha" | "targetSha">, candidateSha: string, rebase: boolean, signal: AbortSignal,
  ) {
    const auth = { ...this.preparationGitAuth(), isolateConfig: true };
    const objects = path.join(workspacePath, ".git", "objects");
    if (!await isReusableWorkspace(workspacePath, auth) || !(await lstat(objects)).isDirectory() ||
        await lstat(path.join(objects, "info", "alternates")).then(() => true, () => false)) {
      throw new Error("无法确认原任务的提交整理工作区。");
    }
    await assertNoLocalContentFilters(workspacePath, auth);
    if ((await runGit(["status", "--porcelain", "--ignore-submodules=all"], workspacePath, auth, {}, signal)).trim()) {
      throw new Error("无法安全整理提交: 工作区仍有未提交的变更。");
    }
    const candidateTree = await this.verifyDockerCommitsHead(workspacePath, refs.sourceSha, candidateSha, rebase);
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-commits-"));
    try {
      const env = { GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects), GIT_TERMINAL_PROMPT: "0" };
      await runGit(["init", "--template=", "--object-format=sha1"], root, auth, {}, signal);
      await this.configureLocalGitIdentity(root);
      const ref = "refs/ci-agent/candidate";
      await runGit(["update-ref", ref, candidateSha], root, auth, env, signal);
      const exclude = rebase ? refs.targetSha : refs.sourceSha;
      await runGit(["ci-agent-validate-attribution", `${exclude}..${candidateSha}`], root, auth, env, signal);
      const file = path.join(root, "candidate.bundle");
      await runGit(["bundle", "create", file, ref, `^${exclude}`], root, { ...auth, boundedTransfer: "bundle" }, env, signal);
      const bytes = await readFile(file, { signal });
      return { candidateSha, candidateTree, bytes, bundleSha256: createHash("sha256").update(bytes).digest("hex") };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  async isWorkspaceDirty(workspacePath: string, preparedHeadSha: string): Promise<boolean> {
    const changes = await this.getWorkspaceChanges(workspacePath, preparedHeadSha);
    return changes.entries.length > 0 || changes.headChanged;
  }

  async getWorkspaceChanges(workspacePath: string, preparedHeadSha: string): Promise<WorkspaceChangeSummary> {
    const status = await runGit(["status", "--porcelain"], workspacePath);
    const currentHeadSha = (await revParseHead(workspacePath)).trim();
    return {
      entries: parseGitStatusPorcelain(status),
      headChanged: currentHeadSha !== preparedHeadSha,
      preparedHeadSha,
      currentHeadSha,
    };
  }

  async discardIssueWorkspace(workspacePath: string): Promise<void> {
    const workspaceRoot = path.resolve(this.config.workspaceRoot);
    const target = path.resolve(workspacePath);
    const relative = path.relative(workspaceRoot, target);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("refusing to discard issue workspace outside workspace root");
    }
    await rm(target, { recursive: true, force: true });
  }

  /** Build an attributed commit from verified objects without checking out or executing project code. */
  async createVerifiedImplementationCommit(input: VerifiedImplementationCommitInput): Promise<{ headSha: string }> {
    const { workspacePath, baseSha, candidateTree, approvedAt, identity, subject, body } = input;
    const sha = /^[a-f0-9]{40}$/;
    const newline = /[\r\n\0]/;
    if (!sha.test(baseSha) || !sha.test(candidateTree) || !Number.isFinite(Date.parse(approvedAt))
      || !subject.trim() || newline.test(subject) || !identity.name.trim() || !identity.email.trim()
      || newline.test(identity.name) || newline.test(identity.email)
      || /^co[- ]?author(ed)?(-by)?\s*:/im.test(body)) {
      throw new Error("Native implementation commit lacks an approved base, identity or commit message");
    }
    const auth = { ...this.preparationGitAuth(), isolateConfig: true };
    const [base, originalTree, tree] = await Promise.all([
      runGit(["rev-parse", "--verify", `${baseSha}^{commit}`], workspacePath, auth),
      runGit(["rev-parse", "--verify", `${baseSha}^{tree}`], workspacePath, auth),
      runGit(["rev-parse", "--verify", `${candidateTree}^{tree}`], workspacePath, auth),
    ]);
    if (base.trim() !== baseSha || tree.trim() !== candidateTree || originalTree.trim() === candidateTree) {
      throw new Error("Native implementation requires a changed tree on the exact approved base");
    }
    const trailer = (this.config.gitCoAuthorPolicy ?? "required") === "required" && identity.email !== this.gitUserEmail()
      ? `Co-authored-by: ${this.gitUserName()} <${this.gitUserEmail()}>` : undefined;
    const message = [body.trim(), trailer].filter(Boolean).join("\n\n");
    const timestamp = new Date(approvedAt).toISOString();
    const headSha = (await runGit(["-c", "commit.gpgsign=false", "commit-tree", candidateTree, "-p", baseSha, "-m", subject,
      ...(message ? ["-m", message] : [])], workspacePath, auth, {
      GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_AUTHOR_DATE: timestamp,
      GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email, GIT_COMMITTER_DATE: timestamp,
    })).trim();
    if (!sha.test(headSha)) throw new Error("Native implementation could not produce its attributed commit");
    return { headSha };
  }

  /** The server verifies model explanations against the fixed newer view head in a private bare repository. */
  async prepareVerifiedViewEvidence(project: ProjectRef, headSha: string, signal: AbortSignal, extraShas: readonly string[] = [],
    scratchRoot?: string) {
    if (scratchRoot && extraShas.length) throw new Error("Large review fetch requires a single commit");
    const origin = repoUrl(this.config.gitlabUrl, project.pathWithNamespace);
    const url = URL.parse(origin);
    const validSha = /^[a-f0-9]{40}$/;
    if (!validSha.test(headSha) || extraShas.some(sha => !validSha.test(sha)) || url?.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      throw new Error("Native view evidence requires a fixed SHA and HTTPS GitLab project");
    }
    const workspacePath = await mkdtemp(path.join(scratchRoot ?? tmpdir(), "ci-native-view-evidence-"));
    const release = () => rm(workspacePath, { recursive: true, force: true });
    const local = { ...this.preparationGitAuth(), isolateConfig: true, hardenPreparation: true };
    const network = { ...this.preparationGitAuth(true), isolateConfig: true, hardenPreparation: true };
    try {
      signal.throwIfAborted();
      await runGit(["init", "--bare", "--template=", "--object-format=sha1"], workspacePath, local);
      const fetchSha = (sha: string) => runGit(["-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
        "-c", "http.followRedirects=false", "-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=30",
        ...(scratchRoot ? ["-c", "fetch.unpackLimit=1", "-c", "fetch.writeCommitGraph=false",
          "-c", "core.packedGitLimit=64m", "-c", "core.packedGitWindowSize=8m", "-c", "pack.threads=1"] : []),
        "fetch", ...(scratchRoot ? ["--no-auto-maintenance"] : []),
        "--no-tags", "--recurse-submodules=no", "--", origin, sha], workspacePath,
      { ...network, boundedTransfer: scratchRoot ? "fetch" : undefined }, {}, signal);
      await fetchSha(headSha);
      signal.throwIfAborted();
      if ((await runGit(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], workspacePath, local)).trim() !== headSha) {
        throw new Error("GitLab returned different native view evidence");
      }
      for (const sha of new Set(extraShas)) {
        signal.throwIfAborted();
        const commit = () => runGit(["rev-parse", "--verify", `${sha}^{commit}`], workspacePath, local)
          .then(value => value.trim() === sha, () => false);
        if (await commit()) continue;
        // Missing historical views already use their existing no-lineage fallback.
        await fetchSha(sha).catch(() => undefined);
        if (!await commit()) continue;
        await runGit(["update-ref", `refs/ci-agent/view/${sha}`, sha], workspacePath, local);
      }
      signal.throwIfAborted();
      return { workspacePath, release };
    } catch (error) {
      await release();
      throw error;
    }
  }


  /** Fetch the fixed read-only GitLab source into the isolated candidate repository. */
  async prepareVerifiedImplementationReference(workspacePath: string, scope: { project: ProjectRef; sourceBranch: string; baseSha: string }): Promise<void> {
    const origin = repoUrl(this.config.gitlabUrl, scope.project.pathWithNamespace);
    if (URL.parse(origin)?.protocol !== "https:") throw new Error("Native candidate requires a trusted HTTPS origin");
    const auth = { ...this.preparationGitAuth(), isolateConfig: true };
    const networkAuth = { ...this.preparationGitAuth(true), isolateConfig: true };
    const ref = `refs/heads/${scope.sourceBranch}`;
    const local = "refs/ci-agent/original-source";
    await runGit(["check-ref-format", ref], workspacePath, auth);
    await runGit(["remote", "add", "origin", origin], workspacePath, auth);
    await runGit(["-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
      "-c", "http.followRedirects=false", "-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60",
      "fetch", "--no-tags", "--recurse-submodules=no", "origin", `${ref}:${local}`], workspacePath, networkAuth);
    if ((await runGit(["rev-parse", "--verify", `${local}^{commit}`], workspacePath, auth)).trim() !== scope.baseSha) {
      throw new Error("Native candidate GitLab source changed before verification");
    }
  }

  async publishVerifiedImplementationCommit(input: {
    workspacePath: string; project: ProjectRef; sourceBranch: string; baseSha: string;
    headSha: string; auth: PublishVerifiedRebaseInput["auth"];
  }): Promise<{ headSha: string }> {
    const { workspacePath, project, sourceBranch, baseSha, headSha } = input;
    if (![baseSha, headSha].every(sha => /^[a-f0-9]{40}$/.test(sha)) || !input.auth.token) {
      throw new Error("Native implementation requires its attributed commit and task authorization");
    }
    const auth = { ...input.auth, isolateConfig: true, hardenPreparation: true };
    const ref = `refs/heads/${sourceBranch}`;
    await runGit(["check-ref-format", ref], workspacePath, auth);
    await assertRemoteTargets(workspacePath, auth, "origin", repoUrl(this.config.gitlabUrl, project.pathWithNamespace));
    const treeParent = (await runGit(["show", "--no-patch", "--format=%P", headSha], workspacePath, auth)).trim();
    if (treeParent !== baseSha) throw new Error("Native implementation commit is outside its approved base");
    await runGit(["push", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${ref}:${baseSha}`,
      "origin", `${headSha}:${ref}`], workspacePath, auth);
    return { headSha };
  }

  async publishVerifiedIssueImplementationCommit(input: {
    workspacePath: string; project: ProjectRef; targetBranch: string; branchName: string;
    baseSha: string; headSha: string; auth: PublishVerifiedRebaseInput["auth"];
  }): Promise<{ headSha: string }> {
    const { workspacePath, project, targetBranch, branchName, baseSha, headSha } = input;
    if (![baseSha, headSha].every(sha => /^[a-f0-9]{40}$/.test(sha)) || !input.auth.token) {
      throw new Error("Native Issue implementation requires its attributed commit and approver authorization");
    }
    const auth = { ...input.auth, isolateConfig: true, hardenPreparation: true };
    const branchRef = `refs/heads/${branchName}`;
    const targetRef = `refs/heads/${targetBranch}`;
    for (const ref of [branchRef, targetRef]) await runGit(["check-ref-format", ref], workspacePath, auth);
    await assertRemoteTargets(workspacePath, auth, "origin", repoUrl(this.config.gitlabUrl, project.pathWithNamespace));
    const parent = (await runGit(["show", "--no-patch", "--format=%P", headSha], workspacePath, auth)).trim();
    const target = (await runGit(["ls-remote", "--exit-code", "--refs", "origin", targetRef], workspacePath, auth)).trim();
    if (parent !== baseSha || target !== `${baseSha}\t${targetRef}`) {
      throw new Error("Native Issue implementation base no longer matches the original default branch");
    }
    await runGit(issueBranchPush(headSha, branchRef), workspacePath, auth);
    return { headSha };
  }

  /** Prepare only the server-pinned Git refs in a fresh bare candidate repository. */
  async prepareVerifiedRebaseReferences(workspacePath: string, input: FrozenRebaseRefs): Promise<void> {
    if (hasConflictingProjectIdentity(input.sourceProject, input.targetProject)) throw new Error("Conflicting Git project identities");
    const fork = !isSameProject(input.sourceProject, input.targetProject);
    const origin = repoUrl(this.config.gitlabUrl, input.targetProject.pathWithNamespace);
    if (URL.parse(origin)?.protocol !== "https:") throw new Error("Native rebase requires a trusted HTTPS origin");
    const refs = [input.sourceBranch, input.targetBranch].map(branch => `refs/heads/${branch}`);
    const auth = { ...this.preparationGitAuth(), isolateConfig: true };
    const networkAuth = { ...this.preparationGitAuth(true), isolateConfig: true };
    for (const ref of refs) await runGit(["check-ref-format", ref], workspacePath, auth);
    await runGit(["remote", "add", "origin", origin], workspacePath, auth);
    const fetchRefs = (remote: string, ...specs: string[]) => withWorkspaceGitRetry(`fetch ${remote}`, () =>
      runGit(["-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
        "-c", "http.followRedirects=false", "-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60",
        "fetch", "--no-tags", "--recurse-submodules=no", remote, ...specs], workspacePath, networkAuth));
    const source = `${refs[0]}:refs/ci-agent/original-source`, target = `${refs[1]}:refs/ci-agent/original-target`;
    if (fork) {
      await runGit(["remote", "add", "source", repoUrl(this.config.gitlabUrl, input.sourceProject.pathWithNamespace)], workspacePath, auth);
      await fetchRefs("source", source);
      await fetchRefs("origin", target);
    } else {
      await fetchRefs("origin", source, target);
    }
    const frozen = await Promise.all(["original-source", "original-target"].map(name =>
      runGit(["rev-parse", "--verify", `refs/ci-agent/${name}^{commit}`], workspacePath, auth)));
    if (frozen[0]?.trim() !== input.sourceSha || frozen[1]?.trim() !== input.targetSha) {
      throw new Error("Native rebase GitLab refs changed before verification");
    }
  }

  /** Publish only a recorded rebase candidate to the frozen source ref. */
  async publishVerifiedRebase(input: PublishVerifiedRebaseInput): Promise<{ headSha: string; alreadyPublished: boolean }> {
    const { workspacePath, sourceProject, targetProject, sourceBranch, targetBranch,
      sourceSha, targetSha, candidateSha, candidateTree } = input;
    if (![sourceSha, targetSha, candidateSha, candidateTree].every(sha => /^[a-f0-9]{40}$/.test(sha))) {
      throw new Error("AX rebase publication requires frozen Git objects");
    }
    if (!input.auth?.token || !input.auth.username) throw new Error("AX rebase publication requires the authorized actor credential");
    const auth = { ...input.auth, hardenPreparation: true, isolateConfig: true };
    const sourceRef = `refs/heads/${sourceBranch}`;
    const targetRef = `refs/heads/${targetBranch}`;
    await runGit(["check-ref-format", sourceRef], workspacePath, auth);
    await runGit(["check-ref-format", targetRef], workspacePath, auth);
    const pushRemote = isSameProject(sourceProject, targetProject) ? "origin" : "source";
    await assertRemoteTargets(workspacePath, auth, pushRemote, repoUrl(this.config.gitlabUrl, sourceProject.pathWithNamespace));
    if (pushRemote !== "origin") {
      await assertRemoteTargets(workspacePath, auth, "origin", repoUrl(this.config.gitlabUrl, targetProject.pathWithNamespace));
    }
    const readHead = async (remote: string, ref: string) => {
      const output = (await runGit(["ls-remote", "--exit-code", "--refs", remote, ref], workspacePath, auth)).trim();
      const [sha, foundRef] = output.split("\t");
      if (!sha || !/^[a-f0-9]{40}$/.test(sha) || foundRef !== ref) throw new Error("AX rebase remote ref did not resolve exactly");
      return sha;
    };
    if ((await runGit(["rev-parse", "--verify", `${candidateSha}^{tree}`], workspacePath, auth)).trim() !== candidateTree) {
      throw new Error("AX rebase candidate tree differs from its recorded proof");
    }
    if (input.requireTargetAncestor !== false) {
      await runGit(["merge-base", "--is-ancestor", targetSha, candidateSha], workspacePath, auth);
    } else {
      const mergeBase = (await runGit(["merge-base", targetSha, sourceSha], workspacePath, auth)).trim();
      await runGit(["merge-base", "--is-ancestor", mergeBase, candidateSha], workspacePath, auth);
      if ((await runGit(["rev-parse", "--verify", `${sourceSha}^{tree}`], workspacePath, auth)).trim() !== candidateTree) {
        throw new Error("AX commits candidate tree differs from original source tree");
      }
    }
    const currentSource = await readHead(pushRemote, sourceRef);
    if (currentSource === candidateSha) return { headSha: candidateSha, alreadyPublished: true };
    if (currentSource !== sourceSha || await readHead("origin", targetRef) !== targetSha) {
      throw new Error("AX rebase remote source or target changed before publication");
    }
    try {
      await runGit(["push", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${sourceRef}:${sourceSha}`,
        pushRemote, `${candidateSha}:${sourceRef}`], workspacePath, auth);
    } catch (error) {
      // An interrupted client can lose the response after Git accepted the update.
      if (await readHead(pushRemote, sourceRef).catch(() => undefined) !== candidateSha) throw error;
      return { headSha: candidateSha, alreadyPublished: true };
    }
    if (await readHead(pushRemote, sourceRef) !== candidateSha) throw new Error("AX rebase publication readback changed");
    return { headSha: candidateSha, alreadyPublished: false };
  }

  async commitAndPushIssueBranch(input: CommitAndPushIssueBranchInput): Promise<CommitAndPushIssueBranchResult> {
    const auth = input.auth ?? this.gitAuth();
    const branchName = sanitizeBranchName(input.branchName);
    if (input.preparedHeadSha !== undefined &&
        (!/^[a-f0-9]{40}$/.test(input.preparedHeadSha) || await revParseHead(input.workspacePath) !== input.preparedHeadSha)) {
      throw new Error("Issue workspace HEAD changed before server commit");
    }
    if (input.identity) await this.configureLocalGitIdentity(input.workspacePath, input.identity);
    await runGit(["checkout", "-B", branchName], input.workspacePath, auth);
    await runGit(["add", "-A"], input.workspacePath, auth);
    const status = await runGit(["status", "--porcelain"], input.workspacePath, auth);
    if (!status.trim()) {
      throw new Error("approved issue implementation produced no changes");
    }
    const identityArgs = [
      "-c",
      `user.name=${await gitConfig(input.workspacePath, "user.name") ?? this.gitUserName()}`,
      "-c",
      `user.email=${await gitConfig(input.workspacePath, "user.email") ?? this.gitUserEmail()}`,
    ];
    const messageArgs = [
      "commit",
      "-m",
      input.message,
    ];
    if (input.body !== undefined) {
      messageArgs.push("-m", input.body);
    }
    const identityEnvironment = {
      ...protectedGitHooksEnv(),
      GIT_AUTHOR_NAME: await gitConfig(input.workspacePath, "user.name") ?? this.gitUserName(),
      GIT_AUTHOR_EMAIL: await gitConfig(input.workspacePath, "user.email") ?? this.gitUserEmail(),
      GIT_COMMITTER_NAME: await gitConfig(input.workspacePath, "user.name") ?? this.gitUserName(),
      GIT_COMMITTER_EMAIL: await gitConfig(input.workspacePath, "user.email") ?? this.gitUserEmail(),
    };
    try {
      await runGit([...identityArgs, ...messageArgs], input.workspacePath, auth, identityEnvironment);
    } catch (error) {
      if (!shouldRetryCommitWithoutVerification(error)) {
        throw error;
      }
      await runGit(
        [...identityArgs, "commit", "--no-verify", ...messageArgs.slice(1)],
        input.workspacePath,
        auth,
        identityEnvironment,
      );
    }
    const baseSha = await gitConfig(input.workspacePath, "ci-agent.baseSha");
    await this.validateCommitAttribution(input.workspacePath, baseSha ? `${baseSha}..HEAD` : "HEAD");
    const headSha = await revParseHead(input.workspacePath);
    const ref = `refs/heads/${branchName}`;
    if (input.beforePush) {
      const [parent, tree] = (await runGit(["show", "-s", "--format=%P%n%T", headSha], input.workspacePath)).trim().split("\n");
      if (parent !== input.preparedHeadSha) throw new Error("Issue implementation commit does not match its prepared base");
      await input.beforePush(headSha, tree);
    }
    await runGit(input.beforePush ? issueBranchPush(headSha, ref) : ["push", "origin", `HEAD:${ref}`],
      input.workspacePath, auth, protectedGitHooksEnv());
    return { branchName, headSha };
  }

  /**
   * `reuseObjectsFor` (issue workspaces only): when a clone is needed, first try
   * to build it from the objects a sibling workspace already holds; see
   * cloneFromSiblingWorkspace.
   */
  private async ensureProjectWorkspace(project: ProjectRef, suffix: string, reuseObjectsFor?: string): Promise<string> {
    const workspacePath = this.projectWorkspacePath(project, suffix);
    await mkdir(this.config.workspaceRoot, { recursive: true });
    if (await isReusableWorkspace(workspacePath, this.preparationGitAuth())) {
      return workspacePath;
    }
    // Anything that is not a plain repository rooted here is discarded rather
    // than repaired: a relocated `.git` or `core.worktree` would make every
    // later checkout/reset/assert operate on a tree other than the one the
    // agent is handed.
    await rm(workspacePath, { recursive: true, force: true });
    await mkdir(path.dirname(workspacePath), { recursive: true });
    await this.measureGit("clone", async () => {
      if (reuseObjectsFor && await this.cloneFromSiblingWorkspace(project, workspacePath, reuseObjectsFor)) return;
      await withWorkspaceGitRetry("clone", () => runGit(
        ["clone", "--no-checkout", repoUrl(this.config.gitlabUrl, project.pathWithNamespace), workspacePath],
        undefined,
        this.preparationGitAuth(true),
      ), {
        // A broken transfer can leave a partial repository; the next clone needs an empty path.
        cleanup: () => emptyWorkspacePath(workspacePath),
      });
    });
    return workspacePath;
  }

  /**
   * Builds what `clone --no-checkout` would, but seeded with the default
   * branch history a sibling workspace of the same project already holds, so
   * only the difference comes from GitLab (a large repository otherwise spends
   * most of an issue task cloning). Objects are copied over the local
   * transport, where index-pack recomputes every object id from its content;
   * no alternates or hardlinks, so retention may delete the sibling at any
   * time. Returns false, with the path emptied, when reuse does not work out.
   */
  private async cloneFromSiblingWorkspace(project: ProjectRef, workspacePath: string, defaultBranch: string): Promise<boolean> {
    const auth = this.preparationGitAuth();
    const seedRef = remoteBranchRef("origin", defaultBranch);
    let seedSha: string | undefined;
    for (const sibling of await this.siblingWorkspaces(project, workspacePath)) {
      try {
        // A sibling borrowing objects from elsewhere could hand over another repository's history.
        if (!(await isReusableWorkspace(sibling, auth))
          || await lstat(path.join(sibling, ".git", "objects", "info", "alternates")).then(() => true, () => false)) continue;
        await runGit(["init", "--quiet", workspacePath], undefined, auth);
        // upload-pack runs in the sibling and reads its (agent-writable) config, but the one key
        // there that names a command, uploadpack.packObjectsHook, is honoured only from protected
        // (system/global/command-line) config. A sibling owned by another user is refused by
        // safe.directory and counts as a failed fetch.
        await runGit(["-c", "protocol.file.allow=always", "fetch", "--quiet", "--no-tags", sibling, `+${seedRef}:${seedRef}`], workspacePath, auth);
        seedSha = (await runGit(["rev-parse", "--verify", `${seedRef}^{commit}`], workspacePath, auth)).trim();
        break;
      } catch {
        await emptyWorkspacePath(workspacePath);
      }
    }
    if (!seedSha) return false;
    try {
      await runGit(["remote", "add", "origin", repoUrl(this.config.gitlabUrl, project.pathWithNamespace)], workspacePath, auth);
      // --prune: afterwards every origin ref is GitLab's, the seed ref included.
      await withWorkspaceGitRetry("fetch origin (reusing local objects)", () =>
        runGit(["fetch", "--quiet", "--prune", "--tags", "origin"], workspacePath, this.preparationGitAuth(true)));
      // The sibling ran agent code, so its ref is trusted only if GitLab's
      // default branch contains it: then every copied object is GitLab's own.
      await runGit(["merge-base", "--is-ancestor", seedSha, seedRef], workspacePath, auth);
      await runGit(["branch", "--track", defaultBranch, seedRef], workspacePath, auth);
      await runGit(["symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`], workspacePath, auth);
      await runGit(["remote", "set-head", "origin", defaultBranch], workspacePath, auth);
      await logWorkspaceGit("Workspace git clone reused objects from another workspace of this project and fetched only the rest from GitLab");
      return true;
    } catch {
      await emptyWorkspacePath(workspacePath);
      await logWorkspaceGit("Workspace git clone could not reuse objects from another workspace of this project; cloning in full");
      return false;
    }
  }

  /** This project's MR and issue workspaces, most recently used first (at most three). */
  private async siblingWorkspaces(project: ProjectRef, workspacePath: string): Promise<string[]> {
    const prefix = `${sanitizePathPart(String(project.id))}-`;
    const entries = await readdir(this.config.workspaceRoot, { withFileTypes: true }).catch((): Dirent[] => []);
    const siblings = await Promise.all(entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix) && /^(?:mr|issue)-/.test(entry.name.slice(prefix.length))
        && entry.name !== path.basename(workspacePath))
      .map(async (entry) => {
        const siblingPath = path.join(this.config.workspaceRoot, entry.name);
        return { siblingPath, usedAt: (await stat(path.join(siblingPath, ".git")).catch(() => undefined))?.mtimeMs ?? 0 };
      }));
    return siblings.sort((left, right) => right.usedAt - left.usedAt).slice(0, 3).map((sibling) => sibling.siblingPath);
  }

  private gitAuth(): GitAuth | undefined {
    if (!this.config.gitlabToken) {
      return undefined;
    }
    return {
      token: this.config.gitlabToken,
      username: this.config.gitlabUsername ?? "oauth2",
    };
  }

  private preparationGitAuth(withCredentials = false): GitAuth {
    return {
      token: withCredentials ? this.config.gitlabToken : "",
      username: this.config.gitlabUsername ?? "oauth2",
      hardenPreparation: true,
    };
  }

  async configureLocalGitIdentity(workspacePath: string, identity?: GitIdentity): Promise<void> {
    const auth = this.preparationGitAuth();
    await runGit(["config", "--local", "user.name", identity?.name ?? this.gitUserName()], workspacePath, auth);
    await runGit(["config", "--local", "user.email", identity?.email ?? this.gitUserEmail()], workspacePath, auth);
    await runGit(["config", "--local", "ci-agent.botName", this.gitUserName()], workspacePath, auth);
    await runGit(["config", "--local", "ci-agent.botEmail", this.gitUserEmail()], workspacePath, auth);
    await this.installAttributionHooks(workspacePath, auth);
  }

  async validateCommitAttribution(workspacePath: string, range: string): Promise<void> {
    await runGit(["ci-agent-validate-attribution", range], workspacePath);
  }

  private async installAttributionHooks(workspacePath: string, auth: GitAuth): Promise<void> {
    const policy = this.config.gitCoAuthorPolicy ?? "required";
    if (!["required", "forbid"].includes(policy)) throw new Error("Invalid Git co-author policy");
    const gitDir = path.resolve(workspacePath, await runGit(["rev-parse", "--git-dir"], workspacePath, auth).then((v) => v.trim()));
    const hooksPath = path.resolve(workspacePath, PROTECTED_GIT_HOOKS_PATH);
    await mkdir(hooksPath, { recursive: true });
    const validatorPath = path.join(gitDir, "ci-agent-validate-attribution");
    await writeFile(validatorPath, ATTRIBUTION_VALIDATOR.replace("coauthor_policy=required", `coauthor_policy=${policy}`), { mode: 0o755 });
    await chmod(validatorPath, 0o755);
    await runGit(["config", "--local", "alias.ci-agent-validate-attribution", `!${validatorPath}`], workspacePath, auth);
    // The hooks run inside the runner container, where the workspace is
    // mounted at a different path (`/work-<project>-mr-<iid>`) than the one the
    // server prepared it under. An absolute server path here makes every hook
    // fail with "not found" in the container, so locate the validator relative
    // to the hook itself, the same way the validator finds the hooks dir.
    const validatorFromHooks = shellQuote(path.relative(hooksPath, validatorPath));
    const validatorCommand = `"$(dirname -- "$0")"/${validatorFromHooks}`;
    await writeFile(
      path.join(hooksPath, "prepare-commit-msg"),
      `#!/bin/sh\nexec ${validatorCommand} --prepare "$@"\n`,
      { mode: 0o755 },
    );
    await writeFile(
      path.join(hooksPath, "pre-push"),
      `#!/bin/sh\nexec ${validatorCommand} --pre-push "$@"\n`,
      { mode: 0o755 },
    );
    await Promise.all(PROXIED_GIT_HOOKS.map((hook) => writeFile(
      path.join(hooksPath, hook),
      `#!/bin/sh\nexec ${validatorCommand} --hook ${hook} "$@"\n`,
      { mode: 0o755 },
    )));
  }

  private gitUserName(): string {
    return this.config.gitUserName ?? DEFAULT_AGENT_GIT_USER_NAME;
  }

  private gitUserEmail(): string {
    return this.config.gitUserEmail ?? DEFAULT_AGENT_GIT_USER_EMAIL;
  }

  private projectWorkspacePath(project: ProjectRef, suffix: string): string {
    return projectWorkspacePath(this.config.workspaceRoot, project.id, suffix);
  }
}

const ATTRIBUTION_VALIDATOR = `#!/bin/sh
set -eu
export GIT_NO_REPLACE_OBJECTS=1
coauthor_policy=required
bot_name="$(git config ci-agent.botName)"
bot_email="$(git config ci-agent.botEmail)"
trailer="Co-authored-by: $bot_name <$bot_email>"
run_project_hook() {
  [ -z "\${CI_AGENT_PROJECT_HOOK_ACTIVE:-}" ] || return 0
  hook_name="$1"
  shift
  project_hooks="$(git config --local --get core.hooksPath || true)"
  if [ -z "$project_hooks" ]; then
    project_hooks="$(git rev-parse --git-dir)/hooks"
  elif [ "\${project_hooks#/}" = "$project_hooks" ]; then
    project_hooks="$(git rev-parse --show-toplevel)/$project_hooks"
  fi
  hook="$project_hooks/$hook_name"
  protected_dir="$(CDPATH= cd -- "$(dirname -- "$0")/ci-agent-hooks" && pwd)"
  hook_dir="$(CDPATH= cd -- "$project_hooks" 2>/dev/null && pwd || true)"
  [ "$hook_dir" = "$protected_dir" ] || [ ! -x "$hook" ] ||
    CI_AGENT_PROJECT_HOOK_ACTIVE=1 "$hook" "$@"
}
validate_commit() {
  commit="$1"
  if [ "$coauthor_policy" = forbid ]; then
    metadata="$(git show -s --format=%B "$commit" | git interpret-trailers --parse)"
    if printf '%s\\n' "$metadata" | grep -Eiq '^co[- ]?author(ed)?(-by)?[[:space:]]*:'; then
      echo "commit $commit must not contain co-author metadata" >&2
      return 1
    fi
    return 0
  fi
  author_email="$(git show -s --format=%ae "$commit")"
  [ "$author_email" = "$bot_email" ] && return 0
  count="$(git show -s --format=%B "$commit" | grep -Fxc "$trailer" || true)"
  [ "$count" = 1 ] || { echo "commit $commit must contain exactly one $trailer" >&2; exit 1; }
}
case "\${1:-}" in
  --prepare)
    message="$2"
    if [ "$coauthor_policy" = required ]; then
      [ "$(git config user.email)" = "$bot_email" ] || grep -Fqx "$trailer" "$message" || printf '\\n%s\\n' "$trailer" >> "$message"
    fi
    shift
    run_project_hook prepare-commit-msg "$@"
    ;;
  --pre-push)
    remote_name="\${2:-}"
    remote_url="\${3:-}"
    input="$(cat)"
    printf '%s\\n' "$input" | while read -r _local_ref local_sha _remote_ref remote_sha; do
      [ -n "$local_sha" ] || continue
      [ "$local_sha" = "0000000000000000000000000000000000000000" ] && continue
      exclude=""
      if [ "$remote_sha" = "0000000000000000000000000000000000000000" ]; then
        exclude="$(git config ci-agent.baseSha || true)"
      else
        exclude="$remote_sha"
      fi
      # Commits already on a remote-tracking ref were published by someone
      # else (a rebase onto the target branch brings in human commits that
      # never carried the bot trailer); only this push's new commits count.
      if [ -n "$exclude" ]; then
        commits="$(git rev-list "$local_sha" --not "$exclude" --remotes)"
      else
        commits="$(git rev-list "$local_sha" --not --remotes)"
      fi
      for commit in $commits; do validate_commit "$commit"; done
    done
    printf '%s\\n' "$input" | run_project_hook pre-push "$remote_name" "$remote_url"
    ;;
  --hook)
    hook_name="$2"
    shift 2
    run_project_hook "$hook_name" "$@"
    ;;
  *)
    commits="$(git rev-list "$1")"
    for commit in $commits; do validate_commit "$commit"; done
    ;;
esac
`;

async function gitConfig(cwd: string, key: string): Promise<string | undefined> {
  return runGit(["config", "--get", key], cwd).then((value) => value.trim() || undefined).catch(() => undefined);
}

async function fetchBranch(
  cwd: string,
  localAuth: GitAuth,
  networkAuth: GitAuth,
  remoteUrl: string,
  remoteName: string,
  branch: string,
): Promise<void> {
  const stagingRef = "refs/heads/fetched";
  const destinationRef = remoteBranchRef(remoteName, branch);
  const objectDirectory = path.resolve(
    cwd,
    (await runGit(["rev-parse", "--git-path", "objects"], cwd, localAuth)).trim(),
  );
  const objectFormat = (await runGit(["rev-parse", "--show-object-format"], cwd, localAuth)).trim();
  const stagingRoot = await mkdtemp(path.join(tmpdir(), "ci-agent-fetch-"));
  const stagingRepo = path.join(stagingRoot, "repo.git");
  const objectEnvironment = { GIT_OBJECT_DIRECTORY: objectDirectory };
  try {
    await runGit(["init", "--bare", `--object-format=${objectFormat}`, stagingRepo], undefined, localAuth);
    const previous = await runGit(["rev-parse", "--verify", destinationRef], cwd, localAuth)
      .then((value) => value.trim())
      .catch(() => undefined);
    if (previous) {
      await runGit(["update-ref", stagingRef, previous], stagingRepo, localAuth, objectEnvironment);
    }
    // Retried in place: a failed transfer updates no ref, and objects it
    // already wrote are content-addressed, so the next attempt starts clean.
    await withWorkspaceGitRetry(`fetch ${remoteName}`, () => runGit(
      [
        "fetch",
        "--force",
        "--no-auto-maintenance",
        "--no-recurse-submodules",
        remoteUrl,
        `refs/heads/${branch}:${stagingRef}`,
      ],
      stagingRepo,
      networkAuth,
      objectEnvironment,
    ));
    const fetched = (await runGit(["rev-parse", stagingRef], stagingRepo, localAuth, objectEnvironment)).trim();
    const existingTags = new Set((await runGit(["for-each-ref", "--format=%(refname)", "refs/tags/"], cwd, localAuth))
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean));
    const fetchedTags = (await runGit(
      ["for-each-ref", "--format=%(objectname) %(refname)", "refs/tags/"],
      stagingRepo,
      localAuth,
      objectEnvironment,
    )).split("\n").map((line) => line.trim()).filter(Boolean);
    for (const tag of fetchedTags) {
      const [objectId, tagRef] = tag.split(" ", 2) as [string, string];
      if (!existingTags.has(tagRef)) {
        await runGit(["update-ref", tagRef, objectId, ""], cwd, localAuth);
      }
    }
    await runGit(["update-ref", destinationRef, fetched], cwd, localAuth);
    const imported = (await runGit(["rev-parse", destinationRef], cwd, localAuth)).trim();
    if (imported !== fetched) {
      throw new Error(`refusing to prepare workspace: imported ${destinationRef} at ${imported}, expected ${fetched}`);
    }
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

/** Remove object substitutions left by an earlier task before resolving refs or materialising files. */
async function clearReplaceRefs(cwd: string, auth: GitAuth): Promise<void> {
  const refs = (await runGit(["for-each-ref", "--format=%(refname)", "refs/replace/"], cwd, auth))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  for (const ref of refs) {
    await runGit(["update-ref", "-d", ref], cwd, auth);
  }
}

/**
 * A retained workspace may only be reused when `<workspacePath>/.git` is a
 * plain directory and Git agrees that this path is the work tree it manages.
 *
 * An earlier task could swap `.git` for a gitfile or symlink into a repository
 * whose `core.worktree` points elsewhere. `rev-parse --git-dir` still succeeds,
 * so every checkout/reset/status/SHA check would then run against that other
 * tree while the untouched files here are what the agent is handed.
 */
export async function isReusableWorkspace(workspacePath: string, auth: GitAuth): Promise<boolean> {
  try {
    const dotGit = path.join(workspacePath, ".git");
    if (!(await lstat(dotGit)).isDirectory()) {
      return false;
    }
    const [expectedRoot, toplevel, gitDir, coreWorktree] = await Promise.all([
      realpath(workspacePath),
      runGit(["rev-parse", "--show-toplevel"], workspacePath, auth).then((v) => realpath(v.trim())),
      runGit(["rev-parse", "--absolute-git-dir"], workspacePath, auth).then((v) => realpath(v.trim())),
      runGit(["config", "--get", "core.worktree"], workspacePath, auth).then((v) => v.trim(), () => ""),
    ]);
    return toplevel === expectedRoot && gitDir === (await realpath(dotGit)) && coreWorktree === "";
  } catch {
    return false;
  }
}

/**
 * Remove untracked files even when an untracked `.gitignore` tries to hide
 * them. `git clean` honours ignore files found in the work tree whether or not
 * they are tracked, so a previous task that dropped `*` into a `.gitignore`
 * (deliberately, or an agent tidying its own output) would make every other
 * untracked file invisible to a plain `clean -fd`. Un-ignoring the ignore
 * files themselves lets one pass delete the stray rule; the next pass then
 * sees what it was hiding. Each nested level of stray ignore files needs one
 * more round, hence the small loop. Ignored files listed by TRACKED ignore
 * rules (node_modules) are left alone on purpose — no `-x`.
 */
async function cleanUntrackedIncludingStrayIgnoreFiles(cwd: string, auth: GitAuth): Promise<void> {
  const maxRounds = 8;
  for (let round = 0; round < maxRounds; round += 1) {
    const removed = [
      await runGit(["clean", "-fd", "-e", "!.gitignore", "-e", "!**/.gitignore"], cwd, auth),
      await runGit(["clean", "-fd"], cwd, auth),
    ].join("");
    if (removed.trim() === "") {
      return;
    }
  }
  throw new Error("refusing to prepare workspace: untracked files kept reappearing while cleaning");
}

/**
 * Drop hook state inherited from an earlier task. Preparation masks hooks with
 * `core.hooksPath=/dev/null`, but after handoff the protected hooks proxy to
 * the project's own hooks (`core.hooksPath` or `.git/hooks`) on purpose so
 * husky-style setups keep working. Neither location is part of the verified
 * tree, so whatever is there before this task's own install ran is untrusted.
 */
async function clearRetainedHooks(cwd: string, auth: GitAuth): Promise<void> {
  await runGit(["config", "--local", "--unset-all", "core.hooksPath"], cwd, auth).catch(() => undefined);
  await runGit(["config", "--worktree", "--unset-all", "core.hooksPath"], cwd, auth).catch(() => undefined);
  for (const dir of [path.join(cwd, ".git", "hooks"), path.resolve(cwd, PROTECTED_GIT_HOOKS_PATH)]) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
  }
}

/**
 * Refuse attacker-writable drivers that Git launches on the workspace's behalf:
 * content filters during checkout/add, diff drivers when the agent runs
 * `git diff`, merge drivers during `/ci-rebase`, and the helper programs an
 * ordinary `git status`/`push` starts (fsmonitor, credential helper, ssh/askpass
 * commands). Preparation masks them with `-c`, but the agent's own Git calls
 * after handoff do not, so they are rejected up front rather than reasoned
 * about per step. A `false`/empty value is a disable and stays allowed.
 */
const EXECUTABLE_DRIVER_KEY =
  /^(?:filter\..+\.(?:clean|smudge|process)|diff\.(?:external|.+\.(?:command|textconv))|merge\..+\.driver|core\.(?:fsmonitor|sshcommand|askpass)|credential\.(?:.+\.)?helper)$/i;

function isDriverDisabled(rawKey: string, value: string): boolean {
  if (value === "") {
    return true;
  }
  return /^core\.fsmonitor$/i.test(rawKey) && /^(?:false|0|no|off)$/i.test(value);
}

async function assertNoLocalContentFilters(cwd: string, auth: GitAuth): Promise<void> {
  const fields = (await runGit(["config", "--show-scope", "--null", "--list"], cwd, auth)).split("\0");
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const scope = fields[index];
    const entry = fields[index + 1]!;
    const separator = entry.indexOf("\n");
    const rawKey = separator < 0 ? entry : entry.slice(0, separator);
    const value = separator < 0 ? "" : entry.slice(separator + 1);
    if ((scope === "local" || scope === "worktree") && !isDriverDisabled(rawKey, value) &&
        EXECUTABLE_DRIVER_KEY.test(rawKey)) {
      throw new Error(
        `refusing to prepare workspace: ${scope} Git content filter "${rawKey}" can execute during Git file processing`,
      );
    }
  }
}

/**
 * Idempotently point a named remote at `remoteUrl`, RECONSTRUCTING the whole
 * `[remote "<name>"]` section rather than patching its `url`.
 *
 * Retained MR workspaces are reused across generations AND across tasks, so
 * `.git/config` here is attacker-writable state: the previous task's agent had
 * a shell in this very directory. `git remote set-url` only touches
 * `remote.<n>.url`, and git prefers `remote.<n>.pushurl` when pushing, so a
 * leftover `pushurl` silently redirects the push into another project while
 * `git remote get-url <n>` still reports the correct URL. `pushurl` is
 * multi-valued, so several leftovers push to several projects at once.
 *
 * `git config --remove-section` is used instead of enumerating keys to unset:
 * an enumeration is only as good as its list, and it provably misses things
 * (`remote.<n>.mirror` expands a bare push into a delete-anything-missing
 * mirror push; `remote.<n>.push` widens the refspec). Section removal is
 * exhaustive by construction. It is preferred over `git remote remove` because
 * the latter also deletes `refs/remotes/<n>/*`, costing a full re-fetch on
 * every prepare — measured: `--remove-section` leaves the tracking refs intact.
 *
 * `--replace-all` (not `remote set-url`) writes the URL back, because
 * `set-url` hard-fails with `fatal: remote.<n>.url has multiple values` if a
 * prior task ran `git config --add remote.<n>.url ...` — which would wedge the
 * reused workspace permanently. `pushurl` is then PINNED rather than left
 * unset: an absent `pushurl` derives the push URL from `url` and so re-exposes
 * it to `url.<base>.pushInsteadOf`, whereas an explicit `pushurl` suppresses
 * that rewrite (verified against git 2.50.1).
 *
 * Existence is probed with `remote get-url` instead of using a failed
 * `remote add` as the signal: a genuine git failure (unwritable .git/config,
 * invalid remote name) would otherwise be swallowed and resurface as a
 * misleading error from the fallback command.
 */
async function ensureRemote(
  cwd: string,
  auth: GitAuth | undefined,
  remoteName: string,
  remoteUrl: string,
): Promise<void> {
  let exists = true;
  try {
    await runGit(["remote", "get-url", remoteName], cwd, auth);
  } catch {
    exists = false;
  }
  if (exists) {
    // Exit 128 ("no such section") happens when the remote is visible only via
    // an `include.path` in the local config. That is not something this layer
    // can clean, and `assertRemoteTargets` below refuses to proceed in that case,
    // so tolerate the failure here rather than masking it with a worse error.
    await runGit(["config", "--local", "--remove-section", `remote.${remoteName}`], cwd, auth).catch(() => undefined);
  }
  const add = runGit(["remote", "add", remoteName, remoteUrl], cwd, auth);
  if (exists) {
    // The section can survive removal when it came from an `include.path`, in
    // which case `remote add` reports "remote already exists". Pin what we can
    // and let `assertRemoteTargets` be the thing that fails closed.
    await add.catch(() => undefined);
  } else {
    await add;
  }
  await runGit(["config", "--local", "--replace-all", `remote.${remoteName}.url`, remoteUrl], cwd, auth);
  await runGit(["config", "--local", "--replace-all", `remote.${remoteName}.pushurl`, remoteUrl], cwd, auth);
}

/**
 * Read back the EFFECTIVE fetch AND push targets of a named remote and refuse
 * to hand the workspace over unless each is exactly the one URL the shell
 * intends. The shell is the permission authority here, so it verifies rather
 * than trusting its own write.
 *
 * This is not redundant with the reconstruction above. `url.<base>.insteadOf`
 * rewrites live outside the remote section and survive it; a local
 * `include.path` can smuggle a `pushurl` — or a second `remote.<n>.url` — that
 * `--unset-all`/`--remove-section` cannot even see (all verified against git
 * 2.50.1). `git remote get-url [--push] --all` applies every rewrite git would
 * apply, and asking for `--all` catches the multi-destination fan-out case,
 * not just a single wrong URL.
 *
 * !84: the FETCH direction is checked in its own right, and that is the point
 * of this round. Before it, the fetch was protected only INCIDENTALLY: a plain
 * `url.*.insteadOf` happens to rewrite the pinned `pushurl` too, so the
 * push-side read-back tripped first. Nothing guaranteed that coupling — and it
 * provably does not hold in general. An `include.path` that contributes a
 * `remote.<n>.url` BEFORE the shell's own value is invisible to
 * `get-url --push --all` (which still reports only the intended push URL) yet
 * is exactly what git fetches from. Measured:
 *
 *   get-url --all        origin -> <evil>, <intended>   <- what fetch resolves
 *   get-url --push --all origin -> <intended>           <- push guard sees nothing
 *
 * That is a fetch-only hijack, and it is the worse one: the task reviews and
 * edits the WRONG project's code before any push is attempted. Both directions
 * now go through one `assertRemoteDirection`, so a single rule, a single
 * diagnosis string and a single code path serve both and cannot drift.
 *
 * `git ls-remote --get-url` was considered as the fetch probe and rejected: it
 * resolves a URL string through the rewrite rules but prints only ONE value, so
 * it cannot enforce the "exactly one URL" invariant the push side already
 * enforces and is blind to a remote-section fan-out.
 *
 * The push direction is asserted BEFORE the fetch direction on purpose. Both
 * assertions run before ANY network operation, so the order is
 * security-neutral — no content and no ref can move between them. Keeping push
 * first means every refusal test written by the earlier hardening rounds keeps
 * its exact expectation, so this change cannot quietly weaken them.
 *
 * Rewrites are DETECTED, not deleted: they can legitimately come from the
 * container image or a global file (corporate ssh-for-https rewriting), and
 * silently deleting operator config would be a worse surprise than refusing.
 * The error therefore distinguishes a local rewrite (tampering by a previous
 * task in this workspace) from a global/system one (operator configuration), so
 * the failure is actionable.
 *
 * A local `git push --dry-run` was considered and rejected: it contacts the
 * remote, turning a transient GitLab blip into a preparation failure, and it
 * was measured to be no more accurate — `get-url --push` agreed with the real
 * push destination in every rewrite configuration probed.
 */
export async function assertRemoteTargets(
  cwd: string,
  auth: GitAuth | undefined,
  remoteName: string,
  expectedUrl: string,
): Promise<void> {
  await assertSafeNetworkConfig(cwd, auth, remoteName);
  await assertRemoteDirection(cwd, auth, remoteName, expectedUrl, "push");
  await assertRemoteDirection(cwd, auth, remoteName, expectedUrl, "fetch");
  await assertRemoteTransport(cwd, auth, remoteName);
}

async function assertSafeNetworkConfig(
  cwd: string,
  auth: GitAuth | undefined,
  remoteName: string,
): Promise<void> {
  const remotePrefix = `remote.${remoteName.toLowerCase()}.`;
  const entries = (await runGit(["config", "--show-scope", "--name-only", "--list"], cwd, auth))
    .split("\n")
    .map((line) => line.trim().split(/\s+/, 2));
  for (const [scope, rawKey] of entries) {
    const key = rawKey?.toLowerCase();
    if ((scope === "local" || scope === "worktree") && key && (
      key.startsWith("http.") ||
      key === "core.alternaterefscommand" ||
      key === "core.gitproxy" ||
      key === "fetch.bundleuri" ||
      key === `${remotePrefix}proxy` ||
      key === `${remotePrefix}proxyauthmethod` ||
      key === `${remotePrefix}vcs`
    )) {
      throw new Error(
        `refusing to prepare workspace: local Git network configuration "${rawKey}" ` +
          "can redirect or weaken authenticated fetches",
      );
    }
  }
}

async function assertRemoteDirection(
  cwd: string,
  auth: GitAuth | undefined,
  remoteName: string,
  expectedUrl: string,
  direction: "fetch" | "push",
): Promise<void> {
  const args = direction === "push"
    ? ["remote", "get-url", "--push", "--all", remoteName]
    : ["remote", "get-url", "--all", remoteName];
  const effective = (await runGit(args, cwd, auth))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (effective.length === 1 && effective[0] === expectedUrl) {
    return;
  }
  const verb = direction === "push" ? "pushes to" : "fetches from";
  throw new Error(
    `refusing to prepare workspace: remote "${remoteName}" ${verb} ${effective.join(", ") || "(nothing)"}, ` +
      `expected exactly ${expectedUrl} — ${await describeRewriteOrigin(cwd, auth)}`,
  );
}

/**
 * A URL read-back verifies WHERE git connects, not WHAT it runs there.
 * `remote.<n>.uploadpack` replaces the program executed on the far end, so an
 * `include.path` can point it at a wrapper that serves a completely different
 * repository while `get-url --all` still reports the intended URL and the
 * checked-out content is the attacker's. Reproduced end to end against real
 * bare repos, so this is closed rather than merely documented.
 *
 * `--remove-section` already clears a plain local value; only the smuggled
 * (`include.path`) and operator-set cases reach here, which is why the same
 * detect-and-refuse boundary applies instead of an unset. Non-local values are
 * legitimate operator configuration in some deployments, so refusing — not
 * deleting — is the correct failure.
 */
async function assertRemoteTransport(
  cwd: string,
  auth: GitAuth | undefined,
  remoteName: string,
): Promise<void> {
  for (const key of ["uploadpack", "receivepack"] as const) {
    const value = (await runGit(["config", "--get", `remote.${remoteName}.${key}`], cwd, auth)
      .catch(() => "")).trim();
    if (!value) {
      continue;
    }
    throw new Error(
      `refusing to prepare workspace: remote "${remoteName}" overrides ${key} with ${value}, ` +
        `which can serve another repository from the expected URL — ${await describeRewriteOrigin(cwd, auth)}`,
    );
  }
}

/** Shared diagnosis: local tampering by a previous task vs operator config. */
async function describeRewriteOrigin(cwd: string, auth: GitAuth | undefined): Promise<string> {
  const localRewrite = await runGit(["config", "--local", "--name-only", "--list"], cwd, auth)
    .then((output) => output.split("\n").some((key) => /^url\..*\.(push)?insteadof$/i.test(key.trim())))
    .catch(() => false);
  return localRewrite
    ? "a local url.*.insteadOf rewrite in this reused workspace redirects it"
    : "check for a url.*.insteadOf rewrite in global/system git config or the container image";
}

/**
 * Verify the OUTCOME, not just the configuration: after `checkout -B` and
 * `reset --hard`, HEAD must be on the branch the shell asked for and at exactly
 * the object the verified fetch landed. A `post-checkout` hook left by a
 * previous task can move HEAD after `reset --hard` returns, and no
 * config-level guard can see that.
 *
 * Honest about what this does NOT prove: it establishes internal consistency
 * between HEAD and the tracking ref, not the IDENTITY of the project. If a
 * fetch were redirected, the tracking ref and HEAD would agree perfectly on the
 * attacker's commit and this check would stay green — `assertRemoteTargets` is
 * what catches that. Real identity verification would need the MR head SHA,
 * which `MergeRequestRef` does not carry.
 */
async function assertCheckedOut(
  cwd: string,
  branch: string,
  sourceRef: string,
  auth: GitAuth,
): Promise<void> {
  const currentBranch = (await runGit(["branch", "--show-current"], cwd, auth)).trim();
  if (currentBranch !== branch) {
    throw new Error(
      `refusing to prepare workspace: checkout is on branch "${currentBranch || "(detached)"}", expected "${branch}"`,
    );
  }
  const fetched = (await runGit(["rev-parse", sourceRef], cwd, auth)).trim();
  const head = (await runGit(["rev-parse", "HEAD"], cwd, auth)).trim();
  if (head !== fetched) {
    throw new Error(
      `refusing to prepare workspace: HEAD is ${head}, expected the fetched ${sourceRef} at ${fetched}`,
    );
  }
}

async function emptyWorkspacePath(workspacePath: string): Promise<void> {
  await rm(workspacePath, { recursive: true, force: true });
  await mkdir(path.dirname(workspacePath), { recursive: true });
}

function remoteBranchRef(remoteName: string, branch: string): string {
  return `refs/remotes/${remoteName}/${branch}`;
}

function repoUrl(gitlabUrl: string, projectPath: string): string {
  return `${gitlabUrl.replace(/\/$/, "")}/${projectPath}.git`;
}

function isSameProject(left: ProjectRef, right: ProjectRef): boolean {
  return left.id === right.id && left.pathWithNamespace === right.pathWithNamespace;
}

function hasConflictingProjectIdentity(left: ProjectRef, right: ProjectRef): boolean {
  return (left.id === right.id || left.pathWithNamespace === right.pathWithNamespace) && !isSameProject(left, right);
}

export function mergeRequestWorkspacePath(root: string, projectId: number, iid: number, generation?: number): string {
  return projectWorkspacePath(root, projectId, mergeRequestWorkspaceSuffix(iid, generation));
}

function attemptSuffix(attempt?: MrAttempt): string {
  return attempt ? "-impl-" + createHash("sha256").update(JSON.stringify([attempt.taskId, attempt.runOwner])).digest("hex") : "";
}

export function approvedMrWorkspacePath(root: string, projectId: number, iid: number, generation: number, attempt: MrAttempt) {
  return mergeRequestWorkspacePath(root, projectId, iid, generation) + attemptSuffix(attempt);
}

export async function mrWorkspacePresent(source: string) {
  const info = await lstat(source).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return false;
  if (!info.isDirectory() || await realpath(source) !== path.join(await realpath(path.dirname(source)), path.basename(source))) {
    throw new Error("原工作区路径无法验证。");
  }
  return true;
}

function mergeRequestWorkspaceSuffix(iid: number, generation = 1): string {
  return generation > 1 ? `mr-${iid}-g${generation}` : `mr-${iid}`;
}

function projectWorkspacePath(root: string, projectId: number, suffix: string): string {
  return path.join(root, `${sanitizePathPart(String(projectId))}-${sanitizePathPart(suffix)}`);
}

function sanitizePathPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function sanitizeBranchName(value: string): string {
  return value
    .replace(/[^A-Za-z0-9_./-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/(^[/.]+|[/.]+$)/g, "") || "ci-agent/issue-task";
}

async function revParseHead(cwd: string, auth?: GitAuth): Promise<string> {
  return runGit(["rev-parse", "HEAD"], cwd, auth).then((value) => value.trim());
}

function issueBranchPush(headSha: string, ref: string) {
  // A reused connection can make libcurl replay receive-pack after a lost response.
  return ["-c", "http.version=HTTP/1.1", "-c", "http.extraHeader=Connection: close",
    "push", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${ref}:`, "origin", `${headSha}:${ref}`];
}

class GitCommandError extends Error {
  constructor(
    args: string[],
    readonly code: number | null,
    readonly stderr: string,
    readonly stdout: string,
  ) {
    super(`git ${args.join(" ")} failed: ${stderr || stdout}`);
  }
}

function shouldRetryCommitWithoutVerification(error: unknown): boolean {
  if (!(error instanceof GitCommandError)) {
    return false;
  }
  const output = `${error.stderr}\n${error.stdout}`;
  return /(?:\bhook\b|husky|lint-staged|\blint\b|eslint|prettier|pre-commit|commit-msg|prepare-commit-msg)/i
    .test(output);
}

// The isolated HTTPS fetch and local candidate export use this path. Limits are KiB
// under non-POSIX Bash. The descendants inherit the limits and process group.
async function transferLimited(args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, mode: "fetch" | "bundle") {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  budget.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const child = spawn("/bin/bash", ["-c",
      `ulimit -f ${mode === "bundle" ? 8192 : 1572864} && ulimit -v 1048576 && ulimit -t 60 && exec git "$@"`, "bounded-git", ...args],
    { cwd, env, detached: true, stdio: "ignore" });
    const stop = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* Group already exited. */ }
    };
    budget.addEventListener("abort", stop, { once: true });
    child.once("error", reject);
    child.once("close", code => {
      budget.removeEventListener("abort", stop);
      if (code === 0 && !budget.aborted) resolve("");
      else {
        stop();
        reject(new Error(`Bounded Git ${mode} failed`));
      }
    });
  });
}

async function runGit(
  args: string[],
  cwd?: string,
  auth?: GitAuth,
  extraEnv: NodeJS.ProcessEnv = {},
  signal?: AbortSignal,
): Promise<string> {
  const authEnvironment = await createGitAuthEnvironment(auth);
  const gitArgs = auth?.hardenPreparation
    ? [
      "-c", "core.hooksPath=/dev/null",
      "-c", "credential.helper=",
      "-c", "core.fsmonitor=false",
      ...args,
    ]
    : args;
  const inheritedEnvironment = auth?.hardenPreparation
    ? Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      PREPARATION_GIT_ENV.test(key) || (Boolean(auth.token) && PREPARATION_NETWORK_ENV.test(key))))
    : process.env;
  try {
    signal?.throwIfAborted();
    const env = {
      ...inheritedEnvironment,
      ...authEnvironment.env,
      ...extraEnv,
      ...(auth?.hardenPreparation ? { GIT_NO_REPLACE_OBJECTS: "1" } : {}),
      ...(auth?.isolateConfig ? { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } : {}),
    };
    if (auth?.boundedTransfer && cwd && signal) return await transferLimited(gitArgs, cwd, env, signal, auth.boundedTransfer);
    const child = spawn("git", gitArgs, { cwd, signal, stdio: ["ignore", "pipe", "pipe"], env });
    return await new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) {
          resolve(stdout);
          return;
        }
        reject(new GitCommandError(args, code, stderr.trim(), stdout.trim()));
      });
    });
  } finally {
    await authEnvironment.cleanup();
  }
}

async function createGitAuthEnvironment(auth: GitAuth | undefined): Promise<{
  env: NodeJS.ProcessEnv;
  cleanup(): Promise<void>;
}> {
  if (!auth?.token) {
    return { env: {}, cleanup: async () => undefined };
  }
  const askPassDir = await mkdtemp(path.join(tmpdir(), "ci-agent-git-askpass-"));
  const askPassPath = path.join(askPassDir, "askpass.sh");
  await writeFile(
    askPassPath,
    [
      "#!/usr/bin/env sh",
      "case \"$1\" in",
      "  *Username*) printf '%s\\n' \"$CI_AGENT_GIT_USERNAME\" ;;",
      "  *) printf '%s\\n' \"$CI_AGENT_GIT_PASSWORD\" ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  await chmod(askPassPath, 0o700);
  return {
    env: {
      GIT_ASKPASS: askPassPath,
      GIT_TERMINAL_PROMPT: "0",
      CI_AGENT_GIT_USERNAME: auth.username,
      CI_AGENT_GIT_PASSWORD: auth.token,
    },
    cleanup: async () => {
      await rm(askPassDir, { recursive: true, force: true });
    },
  };
}
