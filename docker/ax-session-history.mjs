import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";

// A private transport artifact, never terminal output. Export only rollouts
// produced in this execution's HOME, not auth/config or a shared credential home.
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 64;
const MAX_ENTRIES = 4096;
const MAX_DEPTH = 8;

async function plainDirectory(filename) {
  const info = await lstat(filename);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(filename) !== filename) {
    throw new Error("unsafe history directory");
  }
}

async function boundedFile(filename) {
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_FILE_BYTES) throw new Error("unsafe history file");
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const after = await handle.stat();
    const current = await lstat(filename);
    if (size !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs || current.ino !== before.ino || current.dev !== before.dev ||
        current.isSymbolicLink() || await realpath(filename) !== filename) throw new Error("history changed during snapshot");
    return buffer.subarray(0, size);
  } finally {
    await handle.close();
  }
}

async function collect(directory, request) {
  const requestedHome = path.join(directory, "private");
  if (request.env?.HOME !== requestedHome || (request.env.CODEX_HOME !== undefined && request.env.CODEX_HOME !== path.join(requestedHome, ".codex"))) {
    throw new Error("foreign history home");
  }
  // The workspace's ancestors may legitimately be aliases (e.g. macOS /var).
  // Reject links inside the execution HOME using its canonical workspace root.
  const home = path.join(await realpath(directory), "private");
  await plainDirectory(home);
  const root = path.join(home, ".codex", "sessions");
  try {
    await plainDirectory(path.join(home, ".codex"));
    await plainDirectory(root);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  let entries = 0;
  let total = 0;
  let candidates = 0;
  let scanned = 0;
  async function walk(current, depth) {
    if (depth > MAX_DEPTH) throw new Error("history nesting limit");
    await plainDirectory(current);
    const listing = await opendir(current);
    for await (const entry of listing) {
      if (++entries > MAX_ENTRIES) throw new Error("history entry limit");
      if (entry.name.includes("\\")) throw new Error("nonportable history path");
      const filename = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error("history symlink");
      if (entry.isDirectory()) {
        await walk(filename, depth + 1);
      } else if (entry.name.endsWith(".jsonl")) {
        if (++candidates > MAX_FILES) throw new Error("history file limit");
        const content = await boundedFile(filename);
        scanned += content.length;
        if (scanned > MAX_TOTAL_BYTES) throw new Error("history read limit");
        const newline = content.indexOf(10);
        const first = content.subarray(0, newline < 0 ? content.length : newline);
        // Malformed rollouts cannot silently select a different conversation.
        const meta = JSON.parse(first.toString("utf8"));
        if (meta.type !== "session_meta" || typeof meta.payload?.id !== "string" || !meta.payload.id ||
            typeof meta.payload?.cwd !== "string") throw new Error("invalid history metadata");
        if (meta.payload.cwd !== request.cwd) continue;
        total += content.length;
        if (files.length >= MAX_FILES || total > MAX_TOTAL_BYTES) throw new Error("history size limit");
        files.push({ path: path.relative(home, filename).split(path.sep).join("/"),
          sessionId: meta.payload.id, sha256: createHash("sha256").update(content).digest("hex"), content: content.toString("base64") });
      }
    }
    await plainDirectory(current);
  }
  await walk(root, 0);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

export async function snapshotAxSessionHistory(directory, request, identity) {
  if (request.env?.CI_AGENT_RUNNER_AGENT !== "codex") return;
  let snapshot;
  try {
    const files = await collect(directory, request);
    snapshot = { ...identity, agent: "codex", cwd: request.cwd, status: files.length ? "available" : "empty", files };
  } catch {
    // No source paths, file excerpts or errors may leak to Guest streams. The
    // consumer gets an explicit failure rather than truncated history.
    snapshot = { ...identity, agent: "codex", cwd: request.cwd, status: "unavailable", files: [] };
  }
  const destination = path.join(directory, "session-history.json");
  const temporary = `${destination}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(snapshot), { flag: "wx", mode: 0o600 });
    await rename(temporary, destination);
  } catch {
    throw new Error("AX session history persistence is unconfirmed");
  }
}
