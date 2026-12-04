import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { waitForStableVideo } from "../../apps/server/src/browser-cleanup.ts";
import type { Task } from "../../packages/shared/src/index.ts";

const proofPath = "sessions/bound/screenshots/worker-proof.png";
const recordingPath = "sessions/bound/videos/session.mp4";

export function browserPlayback(task: Task, artifactRoot: string, videoRoot: string) {
  assert(/^[A-Za-z0-9_-]{1,128}$/u.test(task.id) && path.isAbsolute(artifactRoot));
  const target = path.join(artifactRoot, task.id);
  const operations: { operationId: string; action: string; status: string; videoTimeMs: number }[] = [];
  let clock: number | undefined;
  const scratch = path.join(artifactRoot, ".proof-" + task.id);
  let screenshot: { session: string; png: Buffer } | undefined;

  return {
    get screenshot() { return screenshot; },
    video: path.join(target, recordingPath),
    started() { clock = performance.now(); },
    observe(session: string, response: unknown) {
      assert(clock !== undefined);
      const payload = response as { value?: unknown };
      assert.equal(typeof payload?.value, "string");
      assert((payload.value as string).length <= 12 * 1024 * 1024);
      const png = Buffer.from(payload.value as string, "base64");
      assert(png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")));
      assert.equal(png.readUInt32BE(16), 96);
      assert.equal(png.readUInt32BE(20), 64);
      screenshot = { session, png };
      operations.push({ operationId: "worker-proof", action: "screenshot", status: "ok", videoTimeMs: Math.round(performance.now() - clock) });
    },
    async finalize(session: string, signal?: AbortSignal): Promise<void> {
      assert.equal(screenshot?.session, session);
      const rawVideo = path.join(videoRoot, `${session}.mp4`);
      const deadline = Date.now() + 40_000;
      let finalized: string | undefined;
      while (!finalized && Date.now() < deadline) {
        signal?.throwIfAborted();
        finalized = await waitForStableVideo(videoRoot, session, 2_500);
        if (!finalized) await sleep(100, undefined, { signal });
      }
      signal?.throwIfAborted();
      assert.equal(finalized, rawVideo, "Recorder did not finalize the exact session MP4");
      await mkdir(path.dirname(path.join(scratch, proofPath)), { recursive: true });
      await mkdir(path.dirname(path.join(scratch, recordingPath)), { recursive: true });
      await writeFile(path.join(scratch, proofPath), screenshot!.png);
      await copyFile(rawVideo, path.join(scratch, recordingPath));
      signal?.throwIfAborted();
      await writeFile(path.join(scratch, "sessions/bound/timeline.jsonl"), operations.map(operation => JSON.stringify(operation)).join("\n") + "\n");
      await writeFile(path.join(scratch, "manifest.json"), JSON.stringify({ sessions: ["bound"] }));
      await mkdir(path.dirname(target), { recursive: true });
      await rename(scratch, target);
    },
    async assertRange(app: { inject(input: { method: "GET"; url: string; headers?: Record<string, string> }): Promise<{ statusCode: number; headers: Record<string, unknown>; rawPayload: Buffer; json(): unknown }> }, headers?: Record<string, string>) {
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}`, headers });
      const data = detail.json() as { browserArtifacts?: { operations?: Array<{ screenshotUrl?: string; videoUrl?: string; videoTimeMs?: number }> } };
      const row = data.browserArtifacts?.operations?.[0];
      assert(row?.screenshotUrl && row.videoUrl && Number.isFinite(row.videoTimeMs));
      const video = path.join(target, recordingPath);
      const bytes = await readFile(video);
      const range = await app.inject({ method: "GET", url: row.videoUrl, headers: { ...headers, range: "bytes=0-31" } });
      assert.equal(range.statusCode, 206);
      assert.equal(range.headers["content-range"], `bytes 0-31/${bytes.length}`);
      assert(range.rawPayload.equals(bytes.subarray(0, 32)));
      const photo = await app.inject({ method: "GET", url: row.screenshotUrl, headers });
      assert.equal(photo.statusCode, 200);
      assert(photo.rawPayload.equals(screenshot?.png ?? Buffer.alloc(0)));
      return { video, videoTimeMs: row.videoTimeMs!, range: 206, pngSha256: createHash("sha256").update(photo.rawPayload).digest("hex") };
    },
  };
}
