import { constants } from "node:fs";
import { open, opendir } from "node:fs/promises";

const maxBytes = 8 * 1024 * 1024;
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

async function firstScreenshot(sessions) {
  for (const session of await names(sessions, /^[a-zA-Z0-9_-]{1,128}$/)) {
    const result = await withDirectory(sessions, session, async (dir) => {
      return withDirectory(dir, "screenshots", async (screenshots) => {
        const [name] = await names(screenshots, /^[a-zA-Z0-9_-]{1,128}\.png$/);
        if (!name) return;
        const inode = await open(`/proc/self/fd/${screenshots.fd}/${name}`, inodeOnly | constants.O_NOFOLLOW);
        try {
          const info = await inode.stat();
          if (!info.isFile() || info.nlink !== 1 || info.size < 33 || info.size > maxBytes) {
            throw new Error("Invalid browser screenshot file");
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
            if (size !== info.size || !bytes.subarray(0, 8).equals(pngSignature) ||
                bytes.toString("ascii", 12, 16) !== "IHDR") throw new Error("Invalid browser screenshot PNG");
            return bytes.subarray(0, size);
          } finally {
            await file.close();
          }
        } finally {
          await inode.close();
        }
      }).catch(missingDirectory);
    });
    if (result) return result;
  }
}

function missingDirectory(error) {
  if (error.code !== "ENOENT") throw error;
}

async function readScreenshot(dir, segments) {
  const [first, ...remaining] = segments;
  return first === undefined ? firstScreenshot(dir) :
    withDirectory(dir, first, (child) => readScreenshot(child, remaining));
}

try {
  const id = process.argv[2];
  if (!/^agent-[a-f0-9]{64}$/.test(id)) throw new Error("Invalid browser screenshot execution");
  const segments = ["workspace", ".ci-agent-runtime", ".ci-agent", "executions", id, "browser-artifacts", "sessions"];
  const bytes = await withDirectory(undefined, "", (root) => readScreenshot(root, segments)).catch(missingDirectory);
  if (bytes) process.stdout.write(bytes);
} catch {
  process.stderr.write("AX browser screenshot unavailable\n");
  process.exitCode = 1;
}
