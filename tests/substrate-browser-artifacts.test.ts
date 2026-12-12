import { lstat, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { applyStoredStateRetention } from "../apps/server/src/retention.ts";
import { parseBrowserBundle, stageBrowserBundle } from "../apps/server/src/runtime/substrate/browser-artifacts.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { readBrowserArtifacts, browserArtifactsWithUrls } from "../apps/server/src/browser-artifacts.ts";

function chunk(name: string, data: Buffer) {
  const value = Buffer.concat([Buffer.alloc(4), Buffer.from(name), data, Buffer.alloc(4)]);
  value.writeUInt32BE(data.length);
  value.writeUInt32BE(crc32(value.subarray(4, -4)), value.length - 4);
  return value;
}
const signature = Buffer.from("89504e470d0a1a0a", "hex");
const header = chunk("IHDR", Buffer.from("00000001000000010802000000", "hex"));
const compressed = deflateSync(Buffer.from([0, 255, 0, 0]));
const image = chunk("IDAT", compressed);
const end = chunk("IEND", Buffer.alloc(0));
const png = Buffer.concat([signature, header, image, end]);
const scope = { taskId: "task-1", runId: "run-1", actorUid: "actor-1" };
const operation = { action: "text", status: "ok", timestamp: "2026-12-01T00:00:00.000Z" };
const screenshot = { ...operation, action: "screenshot", pngBase64: png.toString("base64") };
const input = { version: 1, targetSha: "a".repeat(40), operations: [operation, screenshot] };
const bundle = parseBrowserBundle(input)!;
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "native-browser-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("only accepts the last requested screenshot and typed timeline entries", () => {
  expect(bundle).toEqual(input);
  const earlier = { ...operation, action: "screenshot" };
  expect(parseBrowserBundle({ ...input, operations: [earlier, screenshot, { ...earlier, status: "failed" }] })).toBeDefined();
  for (const operations of [
    [], Array(33).fill(operation), [earlier], [screenshot, screenshot], [screenshot, earlier],
    [{ ...screenshot, status: "failed" }], [{ ...screenshot, action: "open" }], [{ ...operation, action: "shot token" }],
    [{ ...operation, url: "https://example.org" }], [{ ...operation, text: "secret" }], [{ ...operation, status: "pending" }],
    [{ ...operation, timestamp: "n/a" }], [{ ...operation, screenshotPath: "../leak.png" }],
    [{ ...screenshot, pngBase64: screenshot.pngBase64 + "\n" }],
  ]) expect(parseBrowserBundle({ ...input, operations })).toBeUndefined();
  expect(parseBrowserBundle({ ...input, taskId: "other" })).toBeUndefined();
});

it("requires complete, bounded PNG chunks and zlib scanlines, not just magic bytes", () => {
  const badCrc = Buffer.from(image);
  badCrc[10] ^= 1;
  for (const invalid of [
    [signature], [png, end], [signature, header, image], [signature, header, badCrc, end],
    [signature, header, chunk("tEXt", Buffer.from("hidden")), image, end],
    [signature, header, chunk("IDAT", Buffer.concat([compressed, compressed])), end],
    [signature, header, chunk("IDAT", deflateSync(Buffer.alloc(10000))), end],
    [signature, header, chunk("IDAT", deflateSync(Buffer.from([5, 0, 0, 0]))), end],
    [signature, chunk("IHDR", Buffer.from("00004000000000010802000000", "hex")), image, end],
    [png, Buffer.alloc(1024 * 1024)],
  ]) {
    expect(parseBrowserBundle({ ...input, operations: [{ ...screenshot, pngBase64: Buffer.concat(invalid).toString("base64") }] })).toBeUndefined();
  }
});

it("publishes only on commit, deduplicates simultaneous retries and never replaces another run", async () => {
  const taskDir = path.join(root, scope.taskId);
  const pending = await Promise.all([1, 2].map(() => stageBrowserBundle(root, scope, bundle)));
  expect((await readBrowserArtifacts(taskDir)).available).toBe(false);
  try {
    expect(await Promise.all(pending.map(item => item.commit()))).toEqual(["accepted", "accepted"]);
  } finally { await Promise.all(pending.map(item => item.dispose())); }
  expect(await readdir(root)).toEqual([scope.taskId]);
  expect((await lstat(taskDir)).mode & 0o777).toBe(0o700);
  const preview = await readBrowserArtifacts(taskDir);
  expect(preview.operations.map(op => op.action)).toEqual(["text", "screenshot"]);
  expect((await lstat(path.join(taskDir, preview.operations[1].screenshotPath!))).mode & 0o777).toBe(0o600);
  for (const changed of [{ ...scope, runId: "other" }, { ...scope, actorUid: "other" }]) {
    const staged = await stageBrowserBundle(root, changed, bundle);
    try { expect(await staged.commit()).toBe("conflict"); } finally { await staged.dispose(); }
  }
  const replay = await stageBrowserBundle(root, scope, bundle);
  try { expect(await replay.commit()).toBe("accepted"); } finally { await replay.dispose(); }
  const changed = await stageBrowserBundle(root, scope, { ...bundle, targetSha: "b".repeat(40) });
  try { expect(await changed.commit()).toBe("conflict"); } finally { await changed.dispose(); }
});

it("rejects links and limits staging; losing a claim publishes nothing", async () => {
  const pending = [];
  try {
    for (let i = 0; i < 4; i++) pending.push(await stageBrowserBundle(root, scope, bundle));
    await expect(stageBrowserBundle(root, scope, bundle)).rejects.toThrow("Too many");
  } finally { await Promise.all(pending.map(item => item.dispose())); }
  expect(await readdir(root)).toEqual([]);
  await symlink(root, path.join(root, scope.taskId));
  const staged = await stageBrowserBundle(root, scope, bundle);
  try { expect(await staged.commit()).toBe("conflict"); } finally { await staged.dispose(); }
  expect(await readdir(root)).toEqual([scope.taskId]);
});

it("shows no fabricated screenshot and honors the existing browser artifact TTL", async () => {
  const config = loadConfig({ WORKSPACE_ROOT: path.join(root, "workspaces"), BROWSER_ARTIFACT_ROOT: root });
  const staged = await stageBrowserBundle(root, scope, parseBrowserBundle({ ...input, operations: [operation] })!);
  try { expect(await staged.commit()).toBe("accepted"); } finally { await staged.dispose(); }
  const dir = path.join(root, scope.taskId);
  const preview = await browserArtifactsWithUrls(dir, await readBrowserArtifacts(dir), file => file);
  expect(preview.operations).toHaveLength(1);
  expect(preview.operations[0].screenshotUrl).toBeUndefined();
  const store = new InMemoryStore();
  await applyStoredStateRetention({ config, store });
  expect(await readdir(root)).toContain(scope.taskId);
  await applyStoredStateRetention({ config, store, now: new Date(Date.now() + 365 * 86_400_000) });
  expect(await readdir(root)).not.toContain(scope.taskId);
});
