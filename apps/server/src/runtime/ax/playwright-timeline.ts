import { mkdir, open, readFile, rm, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";

const safeId = /^[a-zA-Z0-9_-]{1,128}$/;
const screenshot = /^screenshots\/[a-zA-Z0-9_-]{1,128}\.png$/;
const video = "videos/session.webm";
const timeline = "timeline.jsonl";
const maxTimelineBytes = 1024 * 1024;
const maxPlaywrightPngBytes = 16 * 1024 * 1024;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const pngEnd = Buffer.from("0000000049454e44ae426082", "hex");
const webmSignature = Buffer.from("1a45dfa3", "hex");
export const MAX_AX_PLAYWRIGHT_RECEIPT_BYTES = 96 * 1024 * 1024;

async function readExact(file: FileHandle, size: number, offset: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let filled = 0;
  while (filled < size) {
    const next = await file.read(bytes, filled, size - filled, offset + filled);
    if (!next.bytesRead) throw new Error("Incomplete AX Playwright receipt");
    filled += next.bytesRead;
  }
  return bytes;
}

export async function stageAxPlaywrightTimeline(receiptPath: string, stage: string): Promise<boolean> {
  const file = await open(receiptPath, "r");
  const sessions = new Map<string, Set<string>>();
  try {
    const { size } = await file.stat();
    if (size > MAX_AX_PLAYWRIGHT_RECEIPT_BYTES) throw new Error("AX Playwright receipt exceeds its limit");
    let offset = 0;
    let count = 0;
    while (offset < size) {
      const headerSize = (await readExact(file, 4, offset)).readUInt32BE();
      offset += 4;
      if (headerSize < 1 || headerSize > 512 || ++count > 1040) throw new Error("Invalid AX Playwright file header");
      const raw = JSON.parse((await readExact(file, headerSize, offset)).toString("utf8"));
      offset += headerSize;
      const { session, name, size: bytes } = raw ?? {};
      const kind = name === timeline ? "timeline" : name === video ? "video" :
        typeof name === "string" && screenshot.test(name) ? "screenshot" : undefined;
      const max = kind === "timeline" ? maxTimelineBytes : kind === "video" ? 32 * 1024 * 1024 : maxPlaywrightPngBytes;
      if (typeof session !== "string" || !safeId.test(session) || !kind ||
          !Number.isSafeInteger(bytes) || bytes < 1 || bytes > max || offset + bytes > size) {
        throw new Error("Invalid AX Playwright file identity");
      }
      let files = sessions.get(session);
      if (!files) {
        if (kind !== "timeline" || sessions.size >= 20) throw new Error("Invalid AX Playwright session");
        files = new Set<string>();
        sessions.set(session, files);
      }
      if (files.has(name)) throw new Error("Duplicate AX Playwright file");
      const data = await readExact(file, bytes, offset);
      offset += bytes;
      if (kind === "screenshot" && (bytes < 45 || !data.subarray(0, 8).equals(pngSignature) ||
          data.readUInt32BE(8) !== 13 || data.toString("ascii", 12, 16) !== "IHDR" ||
          data.readUInt32BE(16) === 0 || data.readUInt32BE(20) === 0 ||
          data.readUInt32BE(16) * data.readUInt32BE(20) > 16_777_216 || !data.subarray(-12).equals(pngEnd))) {
        throw new Error("Invalid AX Playwright PNG");
      }
      if (kind === "video" && (bytes < 8 || !data.subarray(0, 4).equals(webmSignature))) {
        throw new Error("Invalid AX Playwright WebM");
      }
      const destination = path.join(stage, "sessions", session, name);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, data, { flag: "wx" });
      files.add(name);
    }
  } finally {
    await file.close();
  }
  if (sessions.size === 0) return false;

  for (const [session, files] of sessions) {
    const location = path.join(stage, "sessions", session, timeline);
    const input = await readFile(location, "utf8");
    const seen = new Set<string>();
    const boundScreenshots = new Set<string>();
    const rows: string[] = [];
    for (const line of input.trimEnd().split("\n")) {
      if (!line || Buffer.byteLength(line) > 4096 || rows.length >= 502) throw new Error("Invalid AX Playwright timeline");
      const row = JSON.parse(line);
      const id = row?.operationId;
      if (typeof id !== "string" || !safeId.test(id) || seen.has(id)) throw new Error("Invalid AX Playwright operation");
      seen.add(id);
      const expectedPng = `screenshots/${id}.png`;
      const expectedSession = `sessions/${session}/`;
      const hasScreenshot = row.screenshotPath === expectedSession + expectedPng && files.has(expectedPng);
      if (hasScreenshot) boundScreenshots.add(expectedPng);
      const hasVideo = row.videoPath === expectedSession + video && files.has(video);
      const url = typeof row.url === "string" && row.url.length <= 4096 && URL.canParse(row.url) ? new URL(row.url) : undefined;
      rows.push(JSON.stringify({
        operationId: id,
        ...(typeof row.timestamp === "string" && row.timestamp.length <= 40 ? { timestamp: row.timestamp } : {}),
        ...(Number.isSafeInteger(row.videoTimeMs) && row.videoTimeMs >= 0 ? { videoTimeMs: row.videoTimeMs } : {}),
        ...(typeof row.action === "string" ? { action: row.action.slice(0, 220) } : {}),
        ...(["ok", "failed", "degraded"].includes(row.status) ? { status: row.status } : {}),
        ...(url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
          ? { url: url.origin + url.pathname } : {}),
        ...(hasScreenshot ? { screenshotPath: expectedPng } :
          typeof row.screenshotError === "string" ? { screenshotError: row.screenshotError.slice(0, 300) } : {}),
        ...(hasVideo ? { videoPath: video } : {}),
      }));
    }
    for (const name of files) {
      if (screenshot.test(name) && !boundScreenshots.has(name)) await rm(path.join(path.dirname(location), name));
    }
    await writeFile(location, rows.join("\n") + "\n");
  }
  await writeFile(path.join(stage, "manifest.json"), JSON.stringify({ sessions: [...sessions.keys()] }), { flag: "wx" });
  await rm(receiptPath);
  return true;
}
