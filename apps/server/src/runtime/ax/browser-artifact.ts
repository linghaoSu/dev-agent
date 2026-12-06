import path from "node:path";
import { mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { axExecutionDirectory, type AxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { Prisma, type PrismaClient } from "@prisma/client";
import { databaseClock } from "../../prisma-store.ts";
import type { RunnerExecutionCheckpoint, Task } from "@ci-agent/shared";
import { AX_WORKSPACE_ROOT } from "./workspace/ax-workspace.ts";
import { sameAxExecution } from "./execution/checkpoint.ts";
import { browserTaskArtifactDir } from "../../runner-options.ts";
import type { AppConfig } from "../../config.ts";
import type { TaskQueueStore } from "../../store.ts";
import { MAX_AX_PLAYWRIGHT_RECEIPT_BYTES, stageAxPlaywrightTimeline } from "./playwright-timeline.ts";

const helper = "/opt/ci-agent/ax-browser-screenshot.mjs";
const maxPngBytes = 8 * 1024 * 1024;
const maxVideoBytes = 32 * 1024 * 1024;
const webmSignature = Buffer.from("1a45dfa3", "hex");
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

export async function importAxBrowserScreenshot(input: {
  task: Task;
  config: Pick<AppConfig, "browserArtifactRoot" | "seleniumRemoteUrl">;
  guest: Pick<AxGuestClient, "startProcess" | "followProcess">;
  store: Pick<TaskQueueStore, "getTask">;
  db: Pick<PrismaClient, "$queryRaw" | "$transaction">;
  execution: AxExecution;
  runOwner: string;
  signal?: AbortSignal;
}): Promise<void> {
  const { config, execution, guest, runOwner, signal, store, task } = input;
  const root = config.browserArtifactRoot;
  const target = browserTaskArtifactDir(task, config);
  if (!root || !target || (!execution.playwright && !config.seleniumRemoteUrl) || !/^agent-[a-f0-9]{64}$/.test(execution.executionId) ||
      execution.directory !== axExecutionDirectory(AX_WORKSPACE_ROOT, execution.executionId)) return;

  function stillOwned(current: Pick<Task, "status" | "runOwner" | "runClaimUntil" | "runnerExecution"> | undefined, now: number): boolean {
    const checkpoint = current?.runnerExecution;
    return current?.status === "RUNNING" && current.runOwner === runOwner &&
      Boolean(current.runClaimUntil && Date.parse(current.runClaimUntil) > now) &&
      checkpoint?.phase === "exited" && checkpoint.exitCode === 0 && sameAxExecution(execution, checkpoint.execution);
  }

  const publish = async (stage: string) => {
    await input.db.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${task.id} FOR UPDATE`);
      const row = await tx.task.findUnique({
        where: { id: task.id },
        select: { status: true, runOwner: true, runClaimUntil: true, runnerExecutionJson: true },
      });
      signal?.throwIfAborted();
      if (!row || !stillOwned({
        status: row.status,
        runOwner: row.runOwner ?? undefined,
        runClaimUntil: row.runClaimUntil?.toISOString(),
        runnerExecution: row.runnerExecutionJson as unknown as RunnerExecutionCheckpoint,
      }, (await databaseClock(tx)).getTime())) return;
      // Publish the complete directory while the exact owner is still fenced.
      // Linux replaces a pre-created empty directory. A nonempty one wins.
      await rename(stage, target);
    });
  };

  signal?.throwIfAborted();
  if (!stillOwned(await store.getTask(task.id) ?? undefined, (await databaseClock(input.db)).getTime())) return;
  const playwright = execution.playwright === true;
  if (playwright) {
    await mkdir(path.dirname(target), { recursive: true });
    const stage = await mkdtemp(path.join(root, ".ax-playwright-"));
    try {
      const receiptPath = path.join(stage, ".receipt");
      const receipt = await open(receiptPath, "wx", 0o600);
      const timeoutMs = 90_000;
      let size = 0;
      let complete = false;
      let legacyHelper = false;
      let stderrBytes = 0;
      const unsupportedMessage = Buffer.from("AX browser screenshot unavailable\n");
      const diagnostics: Buffer[] = [];
      try {
        const started = await guest.startProcess(execution.task, {
          command: ["/usr/local/bin/node", helper, execution.executionId, "playwright-v2"],
          cwd: "/workspace", timeoutMs,
          env: { HOME: "/workspace", PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
        }, signal);
        const { process } = await guest.followProcess(execution.task, started.processId, {
          signal, timeoutMs,
          async onOutput(stream, chunk) {
            if (stream === "stderr") {
              stderrBytes += chunk.length;
              if (stderrBytes <= unsupportedMessage.length) diagnostics.push(Buffer.from(chunk));
              return;
            }
            size += chunk.length;
            if (size > MAX_AX_PLAYWRIGHT_RECEIPT_BYTES) throw new Error("Invalid AX Playwright receipt size");
            await receipt.writeFile(chunk);
          },
        });
        complete = process.exitCode === 0 && stderrBytes === 0;
        legacyHelper = process.exitCode === 1 && size === 0 && stderrBytes === unsupportedMessage.length &&
          Buffer.concat(diagnostics).equals(unsupportedMessage);
      } finally {
        await receipt.close();
      }
      if (complete) {
        if (await stageAxPlaywrightTimeline(receiptPath, stage)) await publish(stage);
        return;
      }
      // Older images only understand the original Playwright capture mode.
      // Never publish a partial V2 stream after a helper or transfer failure.
      if (!legacyHelper) return;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  const timeoutMs = playwright ? 30_000 : 10_000;
  const maxBytes = playwright ? 8 + maxPngBytes + maxVideoBytes : maxPngBytes;
  const process = await guest.startProcess(execution.task, {
    command: ["/usr/local/bin/node", helper, execution.executionId, ...(playwright ? ["playwright"] : [])],
    cwd: "/workspace", timeoutMs,
    env: { HOME: "/workspace", PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
  }, signal);
  const chunks: Buffer[] = [];
  let bytes = 0;
  const result = await guest.followProcess(execution.task, process.processId, {
    signal, timeoutMs,
    onOutput(source, buffer) {
      if (!buffer.length) return;
      if (source !== "stdout" || (bytes += buffer.length) > maxBytes) throw new Error("Invalid AX browser artifact output");
      chunks.push(buffer);
    },
  });
  if (result.process.exitCode !== 0 || !bytes) return;
  const output = Buffer.concat(chunks, bytes);
  let png = output;
  let video: Buffer | undefined;
  if (playwright) {
    if (output.length < 8) return;
    const pngBytes = output.readUInt32BE();
    const videoBytes = output.readUInt32BE(4);
    if (pngBytes > maxPngBytes || videoBytes > maxVideoBytes || output.length !== 8 + pngBytes + videoBytes) return;
    png = output.subarray(8, 8 + pngBytes);
    if (videoBytes) {
      video = output.subarray(8 + pngBytes);
      if (video.length < 8 || !video.subarray(0, 4).equals(webmSignature)) return;
    }
  }
  if (png.length < 45 || !png.subarray(0, 8).equals(pngSignature) ||
      png.readUInt32BE(8) !== 13 || png.toString("ascii", 12, 16) !== "IHDR" ||
      png.readUInt32BE(16) * png.readUInt32BE(20) > 16_777_216 ||
      png.readUInt32BE(16) === 0 || png.readUInt32BE(20) === 0 ||
      !png.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))) return;

  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  // mkdtemp creates a 0700 directory outside the Docker task and retained MR mounts.
  // Keep the final rename atomic and let a cross-device layout fail closed.
  const stage = await mkdtemp(path.join(root, ".ax-screenshot-"));
  try {
    // Generate the evidence index on the server. No Grid ID or guest-controlled
    // manifest, timeline, session marker, or path reaches the host.
    await mkdir(path.join(stage, "sessions/ax/screenshots"), { recursive: true });
    await writeFile(path.join(stage, "sessions/ax/screenshots/screenshot.png"), png);
    const videoPath = video ? "videos/session.webm" : undefined;
    if (videoPath && video) {
      await mkdir(path.join(stage, "sessions/ax/videos"));
      await writeFile(path.join(stage, "sessions/ax", videoPath), video);
    }
    const operation = { operationId: "screenshot", action: "screenshot", status: "ok", ...(videoPath ? { videoPath } : {}) };
    await writeFile(path.join(stage, "sessions/ax/timeline.jsonl"), JSON.stringify(operation) + "\n");
    await writeFile(path.join(stage, "manifest.json"), JSON.stringify({ sessions: ["ax"] }));
    await publish(stage);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
