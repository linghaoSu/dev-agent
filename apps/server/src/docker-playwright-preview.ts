import { isPinnedSubstrateReview, savedRunnerRoute } from "./runner-route.ts";
import { providerResolvedFromTask } from "./provider-config.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import path from "node:path";
import type { Task } from "@ci-agent/shared";
import type { GitLabClient } from "@ci-agent/gitlab";
import type { AppConfig } from "./config.ts";
import type { PlaywrightPreviewFrameSource, PlaywrightPreviewLease } from "./ports/playwright-preview.ts";

const maxFrameBytes = 2 * 1024 * 1024;
export function canTunnelNativeDockerCodexOAuth(config: Pick<AppConfig, "serverEgressProxy">, task: Task): boolean {
  const provider = providerResolvedFromTask(task);
  return task.agent === "codex" && !config.serverEgressProxy && provider?.actual === "default" &&
    provider.nativeMethod === "oauth" && Boolean(provider.credentialId);
}

// Neither native Actors nor historical remote runs own a Docker preview.
export function isDockerPreviewTask(task: Task): boolean {
  return !isPinnedSubstrateReview(task) && savedRunnerRoute(task) !== "ax";
}

export function isDockerReview(task: Task): boolean {
  return isDockerPreviewTask(task) && Boolean(task.mergeRequest) && !task.issue && !task.privateReviewQuestion &&
    (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "MR_UPDATED_REVIEW" || task.trigger === "SLASH_REVIEW");
}

export function skipDockerSelenium(config: Pick<AppConfig, "playwrightBrowser">, task: Task): boolean {
  const listed = Boolean(config.playwrightBrowser?.projectOrigins[String(task.project.id)]);
  return isDockerReview(task)
    ? listed || (task.command?.kind === "review" && task.command.integration === false)
    : listed && isDockerPreviewTask(task) && task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" && !task.containerId;
}

// Only the verified task's own artifact directory is usable. The retained MR
// container can write anywhere under its browser mount, including sibling tasks.
export function hasIsolatedReviewArtifacts(task: Pick<Task, "id"> & Partial<Pick<Task, "payload">>): boolean {
  return (task.payload as { dockerPlaywrightReview?: unknown } | undefined)?.dockerPlaywrightReview === task.id;
}

export async function verifyDockerReviewHead(task: Task, gitlab: Partial<Pick<GitLabClient, "getMergeRequest">> | undefined,
  signal: AbortSignal): Promise<boolean> {
  if (!task.mergeRequest || !task.headSha || !gitlab?.getMergeRequest) return false;
  const project = task.project.id;
  try {
    const mr = await gitlab.getMergeRequest(project, task.mergeRequest.iid, AbortSignal.any([signal, AbortSignal.timeout(8_000)]));
    return mr.state === "opened" && mr.iid === task.mergeRequest.iid && mr.source_project_id === project &&
      mr.target_project_id === project && (mr.sha ?? mr.diff_refs?.head_sha) === task.headSha;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

export function canRunDockerPlaywrightReview(config: Pick<AppConfig, "playwrightBrowser">, task: Task): boolean {
  if (!isDockerReview(task) || !config.playwrightBrowser?.projectOrigins[String(task.project.id)]) return false;
  if (task.command?.kind === "review" && task.command.integration === false) return false;
  if (task.mergeRequest?.sourceProject && task.mergeRequest.sourceProject.id !== task.project.id) return false;
  const provider = providerResolvedFromTask(task);
  return task.agent === "codex" && Boolean(provider?.credentialId) && (provider?.actual === "copilot" ||
    (provider?.actual === "custom" && (provider.gateway === "codex-apikey" || provider.gateway === "codex-native-oauth")));
}

export function usesDockerPlaywright(config: Pick<AppConfig, "playwrightBrowser" | "runnerDockerNetwork" | "serverEgressProxy">, task: Task): boolean {
  if (task.trigger !== "ISSUE_PLAN_APPROVED_IMPLEMENTATION") {
    return hasIsolatedReviewArtifacts(task) && canRunDockerPlaywrightReview(config, task);
  }
  if (!isDockerPreviewTask(task) || task.containerId || !config.playwrightBrowser?.projectOrigins[String(task.project.id)]) return false;
  if (config.runnerDockerNetwork === "none") return true;
  // Bound Codex providers with a supported model transport can use a task-private socket.
  const provider = providerResolvedFromTask(task);
  return task.agent === "codex" && Boolean(provider?.credentialId) &&
    (provider?.actual === "copilot" || (provider?.actual === "custom" && provider.gateway !== undefined) ||
      canTunnelNativeDockerCodexOAuth(config, task));
}

export const dockerPlaywrightPreviewMount = "/run/ci-agent-playwright-preview";

function leaseDirectory(root: string, { taskId, generation, runOwner }: Readonly<PlaywrightPreviewLease>): string {
  const name = createHash("sha256").update(JSON.stringify([taskId, generation, runOwner])).digest("hex");
  return path.join(root, ".playwright-preview", name);
}

async function checkPrivateDirectory(directory: string): Promise<void> {
  const entry = await lstat(directory);
  if (!entry.isDirectory() || entry.uid !== process.getuid?.() || (entry.mode & 0o777) !== 0o700 || await realpath(directory) !== directory) {
    throw new Error("Docker Playwright preview directory is unsafe");
  }
}

export async function prepareDockerPlaywrightPreview(root: string, lease: Readonly<PlaywrightPreviewLease>) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = leaseDirectory(await realpath(root), lease);
  const parent = path.dirname(dir);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await checkPrivateDirectory(parent);
  await mkdir(dir, { mode: 0o700 });
  return { dir, close: () => rm(dir, { recursive: true, force: true }) };
}

export async function dockerPlaywrightPreviewUrl(
  config: Pick<AppConfig, "browserArtifactRoot">,
  task: Pick<Task, "id" | "status" | "generation" | "runOwner" | "runClaimUntil">,
): Promise<string | undefined> {
  if (!config.browserArtifactRoot || task.status !== "RUNNING" || !task.runOwner ||
      !task.runClaimUntil || !(Date.parse(task.runClaimUntil) > Date.now())) return;
  try {
    const dir = leaseDirectory(await realpath(config.browserArtifactRoot), {
      taskId: task.id, generation: task.generation ?? 1, runOwner: task.runOwner,
    });
    await checkPrivateDirectory(path.dirname(dir));
    await checkPrivateDirectory(dir);
    return "/web/tasks/" + encodeURIComponent(task.id) + "/playwright-preview";
  } catch {
    return undefined;
  }
}

export function createDockerPlaywrightPreviewFrames(config: Pick<AppConfig, "browserArtifactRoot">): PlaywrightPreviewFrameSource {
  return {
    async latestFrame(lease, signal) {
      if (!config.browserArtifactRoot) return;
      signal.throwIfAborted();
      try {
        const dir = leaseDirectory(await realpath(config.browserArtifactRoot), lease);
        await checkPrivateDirectory(path.dirname(dir));
        await checkPrivateDirectory(dir);
        const location = path.join(dir, "frame.jpg");
        const file = await open(location, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        try {
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1 || info.size < 5 || info.size > maxFrameBytes) return;
          // The producer replaces frames atomically. Read the snapshot already
          // opened for this lease even if the next frame has since been published.
          const jpeg = Buffer.alloc(info.size);
          const { bytesRead } = await file.read(jpeg, 0, jpeg.length, 0);
          signal.throwIfAborted();
          if (bytesRead === info.size) return { ...lease, jpeg };
        } finally {
          await file.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
    },
  };
}
