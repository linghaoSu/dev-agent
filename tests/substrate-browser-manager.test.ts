import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { crc32, deflateSync } from "node:zlib";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error Production Manager module runs as plain ESM.
import { browserBundle, browserRecordingBundle } from "../docker/substrate-review/browser-artifacts.mjs";

describe("task-owned Playwright evidence handoff", () => {
  let root: string;
  const sha = "c".repeat(40);
  const timestamp = "2026-12-12T01:02:03.456Z";
  const ok = { timestamp, status: "ok" };
  const id = randomUUID();
  const session = randomUUID();
  const explicit = { ...ok, action: "shot secret-label", operationId: id, screenshotPath: `sessions/${session}/screenshots/${id}.png` };
  const click = { ...ok, action: "click", url: "https://private.invalid", screenshotPath: "auto.png" };
  const chunk = (name: string, data: Buffer) => {
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(name), data, Buffer.alloc(4)]);
    bytes.writeUInt32BE(data.length);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const pixel = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000001000000010802000000", "hex")),
    chunk("IDAT", deflateSync(Buffer.from([0, 255, 0, 0]))), chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
  async function timeline(rows: object[], uid = session) {
    const dir = join(root, "sessions", uid);
    await mkdir(join(dir, "screenshots"), { recursive: true });
    await writeFile(join(dir, "timeline.jsonl"), rows.map(row => JSON.stringify(row) + "\n").join(""));
  }
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "review-evidence-"));
    await writeFile(join(root, "manifest.json"), JSON.stringify({ sessions: [{ sessionId: session }] }));
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("omits startup and never exports automatic captures or browser text", async () => {
    await timeline([{ ...ok, action: "start" }, { ...ok, action: "end" }]);
    expect(await browserBundle(sha, root)).toBeUndefined();
    await timeline([click, { ...click, action: "fill", text: "secret" }]);
    expect(await browserBundle(sha, root)).toEqual({ version: 1, targetSha: sha, operations: [
      { ...ok, action: "click" }, { ...ok, action: "fill" },
    ] });
  });

  it("retains only the latest explicit successful screenshot across sessions and 31 more recent actions", async () => {
    const later = randomUUID();
    await writeFile(join(root, "manifest.json"), JSON.stringify({ sessions: [{ sessionId: later }, { sessionId: session }] }));
    await timeline([{ ...ok, action: "open" }, explicit]);
    await writeFile(join(root, explicit.screenshotPath), Buffer.from(pixel, "base64"));
    await timeline([...Array(36).fill(click), { ...explicit, status: "failed" }], later);
    const { operations } = await browserBundle(sha, root);
    expect(operations).toEqual([{ ...ok, action: "screenshot", pngBase64: pixel },
      ...Array(30).fill({ ...ok, action: "click" }), { timestamp, action: "screenshot", status: "failed" }]);
  });

  it("refuses inconsistent paths, links and oversized input without silently dropping the attachment", async () => {
    await timeline([{ ...explicit, screenshotPath: "../escape.png" }]);
    await expect(browserBundle(sha, root)).rejects.toThrow("Invalid Playwright");
    await timeline([explicit]);
    const file = join(root, explicit.screenshotPath);
    await symlink(join(root, "manifest.json"), file);
    await expect(browserBundle(sha, root)).rejects.toThrow();
    await rm(file);
    await writeFile(file, Buffer.alloc(1024 * 1024 + 1));
    await expect(browserBundle(sha, root)).rejects.toThrow("Invalid actor handoff file");
  });

  it("adds protected operation photos after explicit shots and never follows unrelated paths", async () => {
    const photo = (action: string, protect = true) => {
      const operationId = randomUUID();
      return { ...ok, action, operationId, screenshotPath: `sessions/${session}/screenshots/${operationId}.png`,
        ...(protect && { screenshotPolicy: "preview-masked-v1" }) };
    };
    const opening = photo("open");
    const laterOpen = photo("open");
    const clickShot = photo("click");
    const fillShot = photo("fill");
    const oldOpen = photo("open", false);
    const unrelated = photo("text");
    const damaged = photo("fill");
    const failed = { ...photo("click"), status: "failed" };
    const outside = { ...photo("open"), screenshotPath: "../outside.png" };
    await timeline([opening, oldOpen, clickShot, fillShot, explicit, unrelated, laterOpen, outside, damaged, failed]);
    await Promise.all([opening, laterOpen, clickShot, fillShot, explicit, oldOpen, unrelated, damaged, failed].map(row =>
      writeFile(join(root, row.screenshotPath), Buffer.from(row === damaged ? pixel.slice(0, -8) : pixel, "base64"))));
    const scoped = await browserRecordingBundle(sha, false, { root, operationScreenshots: true });
    const legacy = await browserRecordingBundle(sha, false, { root });
    const pictures = (operations: { action: string; pngBase64?: string }[]) =>
      operations.map((op, index) => op.pngBase64 && [op.action, index]).filter(Boolean);
    expect(pictures(scoped.payload.operations)).toEqual([["click", 2], ["fill", 3], ["screenshot", 4], ["open", 6]]);
    expect(pictures(legacy.payload.operations)).toEqual([["screenshot", 4]]);
    expect(JSON.stringify(scoped.payload)).not.toMatch(/screenshotPolicy|screenshotPath/);
  });

  it("preserves bounded explicit shots when the optional recording is unavailable", async () => {
    const shots = Array.from({ length: 6 }, () => {
      const operationId = randomUUID();
      return { ...explicit, operationId, screenshotPath: `sessions/${session}/screenshots/${operationId}.png` };
    });
    await timeline([{ ...ok, action: "open", videoTimeMs: 0, videoPath: `sessions/${session}/videos/session.webm` }, ...shots]);
    await Promise.all(shots.map(shot => writeFile(join(root, shot.screenshotPath), Buffer.from(pixel, "base64"))));
    const { payload, video } = await browserRecordingBundle(sha, true, { root });
    expect(video).toBeUndefined();
    expect(payload.version).toBe(2);
    expect(payload.recording).toBeUndefined();
    expect(payload.operations[0]).toEqual({ ...ok, action: "open" });
    expect(payload.operations.slice(1).map((op: { pngBase64?: string }) => op.pngBase64)).toEqual([
      undefined, undefined, pixel, pixel, pixel, pixel,
    ]);
  });
});
