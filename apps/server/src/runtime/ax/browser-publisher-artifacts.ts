import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isAxReadFileNotFoundError } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { Prisma, type PrismaClient } from "@prisma/client";
import { browserArtifactSessionIds, readBrowserArtifacts } from "../../browser-artifacts.ts";
import type { AppConfig } from "../../config.ts";
import type { PlaywrightPreviewLease } from "../../ports/playwright-preview.ts";
import { databaseClock } from "../../prisma-store.ts";
import { browserTaskArtifactDir } from "../../runner-options.ts";
import type { TaskStore } from "../../store.ts";
import { axBrowserPublisherRef } from "./browser-publisher.ts";

const remoteRoot = "/workspace/browser-artifacts";
const maxIndexBytes = 1024 * 1024;

/** Import finalized Playwright files only from the publisher bound to the claiming run. */
export async function importAxBrowserPublisherArtifacts(input: {
  store: Pick<TaskStore, "getTask">;
  db: Pick<PrismaClient, "$transaction">;
  guest: Pick<AxGuestClient, "readFile">;
  config: Pick<AppConfig, "browserArtifactRoot">;
  lease: PlaywrightPreviewLease;
  publisher: AxTaskRef;
  signal?: AbortSignal;
}): Promise<void> {
  const { store, db, guest, config, lease, publisher, signal } = input;
  const task = await store.getTask(lease.taskId);
  const bound = task && axBrowserPublisherRef(task);
  const root = config.browserArtifactRoot;
  if (!task || !root || (task.generation ?? 1) !== lease.generation || task.runOwner !== lease.runOwner ||
      !bound || bound.name !== publisher.name || bound.atespace !== publisher.atespace) return;
  const target = browserTaskArtifactDir(task, config)!;
  await mkdir(path.dirname(target), { recursive: true });
  const stage = await mkdtemp(path.join(root, ".ax-playwright-"));
  try {
    if (!await copyArtifact("manifest.json", maxIndexBytes)) return;
    const manifest: unknown = JSON.parse(await readFile(path.join(stage, "manifest.json"), "utf8"));
    for (const session of browserArtifactSessionIds(manifest)) {
      await copyArtifact(`sessions/${session}/timeline.jsonl`, maxIndexBytes);
    }
    const files = new Set<string>();
    for (const operation of (await readBrowserArtifacts(stage)).operations) {
      if (operation.screenshotPath) files.add(operation.screenshotPath);
      if (operation.videoPath) files.add(operation.videoPath);
    }
    for (const file of files) await copyArtifact(file);

    await db.$transaction(async tx => {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${task.id} FOR UPDATE`);
      const row = await tx.task.findUnique({
        where: { id: task.id },
        select: { status: true, runOwner: true, runClaimUntil: true, generation: true },
      });
      signal?.throwIfAborted();
      if (!row || row.status !== "RUNNING" || row.runOwner !== lease.runOwner || (row.generation ?? 1) !== lease.generation ||
          !row.runClaimUntil || row.runClaimUntil <= await databaseClock(tx)) {
        throw new Error("AX browser artifacts lost their task claim before publication");
      }
      await rename(stage, target);
    });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }

  async function copyArtifact(relative: string, maxBytes?: number): Promise<boolean> {
    const output = path.join(stage, relative);
    await mkdir(path.dirname(output), { recursive: true });
    const chunks = guest.readFile(publisher, path.posix.join(remoteRoot, relative), signal, 60_000);
    try {
      await pipeline(Readable.from(bounded(chunks, maxBytes)), createWriteStream(output, { mode: 0o600, flags: "wx" }), { signal });
      return true;
    } catch (error) {
      if (!isAxReadFileNotFoundError(error)) throw error;
      await rm(output, { force: true });
      return false;
    }
  }
}

async function* bounded(chunks: AsyncIterable<Buffer>, limit: number | undefined) {
  let bytes = 0;
  for await (const chunk of chunks) {
    bytes += chunk.length;
    if (limit !== undefined && bytes > limit) throw new Error("AX browser artifact index exceeds the supported size");
    yield chunk;
  }
}
