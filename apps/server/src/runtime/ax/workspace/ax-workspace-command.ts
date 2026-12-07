import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { DEFAULT_AGENT_GIT_USER_EMAIL, DEFAULT_AGENT_GIT_USER_NAME } from "../../../agent-git-identity.ts";
import { assertRemoteTargets, isReusableWorkspace, WorkspaceProvider } from "../../../workspace.ts";
import { withWorkspaceGitLog } from "../../../workspace-git-retry.ts";
import { AX_PROJECT_REFERENCE_CHECKOUT, assertAxCommitsSource, assertAxProjectSource, type AxProjectSource } from "./ax-workspace-commits.ts";
import { assertAxInputSize, assertAxInstallInputs, axPlatformInputWorkspacePath, type AxInstallInputsOperation } from "./ax-agent-inputs.ts";
import { hostAgentInputWriter } from "../../../agent-input-writer.ts";
import type { AxWorkspaceInput, AxWorkspaceOperationInput, AxWorkspaceOperationResult } from "./ax-workspace.ts";

async function readPostflightGit(workspace: string, args: string[], input?: string): Promise<string> {
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "credential.helper=", ...args], {
        cwd: workspace, encoding: "utf8", timeout: 15_000, maxBuffer: 2_097_152,
        env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" },
      }, (error, output) => error ? reject(error) : resolve(output));
      child.stdin?.end(input);
    });
    return stdout.trim();
  } catch { throw new Error("Controlled MR postflight Git evidence is unavailable"); }
}

async function initialize(root: string, executionId?: string): Promise<void> {
  if (!path.isAbsolute(root) || root === "/" || path.resolve(root) !== root || root.includes("\0")) {
    throw new Error("Invalid AX workspace root");
  }
  let current = "/";
  for (const part of root.split("/").filter(Boolean)) {
    current = path.join(current, part);
    await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(current)).isDirectory()) throw new Error("AX workspace root contains a symlink or non-directory");
  }
  const directories = [root, path.join(root, "repositories"), path.join(root, "state")];
  if (executionId !== undefined) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(executionId)) throw new Error("Invalid AX workspace execution identity");
    const executions = path.join(root, "state", ".ci-agent", "executions");
    directories.push(path.dirname(executions), executions, path.join(executions, executionId), path.join(executions, executionId, "inputs"));
  }
  for (const directory of directories) {
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    await assertPrivateDirectory(directory);
  }
}

async function assertPrivateDirectory(directory: string): Promise<void> {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new Error("AX workspace directory must be owned, private and not a symlink");
  }
}

async function assertPrivateHome(home: string): Promise<void> {
  const controlled = path.basename(home) === "home" && path.basename(path.dirname(home)) === "private";
  if (!path.isAbsolute(home) || path.resolve(home) !== home || /[\u0000-\u001f\u007f]/.test(home) ||
      (path.basename(home) !== "private" && !controlled)) throw new Error("Invalid AX native private directory");
  let current = "/";
  for (const part of home.split("/").filter(Boolean)) {
    current = path.join(current, part);
    if (!(await lstat(current)).isDirectory()) throw new Error("AX workspace root contains a symlink or non-directory");
  }
  await assertPrivateDirectory(home);
  if (controlled) await assertPrivateDirectory(path.dirname(home));
}

/** The execution bridge exclusively creates HOME before this command runs.
 * Never create or repair an existing HOME; only add the CLI's private children. */
async function initializePrivate(home: string, agent: string): Promise<void> {
  if (path.basename(home) !== "private" || !["codex", "opencode"].includes(agent)) throw new Error("Invalid AX native private directory");
  await assertPrivateHome(home);
  const children = [".config", ".local", ".local/share", ...(agent === "codex"
    ? [".codex"] : [".config/opencode", ".local/share/opencode"])];
  for (const child of children) {
    const directory = path.join(home, child);
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    await assertPrivateDirectory(directory);
  }
}

async function copyNodeHeaders(source: string, destination?: string): Promise<void> {
  for (const name of await readdir(source)) {
    const from = path.join(source, name), to = destination === undefined ? undefined : path.join(destination, name), stat = await lstat(from);
    if (stat.isDirectory()) {
      if (to) await mkdir(to, { mode: 0o700 });
      await copyNodeHeaders(from, to);
    } else if (stat.isFile()) {
      if (to) { await copyFile(from, to, constants.COPYFILE_EXCL); await chmod(to, 0o600); }
    } else throw new Error("AX Node header assets must contain plain files and directories");
  }
}

async function assertNodeHeaders(directory: string): Promise<string> {
  const headers = path.join(directory, "include", "node");
  for (const child of [path.join(directory, "include"), headers]) {
    if (!(await lstat(child)).isDirectory()) throw new Error("AX Node headers must contain plain files and directories");
  }
  for (const file of [path.join(directory, "installVersion"), ...["node.h", "node_version.h", "config.gypi", "common.gypi"].map(name => path.join(headers, name))]) {
    if (!(await lstat(file)).isFile()) throw new Error("AX Node headers are incomplete or invalid");
  }
  const versionHeader = await readFile(path.join(headers, "node_version.h"), "utf8");
  const version = ["MAJOR", "MINOR", "PATCH"].map(part => new RegExp(`^#define[ \\t]+NODE_${part}_VERSION[ \\t]+(\\d+)\\b`, "m").exec(versionHeader)?.[1]).join(".");
  if (version !== process.versions.node || (await readFile(path.join(directory, "installVersion"), "utf8")).trim() !== "11") {
    throw new Error("AX Node headers do not match this Node runtime and cache format");
  }
  await copyNodeHeaders(headers);
  return version;
}

async function initializeNodeCache(home: string, cacheRoot?: string): Promise<void> {
  await assertPrivateHome(home);
  const cache = cacheRoot ?? (process.env.XDG_CACHE_HOME || path.join(home, ".cache"));
  if (!path.isAbsolute(cache) || path.resolve(cache) !== cache || /[\u0000-\u001f\u007f]/.test(cache)) throw new Error("Invalid AX Node cache root");
  if (cache !== home && !cache.startsWith(`${home}/`)) return;
  const source = "/opt/ci-agent/node-gyp-headers";
  const sourceStat = await lstat(source).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!sourceStat) return;
  let current = "/";
  for (const part of source.split("/").filter(Boolean)) {
    current = path.join(current, part);
    if (!(await lstat(current)).isDirectory()) throw new Error("AX Node header assets must contain plain files and directories");
  }
  const version = await assertNodeHeaders(source);
  const headers = path.join(source, "include", "node");
  const devdir = path.join(cache, "node-gyp"), directory = path.join(devdir, version);
  current = home;
  for (const part of path.relative(home, devdir).split(path.sep)) {
    current = path.join(current, part);
    await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    await assertPrivateDirectory(current);
  }
  const existing = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) { await assertPrivateDirectory(directory); await assertNodeHeaders(directory); return; }
  const staging = await mkdtemp(path.join(devdir, ".node-cache-"));
  let reserved = false;
  try {
    await mkdir(path.join(staging, "include"), { mode: 0o700 });
    await mkdir(path.join(staging, "include", "node"), { mode: 0o700 });
    await copyNodeHeaders(headers, path.join(staging, "include", "node"));
    await writeFile(path.join(staging, "installVersion"), "11\n", { flag: "wx", mode: 0o600 });
    try { await mkdir(directory, { mode: 0o700 }); reserved = true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await assertPrivateDirectory(directory);
      await assertNodeHeaders(directory);
      return;
    }
    await rename(staging, directory);
    reserved = false;
  } finally {
    if (reserved) await rmdir(directory).catch(() => {});
    await rm(staging, { recursive: true, force: true });
  }
}

async function readInput(root: string, receipt?: string): Promise<unknown> {
  // Receipt lives outside Git; it cannot become an agent commit or be removed by git clean.
  const prefix = `${root}/state/.ci-agent/executions/`;
  const match = receipt?.startsWith(prefix) && /^([A-Za-z0-9_-]{1,128})\/workspace\.json$/.exec(receipt.slice(prefix.length));
  if (receipt !== undefined && (!match || path.resolve(receipt) !== receipt || receipt.includes("\0"))) {
    throw new Error("AX workspace receipt must be inside private state");
  }
  if (match) await initialize(root, match[1]);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 1_048_576) throw new Error("AX workspace input is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const PROJECT_REFERENCE_RECEIPT = ".git/ci-agent-project-reference.json";

async function assertProjectReferenceMount(mountPath: string, mode: "ro" | "rw"): Promise<void> {
  if (!/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(mountPath) || path.resolve(mountPath) !== mountPath) {
    throw new Error("Invalid AX project reference mount");
  }
  const mounts = (await readFile("/proc/self/mountinfo", "utf8")).split("\n").map(line => line.split(" "));
  const matches = mounts.filter(fields => fields[4] === mountPath);
  if (matches.length !== 1 || !matches[0]![5]?.split(",").includes(mode) || await realpath(mountPath) !== mountPath) {
    throw new Error(mode === "ro" ? "AX project reference mount is not read-only" : "AX project reference mount is not writable");
  }
}

function projectReferenceLockPath(checkout: string, lockPath: string): string {
  if (!/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(lockPath) || path.normalize(lockPath) !== lockPath ||
      lockPath.split("/").some(part => part === "." || part === ".." || part === ".git")) {
    throw new Error("Invalid AX project reference lockfile");
  }
  return path.join(checkout, lockPath);
}

async function readProjectReferenceLockDigest(file: string): Promise<string> {
  if (await realpath(file) !== file || !(await lstat(file)).isFile()) throw new Error("Invalid AX project reference lockfile");
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

/** Run by the trusted preparer on the writable side, before admitting the reader. */
async function seedProjectReference(mountPath: string, lockPath: string): Promise<void> {
  await assertProjectReferenceMount(mountPath, "rw");
  const input = await readInput(mountPath) as AxWorkspaceInput;
  if (input?.source?.kind !== "project" || input.source.reference || !input.config) throw new Error("Invalid AX project seed input");
  assertAxProjectSource(input.source, input.project, input.expectedHeadSha);
  const destination = path.join(mountPath, AX_PROJECT_REFERENCE_CHECKOUT);
  projectReferenceLockPath(destination, lockPath);
  const staging = await mkdtemp(path.join(mountPath, ".seed-"));
  try {
    const provider = new WorkspaceProvider({ ...input.config, workspaceRoot: staging });
    const prepared = await provider.prepareProjectCommit(input.project, input.source, input.expectedHeadSha!);
    const lockSha256 = await readProjectReferenceLockDigest(projectReferenceLockPath(prepared.workspacePath, lockPath));
    const receipt = JSON.stringify({ version: 1, taskId: input.source.ownerId, projectId: input.project.id,
      projectPath: input.project.pathWithNamespace, headSha: prepared.headSha, lockPath, lockSha256 });
    await writeFile(path.join(prepared.workspacePath, PROJECT_REFERENCE_RECEIPT), receipt, { flag: "wx", mode: 0o600 });
    // A finished checkout contains .git, so a repeated seed cannot replace it.
    await rename(prepared.workspacePath, destination);
    process.stdout.write(receipt);
  } catch {
    throw new Error("AX project reference could not be seeded");
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function prepareProjectReference(root: string, source: AxProjectSource, project: AxWorkspaceInput["project"], headSha: string) {
  const { mountPath, lockPath, lockSha256 } = source.reference!;
  if (!/^[a-f0-9]{64}$/.test(lockSha256)) throw new Error("Invalid AX project reference");
  await assertProjectReferenceMount(mountPath, "ro");
  const checkout = path.join(mountPath, AX_PROJECT_REFERENCE_CHECKOUT);
  if (await realpath(checkout) !== checkout) throw new Error("Invalid AX project reference checkout");
  const head = await readPostflightGit(checkout, ["rev-parse", "--verify", "HEAD^{commit}"])
    .catch(() => { throw new Error("AX project reference Git head is unavailable"); });
  if (head !== headSha) throw new Error("AX project reference commit differs from the queued commit");
  const lock = projectReferenceLockPath(checkout, lockPath);
  if (await readProjectReferenceLockDigest(lock) !== lockSha256) {
    throw new Error("AX project reference lockfile differs from its prepared digest");
  }
  const receiptPath = path.join(checkout, PROJECT_REFERENCE_RECEIPT);
  if (await realpath(receiptPath) !== receiptPath || !(await lstat(receiptPath)).isFile()) {
    throw new Error("AX project reference receipt is invalid");
  }
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  if (receipt?.version !== 1 || receipt.taskId !== source.ownerId || receipt.projectId !== project.id ||
      receipt.projectPath !== project.pathWithNamespace || receipt.headSha !== headSha ||
      receipt.lockPath !== lockPath || receipt.lockSha256 !== lockSha256) {
    throw new Error("AX project reference receipt differs from the queued task");
  }
  const workspacePath = axPlatformInputWorkspacePath(root, source.ownerId);
  await mkdir(workspacePath, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  await assertPrivateDirectory(workspacePath);
  return { workspacePath, headSha };
}

async function prepare(root: string, receipt: string): Promise<void> {
  const input = await readInput(root, receipt) as AxWorkspaceInput;
  if (!input?.config || !input.project ||
      (input.expectedHeadSha !== undefined ? !/^[a-f0-9]{40}$/.test(input.expectedHeadSha) : input.source?.kind !== "issue") ||
      !["mergeRequest", "issue", "commits", "project"].includes(input.source?.kind)) throw new Error("Invalid AX workspace preparation input");
  if (input.source.kind === "commits") assertAxCommitsSource(input.source, input.expectedHeadSha);
  if (input.source.kind === "project") assertAxProjectSource(input.source, input.project, input.expectedHeadSha);
  const provider = new WorkspaceProvider({ ...input.config, workspaceRoot: path.join(root, "repositories") }, timing => {
    console.log(`AX workspace Git timings ${JSON.stringify(timing)}`);
  });
  const source = input.source;
  const workspace = await withWorkspaceGitLog((message) => { console.log(message); }, () => {
    switch (source.kind) {
      case "mergeRequest": return provider.prepareMergeRequest(input.project, source.mergeRequest, source.generation, input.identity);
      case "commits": return provider.prepareMergeRequestCommits(input.project, source.mergeRequest, source.ownerId, source.shas);
      case "project": return source.reference
        ? prepareProjectReference(root, source, input.project, input.expectedHeadSha!)
        : provider.prepareProjectCommit(input.project, source, input.expectedHeadSha!);
      case "issue": return provider.prepareIssue(input.project, source.issue, source.ownerId, input.identity);
    }
  });
  if (input.expectedHeadSha !== undefined && workspace.headSha !== input.expectedHeadSha) throw new Error("AX workspace branch moved from the pinned commit; refresh task context before execution");
  const directory = await lstat(workspace.workspacePath);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || await realpath(workspace.workspacePath) !== workspace.workspacePath) {
    throw new Error("AX prepared repository must be owned, canonical and not a symlink");
  }
  await chmod(workspace.workspacePath, 0o700);
  await assertPrivateDirectory(workspace.workspacePath);
  if (input.gitTransport) {
    // Setup uses the ordinary transient askpass. Stock Git inside the owned
    // Workspace later sends the same opaque grant only to this transport URL.
    const base = input.config.gitlabUrl.replace(/\/$/, "");
    const basicGrant = Buffer.from(`oauth2:${input.config.gitlabToken}`).toString("base64");
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/git", ["config", "--local", "--replace-all", `http.${base}/.extraHeader`, `Authorization: Basic ${basicGrant}`],
        { cwd: workspace.workspacePath, timeout: 5_000 }, error => error ? reject(new Error("AX scoped Git configuration failed")) : resolve());
    });
  }
  await writeFile(receipt, JSON.stringify({ version: 1, ...workspace }), { flag: "wx", mode: 0o600 });
}

/**
 * Phase 2 2.3-5b: installs the staged agent inputs into the task's workspace with the Docker side's own writer
 * (agent-input-writer.ts), then removes the staging directory whatever happened. A staged entry that is not a plain
 * file of this user (a symlink, say) is refused before anything is written.
 */
async function installInputs(operation: AxInstallInputsOperation): Promise<void> {
  try {
    // Phase 2 2.3-5c: staging another call left behind (a replayed install writes its staging but never runs) goes first.
    // One sandbox serves one task, whose installs run one at a time, so no other install's staging is in use.
    const stagingRoot = path.dirname(operation.staging);
    for (const entry of await readdir(stagingRoot)) {
      if (path.join(stagingRoot, entry) !== operation.staging) await rm(path.join(stagingRoot, entry), { recursive: true, force: true });
    }
    const staging = await lstat(operation.staging);
    if (!staging.isDirectory() || staging.uid !== process.getuid?.()) throw new Error("AX agent input staging must be a plain directory of this user");
    const files: Record<string, string> = {};
    let total = 0;
    for (const name of operation.files) {
      const filename = path.join(operation.staging, name);
      const stat = await lstat(filename);
      if (!stat.isFile() || stat.uid !== process.getuid?.()) throw new Error(`AX agent input ${name} is not a plain staged file`);
      total += stat.size;
      assertAxInputSize(total);
      const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const data = await handle.readFile();
        if (operation.platform && createHash("sha256").update(data).digest("hex") !== operation.platform.inputSha256) {
          throw new Error("AX project platform input does not match its sealed digest");
        }
        files[name] = data.toString("utf8");
      } finally { await handle.close(); }
    }
    await hostAgentInputWriter(operation.workspacePath, operation.platform ? { skipGitExclude: true } : undefined)
      .writeFiles(operation.directory, files, operation.remove);
  } finally {
    await rm(operation.staging, { recursive: true, force: true });
  }
}

async function operate(root: string, receipt?: string): Promise<void> {
  const input = await readInput(root, receipt) as AxWorkspaceOperationInput;
  if (!input?.config || !input.operation ||
      !["changes", "identity", "attribution", "controlledMrPostflight", "rebaseCandidateProof", "publishVerifiedRebase", "commitIssue", "discardIssue", "installInputs"].includes(input.operation.kind)) {
    throw new Error("Invalid AX workspace operation");
  }
  // Phase 2 2.3-5b: checked again here, before anything is read or written.
  if (input.operation.kind === "installInputs") assertAxInstallInputs(input.operation, root);
  const operation = input.operation;
  if (!receipt && operation.kind !== "controlledMrPostflight") throw new Error("Controlled probe only supports a fixed readonly Git proof");
  const workspace = operation.kind === "commitIssue" || operation.kind === "publishVerifiedRebase"
    ? operation.input.workspacePath : operation.workspacePath;
  const prefix = `${root}/repositories/`;
  if (typeof workspace !== "string" || !workspace.startsWith(prefix) ||
      !/^[A-Za-z0-9_.-]+$/.test(workspace.slice(prefix.length)) || [".", ".."].includes(workspace.slice(prefix.length))) {
    throw new Error("AX workspace operation must target a direct managed repository");
  }
  const auth = { token: "", username: "oauth2", hardenPreparation: true };
  if (operation.kind === "installInputs" && operation.platform) {
    await assertPrivateDirectory(root);
    await assertPrivateDirectory(path.dirname(workspace));
    await mkdir(workspace, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    await assertPrivateDirectory(workspace);
  } else {
    const exists = await lstat(workspace).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" && operation.kind === "discardIssue") return undefined;
      throw error;
    });
    if (exists && (!exists.isDirectory() || (operation.kind !== "discardIssue" && !await isReusableWorkspace(workspace, auth)))) {
      throw new Error("AX workspace operation requires a plain repository rooted at the managed path");
    }
  }
  const provider = new WorkspaceProvider({ ...input.config, workspaceRoot: path.join(root, "repositories") });
  let result: AxWorkspaceOperationResult;
  switch (operation.kind) {
    case "changes":
      if (!/^[a-f0-9]{40}$/.test(operation.preparedHeadSha)) throw new Error("Invalid AX prepared SHA");
      result = { kind: operation.kind, value: await provider.getWorkspaceChanges(workspace, operation.preparedHeadSha) };
      break;
    case "identity":
      await provider.configureLocalGitIdentity(workspace, operation.identity);
      result = { kind: operation.kind, value: null };
      break;
    case "attribution":
      if (!/^(?:HEAD|[a-f0-9]{40})(?:\.\.(?:HEAD|[a-f0-9]{40}))?$/.test(operation.range)) throw new Error("Invalid AX attribution range");
      await provider.validateCommitAttribution(workspace, operation.range);
      result = { kind: operation.kind, value: null };
      break;
    case "controlledMrPostflight": {
      const scope = operation.scope;
      if (!scope || scope.kind !== "ax-mr-writer" || !/^[a-f0-9]{40}$/.test(scope.headSha)
        || !Number.isSafeInteger(scope.sourceProjectId) || scope.sourceProjectId < 1
        || typeof scope.sourceBranch !== "string" || !scope.sourceBranch || scope.sourceBranch.length > 256 || /[\u0000-\u001f\u007f]/.test(scope.sourceBranch)) {
        throw new Error("Controlled MR postflight requires frozen source facts");
      }
      const branch = await readPostflightGit(workspace, ["symbolic-ref", "--quiet", "HEAD"]);
      const head = await readPostflightGit(workspace, ["rev-parse", "--verify", "HEAD^{commit}"]);
      if (branch !== `refs/heads/${scope.sourceBranch}` || !/^[a-f0-9]{40}$/.test(head)) throw new Error("Controlled MR postflight branch differs from its frozen source");
      await readPostflightGit(workspace, ["merge-base", "--is-ancestor", scope.headSha, head]);
      const range = `${scope.headSha}..${head}`;
      // Run the trusted policy over immutable objects. The agent can edit the
      // repository's Git alias, validator script and bot config, so those are
      // not proof for a controlled writer's final result.
      const policy = input.config.gitCoAuthorPolicy ?? "required", botEmail = input.config.gitUserEmail ?? DEFAULT_AGENT_GIT_USER_EMAIL;
      const trailer = `Co-authored-by: ${input.config.gitUserName ?? DEFAULT_AGENT_GIT_USER_NAME} <${botEmail}>`;
      if (!["required", "forbid"].includes(policy)) throw new Error("Invalid controlled MR attribution policy");
      const revisions = await readPostflightGit(workspace, ["rev-list", range]);
      for (const commit of revisions ? revisions.split("\n") : []) {
        if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Invalid controlled MR commit identity");
        const body = await readPostflightGit(workspace, ["show", "-s", "--format=%B", commit]);
        if (policy === "forbid") {
          const trailers = await readPostflightGit(workspace, ["interpret-trailers", "--parse"], body + "\n");
          if (/^co[- ]?author(ed)?(-by)?\s*:/im.test(trailers)) throw new Error("Controlled MR commit must not contain co-author metadata");
        } else if (await readPostflightGit(workspace, ["show", "-s", "--format=%ae", commit]) !== botEmail
          && body.split("\n").filter(line => line === trailer).length !== 1) {
          throw new Error("Controlled MR commit attribution is invalid");
        }
      }
      const commits = await readPostflightGit(workspace, ["log", "--format=%H%x00%P%x00%an%x00%ae%x00%cn%x00%ce%x00%B", range]);
      if (await readPostflightGit(workspace, ["status", "--porcelain"]) || await readPostflightGit(workspace, ["rev-parse", "--verify", "HEAD^{commit}"]) !== head
        || await readPostflightGit(workspace, ["symbolic-ref", "--quiet", "HEAD"]) !== branch) throw new Error("Controlled MR workspace changed during postflight");
      result = { kind: operation.kind, value: { baseSha: scope.headSha, finalHeadSha: head, sourceProjectId: scope.sourceProjectId, sourceBranch: scope.sourceBranch,
        attributionHash: createHash("sha256").update(JSON.stringify({ range, commits, policy, botEmail, trailer })).digest("hex") } };
      break;
    }
    case "rebaseCandidateProof": {
      const { sourceBranch, sourceSha, targetSha } = operation;
      const sha = /^[a-f0-9]{40}$/;
      if (typeof sourceBranch !== "string" || !sourceBranch || sourceBranch.length > 256 ||
          !sha.test(sourceSha) || !sha.test(targetSha)) throw new Error("AX rebase proof requires a frozen source and target");
      const git = (args: string[]) => readPostflightGit(workspace, args);
      const branch = await git(["symbolic-ref", "--quiet", "HEAD"]);
      if (branch !== `refs/heads/${sourceBranch}`) throw new Error("AX rebase candidate is on the wrong source branch");
      for (const commit of [sourceSha, targetSha]) {
        if (await git(["rev-parse", "--verify", `${commit}^{commit}`]) !== commit) {
          throw new Error("AX rebase proof did not resolve a frozen commit");
        }
      }
      const candidateSha = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
      try { await git(["merge-base", "--is-ancestor", targetSha, candidateSha]); }
      catch { throw new Error("AX rebase candidate does not contain the frozen target"); }
      const candidateTree = await git(["rev-parse", "--verify", `${candidateSha}^{tree}`]);
      if (await git(["status", "--porcelain"]) || await git(["rev-parse", "--verify", "HEAD^{commit}"]) !== candidateSha ||
          await git(["symbolic-ref", "--quiet", "HEAD"]) !== branch) throw new Error("AX rebase workspace changed during verification");
      result = { kind: operation.kind, value: { sourceBranch, sourceSha, targetSha, candidateSha, candidateTree } };
      break;
    }
    case "publishVerifiedRebase":
      result = { kind: operation.kind, value: await provider.publishVerifiedRebase(operation.input) };
      break;
    case "commitIssue":
      // An agent can edit local Git config. Recheck effective targets before
      // passing push credentials; a remote alias alone does not prove identity.
      await assertRemoteTargets(workspace, auth, "origin",
        `${input.config.gitlabUrl.replace(/\/$/, "")}/${operation.input.project.pathWithNamespace}.git`);
      result = { kind: operation.kind, value: await provider.commitAndPushIssueBranch(operation.input) };
      break;
    case "discardIssue":
      await provider.discardIssueWorkspace(workspace);
      result = { kind: operation.kind, value: null };
      break;
    case "installInputs":
      await installInputs(operation);
      result = { kind: operation.kind, value: null };
  }
  if (receipt) await writeFile(receipt, JSON.stringify({ version: 1, ...result }), { flag: "wx", mode: 0o600 });
  else process.stdout.write(JSON.stringify({ version: 1, ...result }));
}

try {
  const [operation, root, receipt, ...extra] = process.argv.slice(2);
  if (operation === "initialize" && root) await initialize(root, receipt);
  else if (operation === "initialize-private" && root && receipt) await initializePrivate(root, receipt);
  else if (operation === "initialize-node-cache" && root && extra.length === 0) await initializeNodeCache(root, receipt);
  else if (operation === "seed-project-reference" && root && receipt && extra.length === 0) await seedProjectReference(root, receipt);
  else if (operation === "prepare" && root && receipt) await prepare(root, receipt);
  else if (operation === "operate" && root && receipt) await operate(root, receipt);
  else if (operation === "controlled-probe" && root && !receipt) await operate(root);
  else throw new Error("Usage: ax-workspace.mjs initialize <root> [execution-id] | initialize-private <home> codex|opencode | initialize-node-cache <home> [cache-root] | seed-project-reference <mount> <lockfile> | prepare|operate <root> <receipt>");
} catch (error) {
  console.error(error instanceof Error ? error.message : "AX workspace preparation failed");
  process.exitCode = 1;
}
