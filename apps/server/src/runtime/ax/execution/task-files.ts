import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { SkillSnapshot } from "@ci-agent/shared";
import { axExecutionDirectory, type AxPrivateFile } from "../../../../../../packages/runner/src/ax/execution.ts";
import type { AppConfig } from "../../../config.ts";
import type { TaskExecutionFilePreparation } from "../../../ports/task-execution-files.ts";
import { readAxPrivateSourceFile } from "../credentials/ax-credential-files.ts";
import { artifactCapabilitiesEnv, taskCapabilitiesHostDir } from "../../../runner-options.ts";
import { parseArtifactWorkspaceCapabilities } from "../../../artifacts/pin.ts";
import { blobFileNameForDigest, stripSha256Prefix } from "../../../artifacts/types.ts";
import { RUNNER_SKILL_ROOT } from "../../../skills/resolver.ts";
import { AX_WORKSPACE_ROOT } from "../workspace/ax-workspace.ts";
import { taskAxAgentExecutionId } from "./ax-task-agent.ts";

export function prepareAxFilesForStage(config: AppConfig): TaskExecutionFilePreparation["prepareTaskFiles"] {
  return ({ taskId, stage, skills, capabilities }) => prepareAxTaskFiles({
    taskId, config, skills, capabilities,
    executionRoot: AX_WORKSPACE_ROOT, executionId: taskAxAgentExecutionId(taskId, stage),
  });
}

/** Return task-local prompt paths; never overwrite the server's skill snapshots. */
export async function prepareAxTaskFiles(input: {
  taskId: string; config: AppConfig; executionRoot: string; executionId: string;
  skills: SkillSnapshot[]; capabilities?: { hostFile: string }; publishedReview?: string; askContext?: string;
}): Promise<{ skills: SkillSnapshot[]; env: Record<string, string>; privateFiles: AxPrivateFile[];
  axAskPublishedReviewFile?: string; askContextFile?: string }> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.taskId) || input.skills.some((skill) => skill.taskId !== input.taskId ||
      !/^[a-f0-9]{64}$/.test(skill.contentHash) || digest(skill.content) !== skill.contentHash)) {
    throw new Error("AX skill snapshots differ from the task or content hash");
  }
  const home = `${axExecutionDirectory(input.executionRoot, input.executionId)}/private`;
  const privateFiles: AxPrivateFile[] = [];
  const files = new Map<string, AxPrivateFile>();
  let bytes = 0;
  let treeEntries = 0;
  const add = (file: AxPrivateFile) => {
    if (files.has(file.path)) throw new Error("Duplicate AX task private file");
    bytes += Buffer.byteLength(file.content);
    // ponytail: in-memory private request, 128 MiB/10,000 files; larger inputs need streamed blob delivery.
    if (bytes > 128 * 1024 * 1024 || files.size >= 10_000) throw new Error("AX task private files exceed the transfer budget");
    privateFiles.push(file);
    files.set(file.path, file);
  };
  // Skill packages (prompt-skill-separation stage 4): each pinned version is an
  // immutable directory under SKILL_STORE_ROOT, mounted at RUNNER_SKILL_ROOT for
  // Docker. A remote sandbox has no such mount, so every package version a
  // snapshot names is copied whole (same-package references resolve relative to
  // the skill file) and the snapshot's path is rewritten to the private copy.
  const packageRoots = new Map<string, string>();
  for (const skill of input.skills) {
    if (skill.source !== "package") continue;
    if (!skill.packageName || !skill.packageSha || !input.config.skillStoreRoot) throw new Error("AX skill package has no configured store root");
    const key = `${skill.packageName}/${skill.packageSha}`;
    if (packageRoots.has(key)) continue;
    const root = path.resolve(input.config.skillStoreRoot, skill.packageName, skill.packageSha);
    const relative = path.relative(path.resolve(input.config.skillStoreRoot), root);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("AX skill package escapes the store root");
    packageRoots.set(key, root);
    await copyTree(root, `skills/package/${key}`);
  }
  const skills = input.skills.map((skill) => {
    let target: string;
    if (skill.source === "package" && skill.filePath) {
      const containerRoot = path.posix.join(RUNNER_SKILL_ROOT, skill.packageName!, skill.packageSha!);
      const relative = path.posix.relative(containerRoot, skill.filePath);
      if (!relative || relative.startsWith("..") || path.posix.isAbsolute(relative)) throw new Error("AX skill path escapes its package root");
      target = `skills/package/${skill.packageName}/${skill.packageSha}/${relative}`;
      const file = files.get(target);
      if (!file || digest(file.content) !== skill.contentHash) throw new Error("AX skill source changed after preparation");
    } else if (skill.filePath) {
      // Legacy global/project skill directories were removed; a path outside a package cannot be delivered.
      throw new Error("AX skill path has no configured source root");
    } else {
      target = `skills/inline/${digest(skill.id)}/SKILL.md`;
      add({ path: target, content: skill.content });
    }
    return { ...skill, filePath: `${home}/${target}` };
  });
  let env: Record<string, string> = {};
  if (input.capabilities) {
    const directory = taskCapabilitiesHostDir(input.taskId, input.config);
    if (!directory || path.resolve(input.capabilities.hostFile) !== path.resolve(directory, "agent-capabilities.json")) {
      throw new Error("AX capabilities file differs from the task scope");
    }
    const raw = await readAxPrivateSourceFile(directory, "agent-capabilities.json");
    const capabilities = raw && parseArtifactWorkspaceCapabilities(JSON.parse(raw.toString("utf8")));
    if (!capabilities) throw new Error("Invalid or missing AX task capabilities");
    const blobRoot = `${home}/artifacts/blobs`;
    const transferred = new Set<string>();
    const pins = [];
    for (const item of capabilities.artifact_workspace.pins) {
      const hex = stripSha256Prefix(item.pin.hash);
      const filename = blobFileNameForDigest(item.pin.hash);
      if (!transferred.has(hex)) {
        const content = await readAxPrivateSourceFile(path.join(input.config.artifactRoot!, "blobs"), filename, 32 * 1024 * 1024);
        if (!content || digest(content) !== hex) throw new Error("AX pinned artifact is missing or its digest changed");
        add({ path: `artifacts/blobs/${filename}`, content });
        transferred.add(hex);
      }
      pins.push({ ...item, pin: { ...item.pin, path: `${blobRoot}/${filename}` } });
    }
    const target = "artifacts/agent-capabilities.json";
    add({ path: target, content: JSON.stringify({ artifact_workspace: { ...capabilities.artifact_workspace, root: blobRoot, pins } }) });
    env = artifactCapabilitiesEnv(`${home}/${target}`);
  }
  const publishedReviewPath = "mr-ask/published-review.json";
  const askContextPath = "mr-ask/context.json";
  if (input.publishedReview !== undefined) add({ path: publishedReviewPath, content: input.publishedReview });
  if (input.askContext !== undefined) add({ path: askContextPath, content: input.askContext });
  return {
    skills, env, privateFiles,
    ...(input.publishedReview !== undefined ? { axAskPublishedReviewFile: `${home}/${publishedReviewPath}` } : {}),
    ...(input.askContext !== undefined ? { askContextFile: `${home}/${askContextPath}` } : {}),
  };

  async function copyTree(root: string, target: string, relative = "", depth = 0): Promise<void> {
    if (depth > 32 || !(await lstat(path.join(root, relative))).isDirectory()) throw new Error("AX skill tree is not a bounded plain directory");
    for (const entry of (await readdir(path.join(root, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      if (++treeEntries > 10_000) throw new Error("AX skill tree exceeds the transfer budget");
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) { await copyTree(root, target, child, depth + 1); continue; }
      if (!entry.isFile()) throw new Error("AX skill tree contains a symlink or nonregular resource");
      const info = await lstat(path.join(root, child));
      const content = await readAxPrivateSourceFile(root, child, 32 * 1024 * 1024);
      if (content === undefined) throw new Error("AX skill resource disappeared during transfer");
      add({ path: `${target}/${child.split(path.sep).join("/")}`, content,
        ...((info.mode & 0o111) ? { executable: true } : {}) });
    }
  }
}

function digest(value: Buffer | string): string { return createHash("sha256").update(value).digest("hex"); }
