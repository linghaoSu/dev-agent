import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error Production Manager module runs as plain ESM.
import { browserBundle } from "../docker/substrate-review/browser-artifacts.mjs";

describe("task-owned Playwright evidence handoff", () => {
  let root: string;
  const sha = "c".repeat(40);
  const timestamp = "2026-12-12T01:02:03.456Z";
  const ok = { timestamp, status: "ok" };
  const id = randomUUID();
  const session = randomUUID();
  const explicit = { ...ok, action: "shot secret-label", operationId: id, screenshotPath: `sessions/${session}/screenshots/${id}.png` };
  const click = { ...ok, action: "click", url: "https://private.invalid", screenshotPath: "auto.png" };
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvJeQAAAABJRU5ErkJggg==";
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

  it("allows only a missing manifest under an existing trusted directory", async () => {
    const manifest = join(root, "manifest.json");
    await expect(browserBundle(sha, root)).rejects.toThrow(); // referenced session missing
    await writeFile(manifest, "{");
    await expect(browserBundle(sha, root)).rejects.toThrow();
    await rm(manifest);
    expect(await browserBundle(sha, root)).toBeUndefined();
    await symlink("missing", manifest);
    await expect(browserBundle(sha, root)).rejects.toThrow();
    await expect(browserBundle(sha, join(root, "missing"))).rejects.toThrow();
  });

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
});
