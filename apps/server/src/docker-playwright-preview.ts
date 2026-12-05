import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "./config.ts";
import type { PlaywrightPreviewFrameSource, PlaywrightPreviewLease } from "./ports/playwright-preview.ts";

const maxFrameBytes = 2 * 1024 * 1024;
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
          if (await realpath(location) !== location) return;
          const current = await stat(location);
          if (current.dev !== info.dev || current.ino !== info.ino || current.nlink !== 1) return;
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
