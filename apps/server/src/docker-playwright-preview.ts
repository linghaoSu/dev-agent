import { isPinnedSubstrateReview, savedRunnerRoute } from "./runner-route.ts";
import { providerResolvedFromTask } from "./provider-config.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import path from "node:path";
import type { Task } from "@ci-agent/shared";
import { gitlabUserAuthConfigured, type AppConfig } from "./config.ts";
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

// These tasks share the scoped browser and Reporter-only preview. Approved
// Issue implementations use the separate deployment policy below.
export function isDockerVisualTask(task: Task): boolean {
  if (!isDockerPreviewTask(task) || task.privateReviewQuestion) return false;
  if (task.trigger === "ISSUE_PLANNED_IMPLEMENTATION") {
    return Boolean(task.issue && !task.mergeRequest && !task.containerId && !task.approvalActor);
  }
  return Boolean(task.mergeRequest) && !task.issue &&
    (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "MR_UPDATED_REVIEW" || task.trigger === "SLASH_REVIEW");
}

// A historical MR mount was writable by sibling tasks. Only use the isolated
// directory owned by the verified task.
export function hasIsolatedReviewArtifacts(task: Pick<Task, "id"> & Partial<Pick<Task, "payload">>): boolean {
  return (task.payload as { dockerPlaywrightReview?: unknown } | undefined)?.dockerPlaywrightReview === task.id;
}

type BrowserConfig = Pick<AppConfig, "playwrightBrowser" | "gitlabOAuthClientId" | "gitlabOAuthClientSecret" | "gitlabUserTokenEncryptionKey">;

export function canRunDockerPlaywrightReview(config: BrowserConfig, task: Task): boolean {
  if (!isDockerVisualTask(task) || !config.playwrightBrowser?.projectOrigins[String(task.project.id)]) return false;
  if (task.command?.kind === "review" && task.command.integration === false) return false;
  if (task.mergeRequest?.sourceProject && task.mergeRequest.sourceProject.id !== task.project.id) return false;
  const provider = providerResolvedFromTask(task);
  if (task.agent !== "codex" || !provider?.credentialId) return false;
  if (task.trigger === "ISSUE_PLANNED_IMPLEMENTATION") {
    if (!config.playwrightBrowser.directIssueOrigins?.[String(task.project.id)] || !gitlabUserAuthConfigured(config)) return false;
  } else if (provider.actual === "copilot") return true;
  return provider.actual === "custom" && (provider.gateway === "codex-apikey" || provider.gateway === "codex-native-oauth");
}

export function usesDockerPlaywright(config: BrowserConfig & Pick<AppConfig, "runnerDockerNetwork" | "serverEgressProxy">, task: Task): boolean {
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
