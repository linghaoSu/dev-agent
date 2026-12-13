import { lstat, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { applyStoredStateRetention } from "../apps/server/src/retention.ts";
import { parseBrowserBundle, stageBrowserBundle } from "../apps/server/src/runtime/substrate/browser-artifacts.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { readBrowserArtifacts, browserArtifactsWithUrls, openBrowserArtifactFile } from "../apps/server/src/browser-artifacts.ts";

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

const recording = { bytes: 1024, sha256: "a".repeat(64) };
const timed = { ...screenshot, videoTimeMs: 0 };
const v2 = { ...input, version: 2, recording, operations: [operation, timed] };

it("accepts PNGs only for successful V2 capture actions and bounds playback coordinates", () => {
  expect(parseBrowserBundle(v2)).toEqual(v2);
  const operations = ["open", "click", "fill", "screenshot"].map(action => ({ ...timed, action }));
  expect(parseBrowserBundle({ ...v2, operations })).toEqual({ ...v2, operations });
  expect(parseBrowserBundle({ ...input, version: 2, operations: [operation] })).toBeDefined();
  expect(parseBrowserBundle({ ...input, version: 2, operations: [{ ...operation, action: "screenshot" }] })).toBeDefined();
  for (const invalid of [
    { ...input, recording }, { ...v2, version: 1 }, { ...input, operations: [timed] },
    { ...v2, recording: undefined }, { ...v2, operations: [operation] },
    ...[0, -1, 1.5, 8_388_609].map(bytes => ({ ...v2, recording: { ...recording, bytes } })),
    ...[{ sha256: "A".repeat(64) }, { filename: "foo" }].map(value => ({ ...v2, recording: { ...recording, ...value } })),
    ...[{ action: "text" }, { action: "navigate" }, { status: "failed" }, { screenshotPolicy: "preview-masked-v1" },
      { videoTimeMs: 1.5 }, { videoTimeMs: 1_800_001 },
      { videoTimeMs: -1 }, { videoPath: "secret" }, { pngBase64: "not-png" },
    ].map(value => ({ ...v2, operations: [{ ...timed, ...value }] })),
    { ...v2, operations: Array(5).fill(timed) },
  ]) expect(parseBrowserBundle(invalid)).toBeUndefined();
  const large = { ...timed, pngBase64: Buffer.concat([
    signature, chunk("IHDR", Buffer.from("00000200000002000802000000", "hex")),
    chunk("IDAT", deflateSync(Buffer.alloc((512 * 3 + 1) * 512), { level: 0 })), end,
  ]).toString("base64") };
  expect(parseBrowserBundle({ ...v2, operations: [large] })).toBeDefined();
  expect(parseBrowserBundle({ ...v2, operations: [large, large] })).toBeUndefined();
});

it("publishes up to four shots without exposing private recording bindings or an absent video", async () => {
  const value = parseBrowserBundle({ ...v2, operations: [
    operation, { ...screenshot, action: "open" }, { ...screenshot, action: "click" }, { ...timed, action: "fill" }, timed,
  ] })!;
  const dir = path.join(root, scope.taskId);
  for (const candidate of [value, value, bundle]) {
    const staged = await stageBrowserBundle(root, scope, candidate);
    try { expect(await staged.commit()).toBe(candidate === bundle ? "conflict" : "accepted"); }
    finally { await staged.dispose(); }
  }
  const preview = await browserArtifactsWithUrls(dir, await readBrowserArtifacts(dir), file => file);
  expect(preview.operations.filter(op => op.screenshotUrl)).toHaveLength(4);
  expect(preview.operations.every(op => !op.videoUrl)).toBe(true);
  expect(preview.operations.map(op => op.videoTimeMs)).toEqual([undefined, undefined, undefined, 0, 0]);
  const privateName = "sessions/" + preview.operations[0].sessionId + "/recording.sha256";
  expect((await lstat(path.join(dir, privateName))).mode & 0o777).toBe(0o600);
  expect(await openBrowserArtifactFile(dir, privateName)).toBeUndefined();
  expect(JSON.stringify(preview)).not.toContain(recording.sha256);
});

it("keeps only scoped reported test resources even without browser media, through the normal TTL", async () => {
  const createdAt = "2026-12-01T00:00:00.000Z";
  const cleanedAt = "2026-12-01T00:00:10.000Z";
  const resources = [{ name: "预览测试 1", createdAt }, { name: "Temporary item", createdAt, cleanedAt }];
  const inputOnly = { ...input, version: 2, operations: [], resources };
  for (const invalid of [
    { ...inputOnly, version: 1 }, { ...inputOnly, resources: [] },
    { ...inputOnly, resources: undefined },
    ...["../../data", "https://example.test", "s".repeat(65)].map(name => ({ ...inputOnly, resources: [{ name, createdAt }] })),
    { ...inputOnly, resources: [{ ...resources[0], note: "raw data" }] },
    { ...inputOnly, resources: [resources[0], resources[0]] },
    { ...inputOnly, resources: [{ ...resources[0], cleanedAt: "2025-01-01T00:00:00.000Z" }] },
  ]) expect(parseBrowserBundle(invalid)).toBeUndefined();
  const only = parseBrowserBundle(inputOnly)!;
  expect(only).toEqual(inputOnly);
  const staged = await stageBrowserBundle(root, scope, only);
  const dir = path.join(root, scope.taskId);
  try {
    expect((await readBrowserArtifacts(dir)).available).toBe(false);
    expect(await staged.commit()).toBe("accepted");
  } finally { await staged.dispose(); }
  const artifact = await readBrowserArtifacts(dir);
  expect(artifact.available).toBe(true);
  expect(artifact.operations).toEqual([]);
  expect(artifact.resources).toMatchObject([
    { name: "预览测试 1", status: "created", createdAt },
    { name: "Temporary item", status: "cleaned", createdAt, cleanedAt },
  ]);
  expect(await openBrowserArtifactFile(dir, "resources.jsonl", artifact)).toBeUndefined();
  expect(await readBrowserArtifacts(path.join(root, "another-task"))).toMatchObject({ available: false, operations: [] });
  const config = loadConfig({ WORKSPACE_ROOT: path.join(root, "workspaces"), BROWSER_ARTIFACT_ROOT: root });
  await applyStoredStateRetention({ config, store: new InMemoryStore(), now: new Date(Date.now() + 365 * 86_400_000) });
  expect((await readBrowserArtifacts(dir)).available).toBe(false);
});
