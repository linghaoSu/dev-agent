import type { AppConfig } from "./config.ts";
import path from "node:path";
import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";

const MAX_SESSIONS = 20;
const MAX_TIMELINE_BYTES = 1024 * 1024;
const MAX_OPERATIONS = 1000;
const MAX_SCREENSHOT_ERROR_CHARS = 300;

export interface BrowserArtifactOperation {
  operationId: string;
  timestamp?: string;
  videoTimeMs?: number;
  action?: string;
  url?: string;
  status?: string;
  /**
   * Why this operation's `--shot` screenshot could not be captured, when the
   * interaction itself succeeded (a previous review review round 5).
   *
   * Without it the read model could not distinguish "no screenshot was
   * requested" from "the screenshot failed": `readTimeline` substitutes the
   * conventional `screenshots/<operationId>.png` for rows that never asked for
   * one, and `browserArtifactsWithUrls` then drops the URL for any file that
   * does not exist — byte-identical downstream. Truncated, because a timeline
   * row is runner-controlled text flowing into an API response and
   * `MAX_TIMELINE_BYTES` is 1 MiB.
   */
  screenshotError?: string;
  sessionId: string;
  screenshotPath?: string;
  screenshotUrl?: string;
  videoPath?: string;
  videoUrl?: string;
}

export interface BrowserArtifactsPreview {
  available: boolean;
  manifest?: unknown;
  operations: BrowserArtifactOperation[];
  resources?: BrowserArtifactResource[];
}

export interface BrowserArtifactResource {
  name: string;
  type?: string;
  url?: string;
  note?: string;
  status: "created" | "cleaned";
  createdAt?: string;
  cleanedAt?: string;
}

export interface OpenBrowserArtifactFile {
  file: FileHandle;
  filePath: string;
  stat: Stats;
}

/**
 * Pick the first existing directory without ever mixing new and legacy trees.
 * A present-but-invalid preferred directory is rejected rather than falling
 * back, so an attacker cannot shadow it with a symlink and redirect reads.
 */
export async function resolveBrowserTaskArtifactDir(
  candidates: readonly string[],
): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      const info = await lstat(candidate);
      return !info.isSymbolicLink() && info.isDirectory() ? candidate : undefined;
    } catch (error) {
      if (isMissingFile(error)) {
        continue;
      }
      throw error;
    }
  }
  return undefined;
}

export async function browserArtifactsWithUrls(
  taskDir: string | undefined,
  artifacts: BrowserArtifactsPreview,
  urlForPath: (relativePath: string) => string,
): Promise<BrowserArtifactsPreview> {
  if (!artifacts.available) {
    return artifacts;
  }
  const fileExists = new Map<string, boolean>();
  const operations = await Promise.all(artifacts.operations.map(async (operation) => ({
    ...operation,
    // Timeline entries without their own screenshot (start/end/resource ops)
    // inherit the conventional default path, so both URLs must be gated on
    // the file actually existing.
    screenshotUrl: operation.screenshotPath && await artifactFileExists(taskDir, operation.screenshotPath, fileExists)
      ? urlForPath(operation.screenshotPath)
      : undefined,
    videoUrl: operation.videoPath && await artifactFileExists(taskDir, operation.videoPath, fileExists)
      ? urlForPath(operation.videoPath)
      : undefined,
  })));
  return { ...artifacts, operations };
}

export async function readBrowserArtifacts(
  taskDir: string | undefined,
): Promise<BrowserArtifactsPreview> {
  if (!taskDir) {
    return { available: false, operations: [] };
  }
  const resolvedTaskDir = path.resolve(taskDir);
  let manifest: unknown;
  try {
    const manifestText = await readUtf8Prefix(resolvedTaskDir, "manifest.json", MAX_TIMELINE_BYTES);
    if (manifestText === undefined) {
      const resources = await readResources(resolvedTaskDir);
      return { available: resources.length > 0, operations: [], resources };
    }
    manifest = JSON.parse(manifestText) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      // The resource ledger is task-level and can exist before (or without)
      // any browser session writing a manifest.
      const resources = await readResources(resolvedTaskDir);
      return { available: resources.length > 0, operations: [], resources };
    }
    throw error;
  }

  const operations: BrowserArtifactOperation[] = [];
  for (const sessionId of browserArtifactSessionIds(manifest)) {
    operations.push(...await readTimeline(resolvedTaskDir, sessionId, MAX_OPERATIONS - operations.length));
    if (operations.length >= MAX_OPERATIONS) {
      break;
    }
  }
  operations.sort((left, right) => (left.timestamp ?? "9999").localeCompare(right.timestamp ?? "9999"));
  const seen = new Set<string>();
  const resources = await readResources(resolvedTaskDir);
  return {
    available: true,
    manifest,
    operations: operations.filter((operation) => {
      const key = `${operation.sessionId}:${operation.operationId}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    }),
    resources,
  };
}

export async function openBrowserArtifactFile(
  taskDir: string | undefined,
  relativePath: string,
  artifacts: BrowserArtifactsPreview | undefined = undefined,
): Promise<OpenBrowserArtifactFile | undefined> {
  if (!taskDir) {
    return undefined;
  }
  const preview = artifacts ?? await readBrowserArtifacts(taskDir);
  if (!allowedArtifactPaths(preview).has(relativePath)) {
    return undefined;
  }
  return openSafeTaskFile(taskDir, relativePath);
}

function allowedArtifactPaths(artifacts: BrowserArtifactsPreview): Set<string> {
  return new Set(artifacts.operations.flatMap((operation) => [
    operation.screenshotPath,
    operation.videoPath,
  ].filter((value): value is string => Boolean(value))));
}

export function browserArtifactSessionIds(manifest: unknown): string[] {
  if (!isRecord(manifest)) {
    return [];
  }
  const sessions = manifest.sessions;
  if (!Array.isArray(sessions)) {
    return [];
  }
  return sessions.flatMap((session) => {
    if (typeof session === "string") {
      return safeName(session) ? [session] : [];
    }
    if (!isRecord(session)) {
      return [];
    }
    const id = stringValue(session.id) ?? stringValue(session.sessionId) ?? stringValue(session.browserSessionId);
    return id && safeName(id) ? [id] : [];
  }).slice(0, MAX_SESSIONS);
}

// Queue polling uses a bounded hint. A long or malformed manifest or a missing
// file is inconclusive. The detail endpoint still authorizes each media read.
export async function hasBrowserVideo(taskDir: string, preview?: BrowserArtifactsPreview): Promise<boolean> {
  const paths = new Set<string>();
  async function check(operations: BrowserArtifactOperation[]) {
    for (const { videoPath } of operations) {
      if (!videoPath || !/\.(webm|mp4)$/i.test(videoPath) || paths.has(videoPath)) continue;
      if (paths.size >= 8) break;
      paths.add(videoPath);
      const opened = await openSafeTaskFile(taskDir, videoPath);
      if (!opened) continue;
      try {
        // Native WebM is validated before atomic publication. Docker may leave
        // an empty or incomplete video behind. Never load a whole media file.
        if (opened.stat.size < 32) continue;
        const header = Buffer.alloc(12);
        const { bytesRead } = await opened.file.read(header, 0, header.length, 0);
        if (bytesRead === header.length && (/\.webm$/i.test(videoPath)
          ? header.readUInt32BE() === 0x1a45dfa3 : header.toString("ascii", 4, 8) === "ftyp")) return true;
      } finally {
        await opened.file.close();
      }
    }
    return false;
  }
  if (preview) return check(preview.operations);
  const manifest = await readUtf8Prefix(taskDir, "manifest.json", 16 * 1024);
  if (!manifest) return false;
  let remaining = MAX_OPERATIONS;
  for (const session of browserArtifactSessionIds(JSON.parse(manifest)).slice(0, 4)) {
    const rows = await readTimeline(taskDir, session, remaining, 32 * 1024);
    if (await check(rows)) return true;
    remaining -= rows.length;
    if (!remaining) break;
  }
  return false;
}

async function readTimeline(taskDir: string, sessionId: string, remaining: number, maxBytes = MAX_TIMELINE_BYTES): Promise<BrowserArtifactOperation[]> {
  if (remaining <= 0) {
    return [];
  }
  const sessionDir = safeJoin(taskDir, `sessions/${sessionId}`);
  const content = await readUtf8Prefix(
    taskDir,
    path.relative(taskDir, path.join(sessionDir, "timeline.jsonl")),
    maxBytes,
  );
  if (content === undefined) {
    return [];
  }

  return content.split(/\r?\n/).flatMap((line) => {
    if (!line.trim()) {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return [];
    }
    if (!isRecord(parsed)) {
      return [];
    }
    const operationId = stringValue(parsed.operationId);
    if (!operationId || !safeName(operationId)) {
      return [];
    }
    const screenshotPath = safeRelativePath(
      taskDir,
      sessionDir,
      stringValue(parsed.screenshotPath) ?? `screenshots/${operationId}.png`,
    );
    const videoPath = safeRelativePath(
      taskDir,
      sessionDir,
      stringValue(parsed.videoPath) ?? "videos/session.mp4",
    );
    // Only meaningful when the row states no screenshot of its own: a served
    // screenshot plus a capture error is contradictory, and the field exists to
    // explain an ABSENT capture.
    const screenshotError = stringValue(parsed.screenshotPath)
      ? undefined
      : stringValue(parsed.screenshotError)?.slice(0, MAX_SCREENSHOT_ERROR_CHARS);
    return [{
      operationId,
      sessionId,
      timestamp: stringValue(parsed.timestamp),
      videoTimeMs: numberValue(parsed.videoTimeMs),
      action: stringValue(parsed.action),
      url: stringValue(parsed.url),
      // A failed capture makes the operation `degraded`, not `failed`: the
      // click or fill did happen. Derived only as a FALLBACK, so a writer that
      // later stamps a real status still wins and a genuine `failed` is never
      // understated to `degraded`.
      status: stringValue(parsed.status) ?? (screenshotError ? "degraded" : undefined),
      ...(screenshotPath ? { screenshotPath } : {}),
      ...(videoPath ? { videoPath } : {}),
      ...(screenshotError ? { screenshotError } : {}),
    }];
  }).slice(0, remaining);
}

async function readUtf8Prefix(taskDir: string, relativePath: string, maxBytes: number): Promise<string | undefined> {
  const opened = await openSafeTaskFile(taskDir, relativePath);
  if (!opened) {
    return undefined;
  }
  try {
    const bytesToRead = Math.min(opened.stat.size, maxBytes);
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await opened.file.read(buffer, 0, bytesToRead, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await opened.file.close();
  }
}

async function readResources(taskDir: string): Promise<BrowserArtifactResource[]> {
  const content = await readUtf8Prefix(taskDir, "resources.jsonl", MAX_TIMELINE_BYTES);
  if (content === undefined) {
    return [];
  }
  const byName = new Map<string, { create?: Record<string, unknown>; cleanup?: Record<string, unknown> }>();
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }
    const name = stringValue(parsed.name);
    const event = stringValue(parsed.event);
    if (!name || !["create", "cleanup"].includes(event ?? "")) {
      continue;
    }
    const current = byName.get(name) ?? {};
    current[event as "create" | "cleanup"] = parsed;
    byName.set(name, current);
  }
  return [...byName].map<BrowserArtifactResource>(([name, events]) => {
    const create = events.create;
    const cleanup = events.cleanup;
    return {
      name,
      type: stringValue(create?.type) ?? stringValue(cleanup?.type),
      url: stringValue(create?.url) ?? stringValue(cleanup?.url),
      note: stringValue(cleanup?.note) ?? stringValue(create?.note),
      status: cleanup ? "cleaned" : "created",
      createdAt: stringValue(create?.timestamp),
      cleanedAt: stringValue(cleanup?.timestamp),
    };
  }).sort((left, right) => (left.createdAt ?? "9999").localeCompare(right.createdAt ?? "9999"));
}

function safeRelativePath(taskDir: string, sessionDir: string, value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const absolute = safeJoin(value.startsWith("sessions/") ? taskDir : sessionDir, value);
    return path.relative(taskDir, absolute);
  } catch {
    return undefined;
  }
}

function safeJoin(root: string, relativePath: string): string {
  const absolute = path.resolve(root, relativePath);
  const relative = path.relative(root, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Browser artifact path escapes task directory");
  }
  return absolute;
}

async function artifactFileExists(
  taskDir: string | undefined,
  relativePath: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  if (!taskDir) {
    return false;
  }
  const cached = cache.get(relativePath);
  if (cached !== undefined) {
    return cached;
  }
  let opened: OpenBrowserArtifactFile | undefined;
  try {
    opened = await openSafeTaskFile(taskDir, relativePath);
    const exists = Boolean(opened);
    cache.set(relativePath, exists);
    return exists;
  } catch {
    cache.set(relativePath, false);
    return false;
  } finally {
    await opened?.file.close().catch(() => undefined);
  }
}

function safeName(value: string): boolean {
  return value !== "." && value !== ".." && /^[A-Za-z0-9_.-]+$/.test(value);
}

async function openSafeTaskFile(taskDir: string, relativePath: string): Promise<OpenBrowserArtifactFile | undefined> {
  let file: FileHandle | undefined;
  try {
    const resolvedTaskDir = path.resolve(taskDir);
    const filePath = safeJoin(resolvedTaskDir, relativePath);
    await assertRegularFileWithoutSymlinks(resolvedTaskDir, filePath);
    file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const fileStat = await file.stat();
    if (!fileStat.isFile()) {
      await file.close();
      return undefined;
    }

    // Hold the fd before resolving the pathname, then verify the pathname still
    // names that same inode. Streams are created from this fd, so a later rename
    // cannot switch the bytes served after authorization.
    const [realTaskDir, realFilePath] = await Promise.all([
      realpath(resolvedTaskDir),
      realpath(filePath),
    ]);
    if (!isPathWithin(realTaskDir, realFilePath)) {
      await file.close();
      return undefined;
    }
    const pathStat = await stat(realFilePath);
    if (pathStat.dev !== fileStat.dev || pathStat.ino !== fileStat.ino) {
      await file.close();
      return undefined;
    }
    return { file, filePath, stat: fileStat };
  } catch (error) {
    await file?.close().catch(() => undefined);
    if (isMissingOrUnsafeFile(error)) {
      return undefined;
    }
    throw error;
  }
}

async function assertRegularFileWithoutSymlinks(root: string, filePath: string): Promise<void> {
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new UnsafeBrowserArtifactPathError();
  }
  const relative = path.relative(root, filePath);
  const parts = relative.split(path.sep).filter(Boolean);
  if (parts.length === 0) {
    throw new UnsafeBrowserArtifactPathError();
  }
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const info = await lstat(current);
    if (info.isSymbolicLink()) {
      throw new UnsafeBrowserArtifactPathError();
    }
    const isLast = index === parts.length - 1;
    if ((isLast && !info.isFile()) || (!isLast && !info.isDirectory())) {
      throw new UnsafeBrowserArtifactPathError();
    }
  }
}

function isPathWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

class UnsafeBrowserArtifactPathError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isMissingOrUnsafeFile(error: unknown): boolean {
  return error instanceof UnsafeBrowserArtifactPathError || (
    isRecord(error) && ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(error.code))
  );
}

const PREVIEW_PAGE = "/web/browser-preview/vnc.html";

/** Add the task's WebSocket path to the same-origin preview page. */
export function browserPreviewUrlForTask(config: Pick<AppConfig, "publicBaseUrl" | "seleniumPreviewUrl">, taskId: string, scopedOnly = false): string | undefined {
  const configured = config.seleniumPreviewUrl;
  if (!configured) return undefined;
  let page: URL;
  let consoleOrigin: string;
  try {
    page = new URL(configured);
    consoleOrigin = new URL(config.publicBaseUrl).origin;
  } catch {
    return scopedOnly ? undefined : configured;
  }
  if ((page.protocol !== "https:" && page.protocol !== "http:") || page.origin !== consoleOrigin || page.pathname !== PREVIEW_PAGE) return scopedOnly ? undefined : configured;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) return undefined;
  page.search = new URLSearchParams({
    autoconnect: "1", view_only: "1", reconnect: "1", path: `web/browser-preview/${taskId}/websockify`,
  }).toString();
  page.hash = "";
  return page.href;
}
