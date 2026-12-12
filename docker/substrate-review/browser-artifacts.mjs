import { lstat } from "node:fs/promises";
import { readSmall, readSmallBytes } from "./actor-io.mjs";

const actions = new Set(["open", "navigate", "click", "fill", "press", "text", "title", "url", "screenshot", "focus"]);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const invalid = () => new Error("Invalid Playwright artifacts");

async function directory(path) {
  if (!(await lstat(path)).isDirectory()) throw invalid();
  return path;
}

// Only the task-owned Playwright container writes this volume. Never follow a
// path supplied in the timeline. Only the explicit shot command can attach PNG.
export async function browserBundle(targetSha, root = "/run/ci-agent-browser-artifacts") {
  await directory(root);
  // The supervisor creates a manifest only on first session use. A ready
  // browser may never be used by this review, including when the model fails.
  let manifest;
  try {
    manifest = await readSmall(root + "/manifest.json", 1024 * 1024);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await directory(root);
    return;
  }
  const { sessions } = JSON.parse(manifest);
  if (!Array.isArray(sessions) || !sessions.length || sessions.length > 20) throw invalid();
  const folder = await directory(root + "/sessions");
  const recent = [];
  let shot;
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
      if (action === "screenshot" && status === "ok") {
        if (typeof row.operationId !== "string" || !uuid.test(row.operationId)
          || row.screenshotPath !== `sessions/${sessionId}/screenshots/${row.operationId}.png`) throw invalid();
        shot = { op, dir, id: row.operationId };
      }
      recent.push(op);
      if (recent.length > 32) recent.shift();
    }
  }
  if (!recent.length) return;
  if (shot) {
    if (!recent.includes(shot.op)) recent.splice(0, 1, shot.op);
    const screenshots = await directory(shot.dir + "/screenshots");
    const png = await readSmallBytes(`${screenshots}/${shot.id}.png`, 1024 * 1024);
    if (png.toString("hex", 0, 8) !== "89504e470d0a1a0a") throw invalid();
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    if (!width || !height || width > 4096 || height > 4096 || width * height > 4_194_304) throw invalid();
    shot.op.pngBase64 = png.toString("base64");
  }
  return { version: 1, targetSha, operations: recent };
}
