import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { browserRecordingDurationMs, browserRecordingLimit, recordingBinding } from "./browser-artifacts.ts";

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid browser recording");
}

// Only the finalized, seekable WebM written by Playwright's bundled ffmpeg.
// Walk known container levels (no recursion). Reject unknown-size elements,
// overruns and element floods without decoding compressed frames in the API.
function* elements(bytes: Buffer, budget: { remaining: number }) {
  let at = 0;
  function vint(id: boolean) {
    const width = Math.clz32(bytes[at]) - 23;
    requireValid(width <= (id ? 4 : 8) && at + width <= bytes.length);
    let value = id ? bytes[at] : bytes[at] & (255 >> width);
    for (let i = 1; i < width; i++) value = value * 256 + bytes[at + i];
    requireValid(id || value < 2 ** (7 * width) - 1);
    at += width;
    return value;
  }
  while (at < bytes.length) {
    requireValid(--budget.remaining >= 0);
    const id = vint(true);
    const size = vint(false);
    requireValid(size <= bytes.length - at);
    yield { id, data: bytes.subarray(at, at + size) };
    at += size;
  }
}

function uint(data: Buffer) {
  requireValid(data.length >= 1 && data.length <= 6);
  return data.readUIntBE(0, data.length);
}

export function validBrowserRecording(body: Buffer): boolean {
  if (!body.length || body.length > browserRecordingLimit) return false;
  const budget = { remaining: 200_000 };
  function one(bytes: Buffer, id: number) {
    let match: Buffer | undefined;
    for (const el of elements(bytes, budget)) {
      if (el.id !== id) continue;
      requireValid(!match);
      match = el.data;
    }
    requireValid(match);
    return match;
  }
  try {
    const file = elements(body, budget);
    const header = file.next().value;
    const segment = file.next().value;
    requireValid(header && header.id === 0x1a45dfa3 && one(header.data, 0x4282).toString("latin1") === "webm");
    requireValid(segment && segment.id === 0x18538067 && file.next().done);
    const info = one(segment.data, 0x1549a966);
    requireValid(uint(one(info, 0x2ad7b1)) === 1_000_000); // millisecond timecodes
    const length = one(info, 0x4489);
    requireValid(length.length === 4 || length.length === 8);
    const duration = length.length === 4 ? length.readFloatBE() : length.readDoubleBE();
    // Playwright pads the final frame when stopping. Bound that mux tail
    // separately from the 30-minute limit on actual operation offsets.
    requireValid(duration > 0 && duration <= browserRecordingDurationMs + 2_000);
    const track = one(one(segment.data, 0x1654ae6b), 0xae);
    requireValid(uint(one(track, 0xd7)) === 1 && uint(one(track, 0x83)) === 1);
    requireValid(one(track, 0x86).toString("latin1") === "V_VP9");
    const video = one(track, 0xe0);
    const width = uint(one(video, 0xb0));
    const height = uint(one(video, 0xba));
    requireValid(width && height && width <= 4096 && height <= 4096 && width * height <= 4_194_304);
    let last = -1;
    let indexed = false;
    for (const { id, data } of elements(segment.data, budget)) {
      if (id === 0x1c53bb6b) { // Cues
        for (const cue of elements(data, budget)) if (cue.id === 0xbb) indexed = true;
      } else if (id === 0x1f43b675) { // Cluster
        // Read the timecode in the same pass as blocks to bound the work for long videos.
        let start: number | undefined;
        for (const block of elements(data, budget)) {
          if (block.id === 0xe7) {
            requireValid(start === undefined);
            start = uint(block.data);
          } else if (block.id === 0xa3) { // SimpleBlock, track 1 without lacing
            const b = block.data;
            requireValid(start !== undefined && b.length > 4 && b[0] === 0x81 && !(b[3] & 6));
            const time = start + b.readInt16BE(1);
            requireValid(time >= 0 && time >= last && time <= duration && (b[4] >> 6) === 2);
            if (last < 0) {
              // VP9 profile 0 key frame with sync code and matching coded dimensions.
              requireValid((b[3] & 128) && b.length >= 13 && (b[4] & 0xfc) === 0x80 && b.readUIntBE(5, 3) === 0x498342);
              requireValid(((b.readUIntBE(8, 3) >>> 4) & 65535) + 1 === width);
              requireValid(((b.readUIntBE(10, 3) >>> 4) & 65535) + 1 === height);
            }
            last = time;
          } else requireValid([0xbf, 0xec, 0xa7, 0xab].includes(block.id));
        }
      } else requireValid([0x114d9b74, 0xec, 0xbf, 0x1549a966, 0x1654ae6b, 0x1254c367].includes(id));
    }
    return indexed && last >= 0;
  } catch {
    return false;
  }
}

type RecordingScope = { taskId: string; runId: string; actorUid: string; targetSha: string };
type Outcome = "accepted" | "conflict" | "missing";
type Staged = { commit(): Promise<Outcome>; dispose(): Promise<void> };
const sha256 = (body: Buffer) => createHash("sha256").update(body).digest("hex");
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function privateFile(file: string, max: number) {
  const info = await lstat(file);
  return info.isFile() && info.nlink === 1 && info.size <= max ? readFile(file) : undefined;
}

// Only resolve server-generated directories. The recording declaration, unlike
// the public preview manifest, is never exposed to the artifact file endpoint.
async function locate(root: string, taskId: string, binding: string) {
  if (!path.isAbsolute(root) || !/^[A-Za-z0-9_-]{1,128}$/.test(taskId) || taskId === "mr") return;
  try {
    const dir = path.join(root, taskId);
    if (!(await lstat(root)).isDirectory() || !(await lstat(dir)).isDirectory()) return;
    const manifest = await privateFile(path.join(dir, "manifest.json"), 256);
    const session = manifest?.toString("utf8").match(/^\{"sessions":\["([0-9a-f]{64})"\]\}$/)?.[1];
    if (!session) return;
    const sessions = path.join(dir, "sessions");
    const target = path.join(sessions, session);
    if (!(await lstat(sessions)).isDirectory() || !(await lstat(target)).isDirectory()) return;
    const expected = await privateFile(path.join(target, "recording.sha256"), 64);
    if (!expected) return;
    return expected.toString("utf8") === binding ? target : "conflict";
  } catch (error) {
    if (!absent(error)) throw error;
  }
}

async function uploaded(videos: string, digest: string): Promise<Outcome | undefined> {
  try {
    if (!(await lstat(videos)).isDirectory()) return "conflict";
  } catch (error) {
    if (absent(error)) return;
    throw error;
  }
  try {
    const saved = await privateFile(path.join(videos, "session.webm"), browserRecordingLimit);
    if (saved && sha256(saved) === digest) return "accepted";
  } catch (error) {
    if (!absent(error)) throw error;
  }
  return "conflict";
}

export async function stageBrowserRecording(root: string, scope: RecordingScope, body: Buffer):
  Promise<Staged | "missing" | "conflict" | "invalid"> {
  if (!validBrowserRecording(body)) return "invalid";
  const digest = sha256(body);
  const binding = recordingBinding(scope, scope.targetSha, { sha256: digest, bytes: body.length });
  const session = await locate(root, scope.taskId, binding);
  if (!session) return "missing";
  if (session === "conflict") return "conflict";
  const videos = path.join(session, "videos");
  const current = await uploaded(videos, digest);
  if (current === "conflict") return current;
  let staging: string | undefined;
  const dispose = async () => {
    if (staging) await rm(staging, { recursive: true, force: true });
    staging = undefined;
  };
  try {
    if (!current) {
      const disk = await statfs(root);
      if (disk.bavail * disk.bsize < 256 * 1024 * 1024 + 4 * browserRecordingLimit) throw new Error("Insufficient browser storage");
      staging = await mkdtemp(path.join(root, ".native-upload-"));
      await writeFile(path.join(staging, "session.webm"), body, { flag: "wx", mode: 0o600 });
    }
    return {
      dispose,
      async commit() {
        if (await locate(root, scope.taskId, binding) !== session) return "missing";
        const saved = await uploaded(videos, digest);
        if (saved) return saved;
        if (!staging) return "missing";
        try {
          // A nonempty directory cannot be overwritten by a racing rename.
          await rename(staging, videos);
          staging = undefined;
          return "accepted";
        } catch (error) {
          const raced = await uploaded(videos, digest);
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
