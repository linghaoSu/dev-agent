import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, stat } from "node:fs/promises";
import path from "node:path";

import type { Task } from "@ci-agent/shared";
import type { AppConfig } from "./config.ts";
import { resolveBrowserTaskArtifactDir } from "./browser-artifacts.ts";
import { browserTaskArtifactDirCandidates } from "./runner-options.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const VIDEO_STABLE_TIMEOUT_MS = 60_000;
const VIDEO_STABLE_POLL_MS = 1_000;

interface BrowserSessionFile {
  sessionName: string;
  seleniumSessionId: string;
  marker: FileIdentity;
  /**
   * Written by docker/ci-agent-selenium.mjs at session creation. Optional
   * because sessions started before this field existed (and older fixtures)
   * must keep today's behaviour: absent means "recording was on".
   *
   * This is read from the session file rather than from
   * `config.browserRecordingEnabled` on purpose. Terminal cleanup runs after the
   * task ends, so current server config can describe a different value than the
   * session actually ran under (config reload, redeploy between start and
   * cleanup). The per-session record is the only accurate source.
   */
  recording?: boolean;
}

interface FileIdentity {
  dev: number;
  ino: number;
}

const cleanupInFlight = new Map<string, Promise<void>>();

type BrowserCleanupConfig = Pick<AppConfig, "browserArtifactRoot" | "seleniumRemoteUrl" | "seleniumVideoDir">;

/**
 * Whether this deployment can release Grid sessions at all.
 *
 * a previous review review round 5 (medium, upgraded): the entry guard used to demand
 * `seleniumVideoDir` as well, i.e. the UNION of every branch's preconditions
 * rather than the precondition of the function's PURPOSE. Releasing the Grid
 * session is the purpose; moving a video is one optional branch. A deployment
 * running with `BROWSER_RECORDING_ENABLED=0` reasonably omits
 * `SELENIUM_VIDEO_DIR`, and the guard then returned BEFORE `session.recording`
 * was ever read — so after a cancelled or crashed task the Grid session was
 * never DELETEd and `session.json` was never cleared. Chrome/Grid resources
 * accumulated until concurrency was exhausted: resource exhaustion, not a
 * missing artifact.
 *
 * A type predicate rather than a bare boolean so `seleniumRemoteUrl` narrows
 * for both callers, and ONE predicate so the wrapper and the once-path can no
 * longer drift apart.
 */
function canReleaseSessions(
  config: BrowserCleanupConfig,
): config is BrowserCleanupConfig & { browserArtifactRoot: string; seleniumRemoteUrl: string } {
  return Boolean(config.browserArtifactRoot) && Boolean(config.seleniumRemoteUrl);
}

export async function cleanupTerminalBrowserResources(
  task: Pick<Task, "id"> & Partial<Pick<Task, "project" | "mergeRequest">>,
  config: BrowserCleanupConfig,
): Promise<void> {
  if (!canReleaseSessions(config)) {
    return;
  }
  const existing = cleanupInFlight.get(task.id);
  if (existing) {
    return existing;
  }
  let cleanup: Promise<void>;
  cleanup = cleanupTerminalBrowserResourcesOnce(task, config).finally(() => {
    if (cleanupInFlight.get(task.id) === cleanup) {
      cleanupInFlight.delete(task.id);
    }
  });
  cleanupInFlight.set(task.id, cleanup);
  return cleanup;
}

async function cleanupTerminalBrowserResourcesOnce(
  task: Pick<Task, "id"> & Partial<Pick<Task, "project" | "mergeRequest">>,
  config: BrowserCleanupConfig,
): Promise<void> {
  if (!canReleaseSessions(config)) {
    return;
  }
  const taskArtifactDir = await resolveBrowserTaskArtifactDir(browserTaskArtifactDirCandidates(task, config));
  if (!taskArtifactDir) {
    return;
  }
  const { seleniumRemoteUrl, seleniumVideoDir } = config;
  const sessionsRoot = path.join(taskArtifactDir, "sessions");
  const realTaskDir = await realpath(taskArtifactDir);
  const realSessionsRoot = await safeChildDirectory(realTaskDir, sessionsRoot);
  if (!realSessionsRoot) {
    return;
  }
  let entries;
  try {
    entries = await readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return;
  }

  const results = await Promise.allSettled(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    if (!safeIdentifier(entry.name)) {
      return;
    }
    const sessionDir = path.join(sessionsRoot, entry.name);
    const realSessionDir = await safeChildDirectory(realSessionsRoot, sessionDir);
    if (!realSessionDir) {
      return;
    }
    const session = await readBrowserSession(sessionDir, realSessionDir, entry.name);
    if (!session) {
      return;
    }
    await deleteGridSession(seleniumRemoteUrl, session.seleniumSessionId);
    if (session.recording === false) {
      // No video was ever recorded for this session, so waiting for one would
      // burn the full 60s stability timeout and then fail the whole cleanup.
      // The Grid session is already gone; retire the marker file and stop.
      await retireBrowserSessionMarker(sessionDir, session.marker);
      return;
    }
    if (!seleniumVideoDir) {
      // Recording was on for this session, but this deployment declares no
      // video directory, so there is nothing to move. Retire the marker and
      // return rather than throwing: `cleanupTerminalBrowserResourcesOnce`
      // aggregates rejections into a thrown error, so throwing here would fail
      // EVERY cleanup on such a deployment and resurrect the leak this fix
      // removes through a different door. A missing video directory is a
      // configuration fact, not a runtime failure to propagate. The Grid
      // session — the exhaustible resource — is already released above.
      await retireBrowserSessionMarker(sessionDir, session.marker);
      return;
    }
    await moveStableVideo(seleniumVideoDir, sessionDir, realSessionDir, session.seleniumSessionId);
    await retireBrowserSessionMarker(sessionDir, session.marker);
  }));
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    throw new Error(`Failed to clean ${failures.length} browser session(s)`);
  }
}

async function readBrowserSession(
  sessionDir: string,
  realSessionDir: string,
  expectedSessionName: string,
): Promise<BrowserSessionFile | undefined> {
  const filePath = path.join(sessionDir, "session.json");
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      return undefined;
    }
    file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const fileInfo = await file.stat();
    const realFilePath = await realpath(filePath);
    const pathInfo = await stat(realFilePath);
    if (
      !fileInfo.isFile() ||
      !isPathWithin(realSessionDir, realFilePath) ||
      fileInfo.dev !== pathInfo.dev ||
      fileInfo.ino !== pathInfo.ino
    ) {
      return undefined;
    }
    const parsed = JSON.parse(await file.readFile("utf8")) as Partial<BrowserSessionFile>;
    if (
      parsed.sessionName === expectedSessionName &&
      safeIdentifier(parsed.sessionName) &&
      typeof parsed.seleniumSessionId === "string" &&
      safeIdentifier(parsed.seleniumSessionId)
    ) {
      return {
        sessionName: parsed.sessionName,
        seleniumSessionId: parsed.seleniumSessionId,
        marker: { dev: fileInfo.dev, ino: fileInfo.ino },
        // Only an explicit boolean counts; anything else falls back to the
        // recording-on default rather than being trusted from disk.
        ...(typeof parsed.recording === "boolean" ? { recording: parsed.recording } : {}),
      };
    }
  } catch {
    return undefined;
  } finally {
    await file?.close().catch(() => undefined);
  }
  return undefined;
}

async function deleteGridSession(remoteUrl: string, sessionId: string): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${remoteUrl.replace(/\/$/, "")}/session/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      signal: controller.signal,
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`DELETE Selenium session ${sessionId} failed: ${response.status}`);
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function moveStableVideo(
  videoDir: string,
  sessionDir: string,
  realSessionDir: string,
  seleniumSessionId: string,
): Promise<void> {
  const videosDir = path.join(sessionDir, "videos");
  const target = path.join(videosDir, "session.mp4");
  let realVideosDir = await safeChildDirectory(realSessionDir, videosDir);
  try {
    if (!realVideosDir) {
      throw missingFileError();
    }
    const targetInfo = await lstat(target);
    if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
      throw new Error(`Unsafe browser video target: ${path.basename(sessionDir)}`);
    }
    const realTarget = await realpath(target);
    if (!isPathWithin(realVideosDir, realTarget)) {
      throw new Error(`Unsafe browser video target: ${path.basename(sessionDir)}`);
    }
    return;
  } catch (error) {
    if (!isMissingFile(error)) {
      throw error;
    }
    // Continue with the temp video move below.
  }
  const source = await waitForStableVideo(videoDir, seleniumSessionId, VIDEO_STABLE_TIMEOUT_MS);
  if (!source) {
    throw new Error(`Selenium video did not stabilize: ${path.join(videoDir, `${seleniumSessionId}*.mp4`)}`);
  }
  await mkdir(videosDir, { recursive: true });
  realVideosDir = await safeChildDirectory(realSessionDir, videosDir);
  if (!realVideosDir) {
    throw new Error(`Unsafe browser video directory: ${path.basename(sessionDir)}`);
  }
  await rename(source, target);
}

async function hasFinalizedMp4(filePath: string, expectedSize: number): Promise<boolean> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== expectedSize) return false;
    const header = Buffer.alloc(16);
    let offset = 0;
    let movie = false;
    let media = false;
    // Selenium's recorder writes a conventional MP4 with a bounded number of
    // top-level boxes. Read their headers and skip the potentially large media.
    for (let boxes = 0; offset < info.size && boxes < 256; boxes++) {
      const { bytesRead } = await file.read(header, 0, header.length, offset);
      if (bytesRead < 8) return false;
      const type = header.toString("ascii", 4, 8);
      const size = header.readUInt32BE(0);
      const headerSize = size === 1 ? 16 : 8;
      if (bytesRead < headerSize || size === 0) return false;
      const length = size === 1 ? Number(header.readBigUInt64BE(8)) : size;
      if (!Number.isSafeInteger(length) || length < headerSize || length > info.size - offset) return false;
      if (length > headerSize) {
        movie ||= type === "moov";
        media ||= type === "mdat";
      }
      offset += length;
    }
    return offset === info.size && movie && media && (await file.stat()).size === info.size;
  } finally {
    await file.close();
  }
}

export async function waitForStableVideo(videoDir: string, seleniumSessionId: string, timeoutMs: number): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  let lastPath: string | undefined;
  let lastSize = -1;
  while (Date.now() < deadline) {
    try {
      const candidates = (await Promise.all((await readdir(videoDir))
        .filter((name) => name.startsWith(seleniumSessionId) && name.endsWith(".mp4"))
        .map(async (name) => {
          const filePath = path.join(videoDir, name);
          const file = await lstat(filePath);
          return !file.isSymbolicLink() && file.isFile() ? { filePath, size: file.size } : undefined;
        })))
        .filter((candidate): candidate is { filePath: string; size: number } => Boolean(candidate))
        .sort((left, right) => right.size - left.size);
      const video = candidates[0];
      if (video && video.size > 0 && video.filePath === lastPath && video.size === lastSize &&
          await hasFinalizedMp4(video.filePath, video.size)) {
        return video.filePath;
      }
      lastPath = video?.filePath;
      lastSize = video?.size ?? -1;
    } catch {
      lastPath = undefined;
      lastSize = -1;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(VIDEO_STABLE_POLL_MS, remainingMs)));
    }
  }
  return undefined;
}

function safeIdentifier(value: string): boolean {
  return value !== "." && value !== ".." && /^[A-Za-z0-9_.-]{1,256}$/.test(value);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function safeChildDirectory(parentRealPath: string, directory: string): Promise<string | undefined> {
  try {
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Unsafe browser artifact directory: ${directory}`);
    }
    const realDirectory = await realpath(directory);
    if (!isPathWithin(parentRealPath, realDirectory)) {
      throw new Error(`Browser artifact directory escapes task root: ${directory}`);
    }
    return realDirectory;
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw error;
  }
}

async function retireBrowserSessionMarker(
  sessionDir: string,
  expectedMarker: FileIdentity,
): Promise<void> {
  const markerPath = path.join(sessionDir, "session.json");
  let marker: Awaited<ReturnType<typeof open>> | undefined;
  try {
    marker = await open(markerPath, constants.O_RDWR | constants.O_NOFOLLOW);
    const openedInfo = await marker.stat();
    if (
      !openedInfo.isFile() ||
      openedInfo.dev !== expectedMarker.dev ||
      openedInfo.ino !== expectedMarker.ino
    ) {
      throw new Error(`Browser session marker changed during cleanup: ${markerPath}`);
    }
    // ponytail: Node has no portable unlinkat; an empty, inode-bound marker is
    // ignored on the next cleanup pass without reopening a path-based race.
    await marker.truncate(0);
  } catch (error) {
    if (!isMissingFile(error)) {
      throw error;
    }
  } finally {
    await marker?.close().catch(() => undefined);
  }
}

function isPathWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function missingFileError(): NodeJS.ErrnoException {
  const error = new Error("Browser video target is missing") as NodeJS.ErrnoException;
  error.code = "ENOENT";
  return error;
}
