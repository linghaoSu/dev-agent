import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32, inflateSync } from "node:zlib";
import { z } from "zod";

export const browserBundleBodyLimit = 1_572_864;
const maxPng = 1_048_576;
export const browserRecordingDurationMs = 30 * 60_000;
export const browserRecordingLimit = 8 * 1024 * 1024;
const targetSha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const action = z.object({
  action: z.enum(["open", "navigate", "click", "fill", "press", "text", "title", "url", "screenshot", "focus"]),
  status: z.enum(["ok", "failed"]),
  timestamp: z.string().datetime({ precision: 3 }),
  pngBase64: z.string().max(4 * Math.ceil(maxPng / 3)).optional(),
}).strict();
const recording = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().positive().max(browserRecordingLimit),
}).strict();
const schema = z.discriminatedUnion("version", [
  z.object({ version: z.literal(1), targetSha, operations: z.array(action).min(1).max(32) }).strict(),
  z.object({
    version: z.literal(2),
    targetSha,
    operations: z.array(action.extend({ videoTimeMs: z.number().int().nonnegative().max(browserRecordingDurationMs).optional() })).min(1).max(32),
    recording: recording.optional(),
  }).strict(),
]);
export type BrowserBundle = z.infer<typeof schema>;

// Only Chromium's 8-bit, non-interlaced RGB/RGBA screenshots. Reject ancillary
// text, profiles, animation, trailing streams and unbounded decompression.
function validScreenshot(base64: string): boolean {
  const png = Buffer.from(base64, "base64");
  if (png.length > maxPng || png.toString("base64") !== base64 || png.toString("hex", 0, 8) !== "89504e470d0a1a0a") return false;
  const data: Buffer[] = [];
  let stride = 0;
  let height = 0;
  let srgb = false;
  for (let pos = 8; pos + 12 <= png.length;) {
    const size = png.readUInt32BE(pos);
    const end = pos + 8 + size;
    if (end + 4 > png.length || crc32(png.subarray(pos + 4, end)) !== png.readUInt32BE(end)) return false;
    const name = png.toString("latin1", pos + 4, pos + 8);
    const bytes = png.subarray(pos + 8, end);
    if (pos === 8) {
      if (name !== "IHDR" || size !== 13 || bytes[8] !== 8 || ![2, 6].includes(bytes[9]) || bytes.readUIntBE(10, 3) !== 0) return false;
      const width = bytes.readUInt32BE(0);
      height = bytes.readUInt32BE(4);
      if (!width || !height || width > 4096 || height > 4096 || width * height > 4_194_304) return false;
      stride = width * (bytes[9] === 2 ? 3 : 4) + 1;
    } else if (name === "sRGB" && !srgb && !data.length && size === 1 && bytes[0] <= 3) {
      srgb = true;
    } else if (name === "IDAT" && data.length < 512) {
      data.push(bytes);
    } else if (name === "IEND" && !size && end + 4 === png.length && data.length) {
      const compressed = Buffer.concat(data);
      const expected = stride * height;
      try {
        const { buffer, engine } = inflateSync(compressed, { info: true, maxOutputLength: expected }) as unknown as
          { buffer: Buffer; engine: { bytesWritten: number } };
        if (buffer.length !== expected || engine.bytesWritten !== compressed.length) return false;
        for (let i = 0; i < expected; i += stride) if (buffer[i] > 4) return false;
        return true;
      } catch {
        return false;
      }
    } else {
      return false;
    }
    pos = end + 4;
  }
  return false;
}

export function parseBrowserBundle(value: unknown): BrowserBundle | undefined {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return;
  const { operations } = parsed.data;
  if (parsed.data.version === 1) {
    const last = operations.filter(op => op.action === "screenshot" && op.status === "ok").at(-1);
    for (const operation of operations) {
      if (operation === last) {
        if (!operation.pngBase64 || !validScreenshot(operation.pngBase64)) return;
      } else if (operation.pngBase64 !== undefined) return;
    }
  } else {
    const timed = parsed.data.operations.some(op => op.videoTimeMs !== undefined);
    if (timed !== Boolean(parsed.data.recording)) return;
    let count = 0;
    let total = 0;
    for (const { action, status, pngBase64 } of operations) {
      if (pngBase64 === undefined) continue;
      total += Buffer.byteLength(pngBase64, "base64");
      if (action !== "screenshot" || status !== "ok" || ++count > 4 || total > maxPng || !validScreenshot(pngBase64)) return;
    }
  }
  return parsed.data;
}

type Scope = { taskId: string; runId: string; actorUid: string };
// Keep this binding outside manifest.json, which is returned with the task preview.
export function recordingBinding(scope: Scope, head: string, media: z.infer<typeof recording>): string {
  return createHash("sha256").update(JSON.stringify([
    scope.taskId, scope.runId, scope.actorUid, head, media.sha256, media.bytes,
  ])).digest("hex");
}

type Outcome = "accepted" | "conflict";
type Staged = { commit(): Promise<Outcome>; dispose(): Promise<void> };
const fileOptions = { flag: "wx", mode: 0o600 } as const;
let stagingCount = 0;

async function existing(directory: string, session: string): Promise<Outcome | undefined> {
  try {
    if (!(await lstat(directory)).isDirectory()) return "conflict";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const manifest = path.join(directory, "manifest.json");
  try {
    const info = await lstat(manifest);
    if (info.isFile() && info.nlink === 1 && info.size <= 256 &&
      await readFile(manifest, "utf8") === JSON.stringify({ sessions: [session] })) return "accepted";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return "conflict";
}

// Call only after signature and scope verification. Stage outside the receipt
// transaction, recheck the active run under lock before commit, dispose in finally.
export async function stageBrowserBundle(root: string, scope: Scope, bundle: BrowserBundle): Promise<Staged> {
  if (!path.isAbsolute(root) || !/^[A-Za-z0-9_-]{1,128}$/.test(scope.taskId) || scope.taskId === "mr") {
    throw new Error("Invalid browser storage scope");
  }
  const destination = path.join(root, scope.taskId);
  const id = createHash("sha256").update(JSON.stringify([scope.taskId, scope.runId, scope.actorUid, bundle])).digest("hex");
  await mkdir(root, { mode: 0o700, recursive: true });
  if (!(await lstat(root)).isDirectory()) throw new Error("Invalid browser storage root");
  if (await existing(destination, id)) {
    return { async commit() { return (await existing(destination, id)) ?? "conflict"; }, async dispose() {} };
  }
  if (stagingCount >= 4) throw new Error("Too many pending browser uploads");
  ++stagingCount;
  let staging: string | undefined;
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    --stagingCount;
    if (staging) await rm(staging, { recursive: true, force: true });
  };
  try {
    const stats = await statfs(root);
    if (stats.bavail * stats.bsize < 256 * 1024 * 1024 + 4 * browserBundleBodyLimit) throw new Error("Insufficient browser storage");
    staging = await mkdtemp(path.join(root, ".native-upload-"));
    const session = path.join(staging, "sessions", id);
    const screenshots = path.join(session, "screenshots");
    await mkdir(screenshots, { recursive: true, mode: 0o700 });
    const rows: string[] = [];
    if (bundle.version === 2 && bundle.recording) {
      await writeFile(path.join(session, "recording.sha256"), recordingBinding(scope, bundle.targetSha, bundle.recording), fileOptions);
    }
    for (const [index, operation] of bundle.operations.entries()) {
      const { action, status, timestamp, pngBase64 } = operation;
      const time = "videoTimeMs" in operation ? operation.videoTimeMs : undefined;
      const operationId = String(index + 1);
      if (pngBase64) await writeFile(path.join(screenshots, operationId + ".png"), Buffer.from(pngBase64, "base64"), fileOptions);
      rows.push(JSON.stringify({ operationId, action, status, timestamp,
        ...(time !== undefined && { videoTimeMs: time, videoPath: "videos/session.webm" }),
        ...(pngBase64 && { screenshotPath: "screenshots/" + operationId + ".png" }) }));
    }
    await writeFile(path.join(session, "timeline.jsonl"), rows.join("\n") + "\n", fileOptions);
    await writeFile(path.join(staging, "manifest.json"), JSON.stringify({ sessions: [id] }), fileOptions);
    return {
      dispose,
      async commit() {
        const current = await existing(destination, id);
        if (current) return current;
        if (!staging || disposed) throw new Error("Browser staging expired");
        try {
          await rename(staging, destination);
          staging = undefined;
          return "accepted";
        } catch (error) {
          const raced = await existing(destination, id);
          if (raced) return raced;
          throw error;
        }
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
