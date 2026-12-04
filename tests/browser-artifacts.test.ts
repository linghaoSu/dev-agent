import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { browserArtifactsWithUrls, readBrowserArtifacts, resolveBrowserTaskArtifactDir, type BrowserArtifactsPreview } from "../apps/server/src/browser-artifacts.ts";

describe("browser artifact API URLs", () => {
  it("only exposes screenshot and video URLs for files that exist", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    const videoPath = "sessions/session-a/videos/session.mp4";
    const screenshotPath = "sessions/session-a/screenshots/op-1.png";
    await mkdir(path.dirname(path.join(root, "task-1", videoPath)), { recursive: true });
    await writeFile(path.join(root, "task-1", videoPath), "video", "utf8");
    await mkdir(path.dirname(path.join(root, "task-1", screenshotPath)), { recursive: true });
    await writeFile(path.join(root, "task-1", screenshotPath), "png", "utf8");
    const artifacts: BrowserArtifactsPreview = {
      available: true,
      operations: [
        { operationId: "op-1", sessionId: "session-a", videoPath, screenshotPath },
        // Entries without their own screenshot inherit the conventional
        // default path; the phantom file must not produce a URL.
        { operationId: "op-2", sessionId: "session-a", videoPath, screenshotPath: "sessions/session-a/screenshots/op-2.png" },
        { operationId: "op-3", sessionId: "session-a", videoPath: "sessions/session-a/videos/missing.mp4" },
      ],
    };

    try {
      const withUrls = await browserArtifactsWithUrls(
        path.join(root, "task-1"),
        artifacts,
        (relativePath) => `/file?path=${relativePath}`,
      );

      expect(withUrls.operations).toEqual([
        {
          operationId: "op-1",
          sessionId: "session-a",
          videoPath,
          screenshotPath,
          screenshotUrl: `/file?path=${screenshotPath}`,
          videoUrl: `/file?path=${videoPath}`,
        },
        {
          operationId: "op-2",
          sessionId: "session-a",
          videoPath,
          screenshotPath: "sessions/session-a/screenshots/op-2.png",
          screenshotUrl: undefined,
          videoUrl: `/file?path=${videoPath}`,
        },
        {
          operationId: "op-3",
          sessionId: "session-a",
          videoPath: "sessions/session-a/videos/missing.mp4",
          screenshotUrl: undefined,
          videoUrl: undefined,
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("browser artifact resources", () => {
  it("marks paired create and cleanup events as cleaned", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    try {
      await writeManifest(root, "task-1");
      await writeFile(path.join(root, "task-1", "resources.jsonl"), [
        JSON.stringify({ event: "create", name: "user-a", type: "user", url: "https://example.test/users/a", note: "created", timestamp: "2026-07-09T01:00:00.000Z" }),
        JSON.stringify({ event: "cleanup", name: "user-a", note: "removed", timestamp: "2026-07-09T01:05:00.000Z" }),
      ].join("\n"), "utf8");

      const artifacts = await readBrowserArtifacts(path.join(root, "task-1"));

      expect(artifacts.resources).toEqual([{
        name: "user-a",
        type: "user",
        url: "https://example.test/users/a",
        note: "removed",
        status: "cleaned",
        createdAt: "2026-07-09T01:00:00.000Z",
        cleanedAt: "2026-07-09T01:05:00.000Z",
      }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("marks create-only events as created", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    try {
      await writeManifest(root, "task-1");
      await writeFile(path.join(root, "task-1", "resources.jsonl"), `${JSON.stringify({
        event: "create",
        name: "order-a",
        timestamp: "2026-07-09T01:00:00.000Z",
      })}\n`, "utf8");

      const artifacts = await readBrowserArtifacts(path.join(root, "task-1"));

      expect(artifacts.resources).toEqual([{
        name: "order-a",
        type: undefined,
        url: undefined,
        note: undefined,
        status: "created",
        createdAt: "2026-07-09T01:00:00.000Z",
        cleanedAt: undefined,
      }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exposes resource-only ledgers without a manifest", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    try {
      await mkdir(path.join(root, "task-1"), { recursive: true });
      await writeFile(path.join(root, "task-1", "resources.jsonl"), `${JSON.stringify({
        event: "create",
        name: "order-a",
        timestamp: "2026-07-09T01:00:00.000Z",
      })}\n`, "utf8");

      const artifacts = await readBrowserArtifacts(path.join(root, "task-1"));

      expect(artifacts.available).toBe(true);
      expect(artifacts.operations).toEqual([]);
      expect(artifacts.resources).toHaveLength(1);
      expect(artifacts.resources?.[0]?.status).toBe("created");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips invalid resource JSON lines", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    try {
      await writeManifest(root, "task-1");
      await writeFile(path.join(root, "task-1", "resources.jsonl"), [
        "{not json",
        JSON.stringify({ event: "create", name: "tenant-a", timestamp: "2026-07-09T01:00:00.000Z" }),
      ].join("\n"), "utf8");

      const artifacts = await readBrowserArtifacts(path.join(root, "task-1"));

      expect(artifacts.resources?.map((resource) => resource.name)).toEqual(["tenant-a"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not follow symlinked manifest or resource ledgers", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    try {
      const taskDir = path.join(root, "task-1");
      await mkdir(taskDir);
      const outsideManifest = path.join(root, "outside-manifest.json");
      const outsideResources = path.join(root, "outside-resources.jsonl");
      await writeFile(outsideManifest, JSON.stringify({ sessions: [] }));
      await writeFile(outsideResources, `${JSON.stringify({
        event: "create",
        name: "must-not-leak",
        timestamp: "2026-07-09T01:00:00.000Z",
      })}\n`);
      await symlink(outsideManifest, path.join(taskDir, "manifest.json"));
      await symlink(outsideResources, path.join(taskDir, "resources.jsonl"));

      await expect(readBrowserArtifacts(taskDir)).resolves.toEqual({
        available: false,
        operations: [],
        resources: [],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the legacy candidate only when the preferred directory is absent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    try {
      const preferred = path.join(root, "mr", "7", "11", "task-1");
      const legacy = path.join(root, "task-1");
      await mkdir(legacy, { recursive: true });
      await expect(resolveBrowserTaskArtifactDir([preferred, legacy])).resolves.toBe(legacy);

      await mkdir(preferred, { recursive: true });
      await expect(resolveBrowserTaskArtifactDir([preferred, legacy])).resolves.toBe(preferred);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// a previous review review round 5 (low): `ci-agent-selenium.mjs` writes `screenshotError`
// when an interaction SUCCEEDED but its `--shot` capture failed. The read model
// dropped the field, so the row still rendered as `ok` with no screenshot — the
// exact audit signal !84 added the field for, invisible. `readTimeline`
// substitutes the conventional `screenshots/<operationId>.png` for rows that
// requested no shot, and `browserArtifactsWithUrls` drops the URL for a missing
// file, so "none requested" and "capture failed" were byte-identical downstream.
describe("browser artifact screenshot failures", () => {
  async function writeTimeline(root: string, rows: Record<string, unknown>[]): Promise<void> {
    await mkdir(path.join(root, "task-1", "sessions", "session-a"), { recursive: true });
    await writeFile(path.join(root, "task-1", "manifest.json"), JSON.stringify({ sessions: ["session-a"] }), "utf8");
    await writeFile(
      path.join(root, "task-1", "sessions", "session-a", "timeline.jsonl"),
      rows.map((row) => JSON.stringify(row)).join("\n"),
      "utf8",
    );
  }

  it("carries screenshotError into the preview and marks the operation degraded", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    try {
      await writeTimeline(root, [{ operationId: "op-1", action: "click", screenshotError: "screenshot timed out" }]);

      const artifacts = await readBrowserArtifacts(path.join(root, "task-1"));

      expect(artifacts.operations[0]?.screenshotError).toBe("screenshot timed out");
      expect(artifacts.operations[0]?.status).toBe("degraded");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Over-reporting anchor: an ordinary row must not gain either signal.
  it("leaves an ordinary operation without a screenshotError untouched", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    try {
      await writeTimeline(root, [{ operationId: "op-1", action: "click", status: "ok" }]);

      const artifacts = await readBrowserArtifacts(path.join(root, "task-1"));

      expect(artifacts.operations[0]?.screenshotError).toBeUndefined();
      expect(artifacts.operations[0]?.status).toBe("ok");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // The derivation is a FALLBACK only: a writer that stamps a real status wins,
  // so a genuine `failed` is never understated to `degraded`.
  it("does not override a status the row already states", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    try {
      await writeTimeline(root, [{ operationId: "op-1", status: "failed", screenshotError: "boom" }]);

      const artifacts = await readBrowserArtifacts(path.join(root, "task-1"));

      expect(artifacts.operations[0]?.status).toBe("failed");
      expect(artifacts.operations[0]?.screenshotError).toBe("boom");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // A served screenshot plus a capture error is contradictory: the field exists
  // to explain an ABSENT capture.
  it("suppresses screenshotError when the row states a real screenshot path", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    try {
      await writeTimeline(root, [{
        operationId: "op-1",
        screenshotPath: "screenshots/op-1.png",
        screenshotError: "boom",
      }]);

      const artifacts = await readBrowserArtifacts(path.join(root, "task-1"));

      expect(artifacts.operations[0]?.screenshotError).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Runner-controlled text flowing into an API response; MAX_TIMELINE_BYTES is
  // 1 MiB, so a single row could otherwise carry ~1 MB of error string.
  it("bounds the screenshotError length", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-artifacts-"));
    try {
      await writeTimeline(root, [{ operationId: "op-1", screenshotError: "x".repeat(5000) }]);

      const artifacts = await readBrowserArtifacts(path.join(root, "task-1"));

      expect(artifacts.operations[0]?.screenshotError).toHaveLength(300);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function writeManifest(root: string, taskId: string): Promise<void> {
  await mkdir(path.join(root, taskId), { recursive: true });
  await writeFile(path.join(root, taskId, "manifest.json"), JSON.stringify({ sessions: [] }), "utf8");
}
