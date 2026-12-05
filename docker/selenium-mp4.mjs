import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";

const VIDEO_STABLE_POLL_MS = 1_000;

async function hasFinalizedMp4(filePath, expectedSize) {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== expectedSize) return false;
    const header = Buffer.alloc(16);
    let offset = 0;
    let movie = false;
    let media = false;
    // Selenium's recorder writes a conventional MP4 with a bounded number of
    // top-level boxes. Read their headers and skip the potentially large media.
    for (let boxes = 0; offset < info.size && boxes < 256; boxes++) {
      const { bytesRead } = await file.read(header, 0, header.length, offset);
      if (bytesRead < 8) return false;
      const type = header.toString("ascii", 4, 8);
      const size = header.readUInt32BE(0);
      const headerSize = size === 1 ? 16 : 8;
      if (bytesRead < headerSize || size === 0) return false;
      const length = size === 1 ? Number(header.readBigUInt64BE(8)) : size;
      if (!Number.isSafeInteger(length) || length < headerSize || length > info.size - offset) return false;
      if (length > headerSize) {
        movie ||= type === "moov";
        media ||= type === "mdat";
      }
      offset += length;
    }
    return offset === info.size && movie && media && (await file.stat()).size === info.size;
  } finally {
    await file.close();
  }
}

export async function waitForStableVideo(videoDir, seleniumSessionId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastPath;
  let lastSize = -1;
  while (Date.now() < deadline) {
    try {
      const candidates = (await Promise.all((await readdir(videoDir))
        .filter((name) => name.startsWith(seleniumSessionId) && name.endsWith(".mp4"))
        .map(async (name) => {
          const filePath = path.join(videoDir, name);
          const file = await lstat(filePath);
          return !file.isSymbolicLink() && file.isFile() ? { filePath, size: file.size } : undefined;
        })))
        .filter(Boolean)
        .sort((left, right) => right.size - left.size);
      const video = candidates[0];
      if (video && video.size > 0 && video.filePath === lastPath && video.size === lastSize &&
          await hasFinalizedMp4(video.filePath, video.size)) {
        return video.filePath;
      }
      lastPath = video?.filePath;
      lastSize = video?.size ?? -1;
    } catch {
      lastPath = undefined;
      lastSize = -1;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(VIDEO_STABLE_POLL_MS, remainingMs)));
    }
  }
  return undefined;
}
