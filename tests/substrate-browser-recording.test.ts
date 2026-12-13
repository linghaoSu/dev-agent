import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { browserArtifactsWithUrls, openBrowserArtifactFile, readBrowserArtifacts } from "../apps/server/src/browser-artifacts.ts";
import { browserRecordingLimit, parseBrowserBundle, stageBrowserBundle } from "../apps/server/src/runtime/substrate/browser-artifacts.ts";
import { stageBrowserRecording, validBrowserRecording } from "../apps/server/src/runtime/substrate/browser-recording.ts";

// ffmpeg -f lavfi -i color=c=blue:s=16x16:r=10 -an -t 0.3 -c:v libvpx-vp9 -fflags +bitexact -flags:v +bitexact browser-blue.webm
const movie = readFileSync(new URL("./fixtures/browser-blue.webm", import.meta.url));
const digest = createHash("sha256").update(movie).digest("hex");
const scope = { taskId: "task", runId: "run", actorUid: "actor", targetSha: "a".repeat(40) };
const operation = { action: "open", timestamp: "2026-10-02T00:00:00.000Z", status: "ok" };
let root: string;
let task: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "native-recording-"));
  task = path.join(root, scope.taskId);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function publish(version = 2, recording = { sha256: digest, bytes: movie.length }) {
  const media = version === 2;
  const bundle = parseBrowserBundle({ version, targetSha: scope.targetSha,
    operations: [operation, { ...operation, ...(media && { videoTimeMs: 0 }) }], ...(media && { recording }) })!;
  const staged = await stageBrowserBundle(root, scope, bundle);
  try { expect(await staged.commit()).toBe("accepted"); } finally { await staged.dispose(); }
  return path.join(task, "sessions", (await readBrowserArtifacts(task)).operations[0].sessionId);
}

async function stage() {
  const pending = await stageBrowserRecording(root, scope, movie);
  if (typeof pending === "string") throw new Error(pending);
  return pending;
}

it("rejects unknown sizes, invalid durations, non-VP9, non-video tracks, invalid block data and non-seekable media", () => {
  function replace(before: string, after: string) {
    const value = movie.toString("hex");
    expect(value).toContain(before);
    return Buffer.from(value.replace(before, after), "hex");
  }
  expect(validBrowserRecording(movie)).toBe(true);
  for (const body of [
    Buffer.alloc(0), Buffer.alloc(browserRecordingLimit + 1), movie.subarray(0, -1), movie.subarray(0, 200),
    Buffer.concat([movie, Buffer.from([0])]), replace("1a45dfa39f", "1a45dfa3ff"),
    replace("7765626d", "77617665"), replace("565f565039", "565f565038"),
    replace("838101", "838102"), replace("498342", "000000"),
    replace("4072c00000000000", "7ff8000000000000"), replace("4072c00000000000", "41e0000000000000"),
    replace("1c53bb6b91", "1254c36791"), replace("8100008082", "8100008282"),
    replace("b08110", "b08120"), replace("0f4240", "0f4241"),
  ]) expect(validBrowserRecording(body)).toBe(false);
});

it("publishes only after commit, supporting concurrent identical retries and the existing reader", async () => {
  const session = await publish();
  const preview = async () => browserArtifactsWithUrls(task, await readBrowserArtifacts(task), file => file);
  const pending = await Promise.all([stage(), stage()]);
  try {
    expect((await preview()).operations.some(op => op.videoUrl)).toBe(false);
    expect(await Promise.all(pending.map(item => item.commit()))).toEqual(["accepted", "accepted"]);
  } finally { await Promise.all(pending.map(item => item.dispose())); }
  const saved = path.join(session, "videos/session.webm");
  expect((await lstat(saved)).mode & 0o777).toBe(0o600);
  const ops = (await preview()).operations;
  expect(ops[0].videoUrl).toBeUndefined();
  const file = ops[1].videoUrl!;
  expect(file).toMatch(/videos\/session\.webm$/);
  const opened = await openBrowserArtifactFile(task, file);
  try { expect(await opened!.file.readFile()).toEqual(movie); } finally { await opened!.file.close(); }
  const retry = await stage();
  try { expect(await retry.commit()).toBe("accepted"); } finally { await retry.dispose(); }
  expect(await readdir(root)).toEqual([scope.taskId]);
  await writeFile(saved, "changed");
  expect(await stageBrowserRecording(root, scope, movie)).toBe("conflict");
});

it("requires the same scope, digest and length and never recreates a retired bundle", async () => {
  expect(await stageBrowserRecording(root, scope, movie)).toBe("missing");
  await publish(1);
  expect(await stageBrowserRecording(root, scope, movie)).toBe("missing");
  for (const binding of [{ sha256: digest, bytes: 1 }, { sha256: "0".repeat(64), bytes: movie.length }]) {
    await rm(task, { recursive: true });
    await publish(2, binding);
    expect(await stageBrowserRecording(root, scope, movie)).toBe("conflict");
  }
  await rm(task, { recursive: true });
  const session = await publish();
  for (const key of ["runId", "actorUid", "targetSha"]) {
    expect(await stageBrowserRecording(root, { ...scope, [key]: "other" }, movie)).toBe("conflict");
  }
  const pending = await stage();
  await rm(task, { recursive: true });
  try { expect(await pending.commit()).toBe("missing"); } finally { await pending.dispose(); }
  expect(await readdir(root)).toEqual([]);
  await publish();
  await symlink(root, path.join(session, "videos"));
  expect(await stageBrowserRecording(root, scope, movie)).toBe("conflict");
  expect(await readdir(root)).toEqual([scope.taskId]);
});
