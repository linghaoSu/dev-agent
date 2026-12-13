import { createHash } from "node:crypto";
import { lstat, writeFile } from "node:fs/promises";
import { poll, readSmall, readSmallBytes } from "./actor-io.mjs";
import { browserPngLimit, validBrowserScreenshot } from "./browser-screenshot.mjs";
import { browserResourceBytes, browserResourceFile, parseBrowserResources } from "./browser-resources.mjs";

const actions = new Set(["open", "navigate", "click", "fill", "press", "text", "title", "url", "screenshot", "focus"]);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const invalid = () => new Error("Invalid Playwright artifacts");
const artifactRoot = "/run/ci-agent-browser-artifacts";
const finalizeRoot = "/run/ci-agent-browser-finalize";
const operationPhotoActions = new Set(["open", "click", "fill"]);
const maxVideoBytes = 8 * 1024 * 1024;
const maxVideoTimeMs = 30 * 60_000;

async function directory(path) {
  if (!(await lstat(path)).isDirectory()) throw invalid();
  return path;
}

async function browserOperations(root, version, { operationScreenshots = false, hasResources = false } = {}) {
  const shotsToKeep = version === 1 ? 1 : 4;
  await directory(root);
  const content = await readSmall(root + "/manifest.json", 1024 * 1024).catch(error => {
    if (error.code !== "ENOENT" || !hasResources) throw error;
  });
  if (content === undefined) return { recent: [], shots: [], opens: [] };
  const { sessions } = JSON.parse(content);
  if (!Array.isArray(sessions) || !sessions.length || sessions.length > 20) throw invalid();
  const folder = await directory(root + "/sessions");
  const recent = [];
  const shots = [];
  const opens = [];
  let sequence = 0;
  for (const { sessionId } of sessions.reverse()) {
    if (typeof sessionId !== "string" || !uuid.test(sessionId)) throw invalid();
    const dir = await directory(folder + "/" + sessionId);
    const rows = await readSmall(dir + "/timeline.jsonl", 1024 * 1024);
    for (const line of rows.trimEnd().split("\n")) {
      const row = JSON.parse(line);
      if (row.action === "start" || row.action === "end") continue;
      const action = row.action.startsWith("shot ") ? "screenshot" : row.action;
      const { timestamp, status } = row;
      if (!actions.has(action) || !["ok", "failed"].includes(status)
        || typeof timestamp !== "string" || new Date(timestamp).toISOString() !== timestamp) throw invalid();
      const op = { action, timestamp, status };
      const entry = { op, dir, sequence: sequence++ };
      if (row.videoPath === `sessions/${sessionId}/videos/session.webm`
        && Number.isSafeInteger(row.videoTimeMs) && row.videoTimeMs >= 0 && row.videoTimeMs <= maxVideoTimeMs) {
        entry.videoTimeMs = row.videoTimeMs;
      }
      const explicit = action === "screenshot";
      const protectedOperation = operationScreenshots && row.screenshotPolicy === "preview-masked-v1"
        && operationPhotoActions.has(action) && row.screenshotPath !== undefined;
      if (status === "ok" && (explicit || protectedOperation)) {
        const matched = typeof row.operationId === "string" && uuid.test(row.operationId)
          && row.screenshotPath === `sessions/${sessionId}/screenshots/${row.operationId}.png`;
        if (matched) {
          entry.shot = row.operationId;
          const candidates = action === "open" ? opens : shots;
          candidates.push(entry);
          if (candidates.length > shotsToKeep) candidates.shift();
        } else if (version === 1) throw invalid();
      }
      recent.push(entry);
      if (recent.length > 32) recent.shift();
    }
  }
  return { recent, shots, opens };
}

async function readScreenshot({ dir, shot }) {
  const screenshots = await directory(dir + "/screenshots");
  const file = `${screenshots}/${shot}.png`;
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1) throw invalid();
  const png = await readSmallBytes(file, browserPngLimit);
  if (png.toString("hex", 0, 8) !== "89504e470d0a1a0a") throw invalid();
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (!width || !height || width > 4096 || height > 4096 || width * height > 4_194_304) throw invalid();
  return png;
}

// Only the task-owned Playwright container writes this volume. Never follow a
// path supplied in the timeline. Only the explicit shot command can attach PNG.
export async function browserBundle(targetSha, root = artifactRoot) {
  const { recent, shots: [shot] } = await browserOperations(root, 1);
  if (!recent.length) return;
  if (shot) {
    if (!recent.includes(shot)) recent.splice(0, 1, shot);
    const png = await readScreenshot(shot);
    shot.op.pngBase64 = png.toString("base64");
  }
  return { version: 1, targetSha, operations: recent.map(entry => entry.op) };
}

async function flag(file) {
  try {
    const info = await lstat(file);
    return info.isFile() && info.uid === 1000 && info.nlink === 1 && info.size === 0;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

export async function browserRecordingStarted() {
  const scope = await lstat(artifactRoot);
  return scope.isDirectory() && scope.uid === 1000 && (scope.mode & 0o777) === 0o750
    && await flag(artifactRoot + "/.recording-started");
}

export async function finalizeBrowserRecording(cancellation, interrupt) {
  if (!await flag(artifactRoot + "/.recording-ready")) return;
  const scope = await lstat(finalizeRoot);
  if (!scope.isDirectory() || scope.uid !== 0 || scope.gid !== 1000 || (scope.mode & 0o777) !== 0o750) throw invalid();
  for (const name of interrupt ? ["interrupt", "request"] : ["request"]) {
    try {
      await writeFile(finalizeRoot + "/" + name, "", { flag: "wx", mode: 0o640 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(45_000)]);
  return poll(async () => {
    if (await flag(artifactRoot + "/.recording-finalized")) return true;
    if (await flag(artifactRoot + "/.recording-finalization-failed")) return false;
  }, signal);
}

async function readRecording(dir) {
  const videos = await directory(dir + "/videos");
  const file = videos + "/session.webm";
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1) throw invalid();
  return readSmallBytes(file, maxVideoBytes);
}

async function readTestResources(root) {
  try {
    const file = `${root}/${browserResourceFile}`;
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1) throw invalid();
    const resources = parseBrowserResources(JSON.parse(await readSmall(file, browserResourceBytes)));
    if (!resources) throw invalid();
    return resources;
  } catch (error) {
    if (error.code !== "ENOENT") console.error("Native browser test resource ledger could not be saved");
  }
}

export async function browserRecordingBundle(targetSha, finalized, {
  root = artifactRoot, operationScreenshots = false, testResources = false,
} = {}) {
  const resources = testResources ? await readTestResources(root) : undefined;
  const { recent, shots, opens } = await browserOperations(root, 2, { operationScreenshots, hasResources: Boolean(resources) });
  if (!recent.length && !resources) return;
  let available = browserPngLimit;
  const attached = new Set();
  // Explicit shot and interactions with --shot take priority over automatic opening captures.
  for (const shot of [...shots.toReversed(), ...opens.toReversed()]) {
    if (attached.size === 4) break;
    const key = `${shot.dir}/${shot.shot}`;
    if (attached.has(key)) continue;
    const png = await readScreenshot(shot).catch(() => undefined);
    if (!png || png.length > available || !validBrowserScreenshot(png)) continue;
    shot.op.pngBase64 = png.toString("base64");
    attached.add(key);
    available -= png.length;
    if (!recent.includes(shot)) recent.splice(recent.findIndex(entry => !entry.op.pngBase64), 1, shot);
  }
  recent.sort((a, b) => a.sequence - b.sequence);

  let video;
  if (finalized) {
    const checked = new Set();
    for (const entry of recent.toReversed()) {
      if (entry.videoTimeMs === undefined || checked.has(entry.dir)) continue;
      checked.add(entry.dir);
      const bytes = await readRecording(entry.dir).catch(() => undefined);
      if (bytes?.toString("hex", 0, 4) !== "1a45dfa3") continue;
      video = bytes;
      for (const item of recent) {
        if (item.dir === entry.dir && item.videoTimeMs !== undefined) item.op.videoTimeMs = item.videoTimeMs;
      }
      break;
    }
  }
  return {
    payload: {
      version: 2, targetSha, operations: recent.map(entry => entry.op),
      ...(resources && { resources }),
      ...(video ? { recording: { bytes: video.length, sha256: createHash("sha256").update(video).digest("hex") } } : {}),
    },
    video,
  };
}
