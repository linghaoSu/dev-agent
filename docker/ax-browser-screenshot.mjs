import { constants } from "node:fs";
import { open, opendir } from "node:fs/promises";

const maxPngBytes = 8 * 1024 * 1024;
const maxVideoBytes = 32 * 1024 * 1024;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// Linux O_PATH opens an inode for inspection without opening a device or FIFO.
const inodeOnly = 0o10000000;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

async function withDirectory(parent, name, visit) {
  const dir = await open(parent ? `/proc/self/fd/${parent.fd}/${name}` : "/", directoryFlags);
  try {
    return await visit(dir);
  } finally {
    await dir.close();
  }
}

async function names(dir, pattern) {
  const matches = [];
  const children = await opendir(`/proc/self/fd/${dir.fd}`);
  let count = 0;
  for await (const child of children) {
    if (++count > 128) throw new Error("Browser screenshot directory is too large");
    if (pattern.test(child.name)) matches.push(child.name);
  }
  return matches.sort();
}

async function readArtifact(dir, name, minimum, maximum, { omitOversized = false } = {}) {
  const inode = await open(`/proc/self/fd/${dir.fd}/${name}`, inodeOnly | constants.O_NOFOLLOW);
  try {
    const info = await inode.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size < minimum) {
      throw new Error("Invalid browser artifact file");
    }
    if (info.size > maximum) {
      if (omitOversized) return;
      throw new Error("Invalid browser artifact file");
    }
    const file = await open(`/proc/self/fd/${inode.fd}`, constants.O_RDONLY);
    try {
      const bytes = Buffer.alloc(info.size + 1);
      let size = 0;
      while (size < bytes.length) {
        const next = await file.read(bytes, size, bytes.length - size, size);
        if (!next.bytesRead) break;
        size += next.bytesRead;
      }
      const after = await file.stat();
      if (size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
        throw new Error("Browser artifact changed while being read");
      }
      return bytes.subarray(0, size);
    } finally {
      await file.close();
    }
  } finally {
    await inode.close();
  }
}

async function firstCapture(sessions, includeVideo) {
  for (const session of await names(sessions, /^[a-zA-Z0-9_-]{1,128}$/)) {
    const result = await withDirectory(sessions, session, async (dir) => {
      const png = await withDirectory(dir, "screenshots", async (screenshots) => {
        const [name] = await names(screenshots, /^[a-zA-Z0-9_-]{1,128}\.png$/);
        if (!name) return;
        const bytes = await readArtifact(screenshots, name, 33, maxPngBytes);
        if (!bytes.subarray(0, 8).equals(pngSignature) || bytes.toString("ascii", 12, 16) !== "IHDR") {
          throw new Error("Invalid browser screenshot PNG");
        }
        return bytes;
      }).catch(missingDirectory);
      if (!png) return;
      const video = includeVideo ? await withDirectory(dir, "videos", (videos) =>
        readArtifact(videos, "session.webm", 8, maxVideoBytes, { omitOversized: true })).catch(missingDirectory) : undefined;
      return { png, video };
    });
    if (result) return result;
  }
}

function missingDirectory(error) {
  if (error.code !== "ENOENT") throw error;
}

async function readCapture(dir, segments, includeVideo) {
  const [first, ...remaining] = segments;
  return first === undefined ? firstCapture(dir, includeVideo) :
    withDirectory(dir, first, (child) => readCapture(child, remaining, includeVideo));
}

try {
  const [id, format, unexpected] = process.argv.slice(2);
  if (!/^agent-[a-f0-9]{64}$/.test(id) || (format !== undefined && format !== "playwright") || unexpected !== undefined) {
    throw new Error("Invalid browser artifact request");
  }
  const includeVideo = format === "playwright";
  const segments = ["workspace", ".ci-agent-runtime", ".ci-agent", "executions", id, "browser-artifacts", "sessions"];
  const result = await withDirectory(undefined, "", (root) => readCapture(root, segments, includeVideo)).catch(missingDirectory);
  if (result) {
    if (includeVideo) {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(result.png.length);
      header.writeUInt32BE(result.video?.length ?? 0, 4);
      process.stdout.write(header);
    }
    process.stdout.write(result.png);
    if (result.video) process.stdout.write(result.video);
  }
} catch {
  process.stderr.write("AX browser screenshot unavailable\n");
  process.exitCode = 1;
}
