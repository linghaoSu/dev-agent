import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Task } from "@ci-agent/shared";
import type { AppConfig } from "../config.ts";
import { hasIsolatedReviewArtifacts } from "../docker-playwright-preview.ts";
import { activePlaywrightPreviewLease, type PlaywrightPreviewFrame, type PlaywrightPreviewFrameSource, type PlaywrightPreviewLease } from "../ports/playwright-preview.ts";
import type { TaskStore } from "../store.ts";
import { oauthUserFromRequest } from "./gitlab-user-auth.ts";
import { publicBaseOrigin } from "./operator-auth.ts";
import { REPORTER_ACCESS, type RouteAccess } from "./route-access.ts";

const FRAME_ROUTE = "/api/tasks/:taskId/playwright-preview.jpg";
const VIEW_ROUTE = "/web/tasks/:taskId/playwright-preview";
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const FRAME_READ_TIMEOUT_MS = 2_000;
type PreviewRoute = { Params: { taskId: string } };

export function isPlaywrightPreviewFramePath(path: string): boolean {
  return /^\/api\/tasks\/[^/]+\/playwright-preview\.jpg$/.test(path);
}

export function isPlaywrightPreviewPath(url: string): boolean {
  const path = url.split("?", 1)[0] ?? "";
  return isPlaywrightPreviewFramePath(path) || /^\/web\/tasks\/[^/]+\/playwright-preview$/.test(path);
}

export function registerPlaywrightPreviewRoutes(
  app: FastifyInstance,
  { config, store, framesForTask, reviewTaskForUser, native }: {
    config: AppConfig;
    store: Pick<TaskStore, "getTask">;
    framesForTask(task: Task): PlaywrightPreviewFrameSource | undefined;
    reviewTaskForUser?: RouteAccess["taskForUser"];
    native?: {
      framesForTask(task: Task): PlaywrightPreviewFrameSource | undefined;
      taskForUser: RouteAccess["taskForUser"];
    };
  },
): void {
  const origin = publicBaseOrigin(config);
  const options = { exposeHeadRoute: false, onRequest: setPreviewHeaders };

  async function currentPreview(request: FastifyRequest<PreviewRoute>, reply: FastifyReply, document = false) {
    // The global guard supplies the OAuth identity. A console with OAuth disabled
    // still requires a GitLab identity for these routes.
    if (!oauthUserFromRequest(request)) {
      reply.code(401).send();
      return;
    }
    const { headers, params: { taskId }, url } = request;
    const fetchSite = headers["sec-fetch-site"];
    const topLevelNavigation = document && headers["sec-fetch-mode"] === "navigate" && headers["sec-fetch-dest"] === "document";
    if (!topLevelNavigation && ((headers.origin !== undefined && headers.origin !== origin) ||
        (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none"))) {
      reply.code(403).send();
      return;
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId) || url.includes("?")) {
      reply.code(404).send();
      return;
    }
    const task = await store.getTask(taskId);
    const lease = activePlaywrightPreviewLease(task);
    const nativeFrames = task && lease && native?.framesForTask(task);
    const frames = nativeFrames ?? (task && lease ? framesForTask(task) : undefined);
    if (task && lease && frames && (nativeFrames || hasIsolatedReviewArtifacts(task))) {
      const read = nativeFrames ? native?.taskForUser : reviewTaskForUser;
      const authorized = read && activePlaywrightPreviewLease(await read(request, reply, taskId, REPORTER_ACCESS));
      if (authorized && sameLease(lease, authorized)) return { lease, frames };
      if (!reply.sent) reply.code(404).send();
      return;
    }
    if (lease && frames) return { lease, frames };
    reply.code(404).send();
  }

  app.get<PreviewRoute>(FRAME_ROUTE, options, async (request, reply) => {
    const preview = await currentPreview(request, reply);
    if (!preview) return reply;
    const { lease, frames } = preview;

    let frame: PlaywrightPreviewFrame | undefined;
    try {
      frame = await readFrame(frames, lease);
    } catch {
      return reply.code(503).send();
    }
    if (!frame) return reply.code(204).send();
    if (!sameLease(lease, frame) || !isBoundedJpeg(frame.jpeg)) return reply.code(404).send();

    const jpeg = Buffer.from(frame.jpeg);
    const current = activePlaywrightPreviewLease(await store.getTask(lease.taskId));
    if (!current) return reply.code(404).send();
    if (!sameLease(lease, current) || frames.stillCurrent?.(frame) === false) return reply.code(204).send();
    return reply.type("image/jpeg").send(jpeg);
  });

  app.get<PreviewRoute>(VIEW_ROUTE, options, async (request, reply) => {
    const preview = await currentPreview(request, reply, true);
    if (!preview) return reply;
    const { lease } = preview;

    const nonce = randomBytes(16).toString("base64url");
    reply.header(
      "content-security-policy",
      `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    );
    return reply.type("text/html; charset=utf-8").send(renderPreview(lease.taskId, nonce));
  });
}

async function setPreviewHeaders(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  reply.header("cache-control", "no-store");
  reply.header("cross-origin-resource-policy", "same-origin");
  reply.header("referrer-policy", "no-referrer");
  reply.header("x-content-type-options", "nosniff");
}

function sameLease(expected: PlaywrightPreviewLease, actual: PlaywrightPreviewLease): boolean {
  return actual.taskId === expected.taskId && actual.generation === expected.generation && actual.runOwner === expected.runOwner;
}

async function readFrame(frames: PlaywrightPreviewFrameSource, lease: PlaywrightPreviewLease): Promise<PlaywrightPreviewFrame | undefined> {
  const timeout = new AbortController();
  try {
    return await Promise.race([
      frames.latestFrame(lease, timeout.signal),
      delay(FRAME_READ_TIMEOUT_MS, undefined, { signal: timeout.signal }).then(() => {
        throw new Error("Playwright preview read timed out");
      }),
    ]);
  } finally {
    timeout.abort();
  }
}

/** Only advertise a real, recently signed frame. A transient read failure
 * must not prevent access to task logs and the other detail tabs. */
export async function nativePlaywrightPreviewUrl(task: Task, frames?: PlaywrightPreviewFrameSource) {
  const lease = frames && activePlaywrightPreviewLease(task);
  if (!frames || !lease) return;
  const frame = await readFrame(frames, lease).catch(() => undefined);
  if (frame && sameLease(lease, frame) && frames.stillCurrent?.(frame) && isBoundedJpeg(frame.jpeg)) {
    return "/web/tasks/" + encodeURIComponent(task.id) + "/playwright-preview";
  }
}

function isBoundedJpeg(jpeg: Buffer): boolean {
  return Buffer.isBuffer(jpeg) && jpeg.length >= 5 && jpeg.length <= MAX_FRAME_BYTES &&
    jpeg[0] === 0xff && jpeg[1] === 0xd8 && jpeg[2] === 0xff &&
    jpeg[jpeg.length - 2] === 0xff && jpeg[jpeg.length - 1] === 0xd9;
}

function renderPreview(taskId: string, nonce: string): string {
  const frameUrl = JSON.stringify(`/api/tasks/${encodeURIComponent(taskId)}/playwright-preview.jpg`);
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Playwright live preview</title>
<p id="status" role="status">Waiting for a frame</p>
<img id="frame" alt="Current Playwright browser frame" hidden>
<script nonce="${nonce}">
  const status = document.getElementById("status");
  const frame = document.getElementById("frame");
  let frameUrl, timer, polling;
  let ended = false;
  function clearFrame() {
    if (frameUrl) URL.revokeObjectURL(frameUrl);
    frameUrl = undefined;
    frame.removeAttribute("src");
    frame.hidden = true;
  }
  function pause() {
    clearTimeout(timer);
    polling?.abort();
    polling = undefined;
    clearFrame();
    if (!ended) status.textContent = "Waiting for a frame";
  }
  function resume() {
    if (document.hidden || polling || ended) return;
    polling = new AbortController();
    update(polling.signal, true);
  }
  async function update(signal, first = false, nextPollAt) {
    let message = "Waiting for a frame";
    try {
      const response = await fetch(${frameUrl}, {
        mode: "same-origin", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
      });
      const jpeg = response.status === 200 && response.headers.get("content-type") === "image/jpeg"
        ? await response.blob() : undefined;
      // A previous visit to the foreground may finish reading after we resume.
      if (signal.aborted) return;
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        ended = true;
        clearFrame();
        status.textContent = "Preview ended or access expired";
        return;
      }
      // If the first read missed a frame, check once at the publisher's cadence.
      // Keep the original one-second deadline even if this extra read is slow.
      if (first && response.status === 204) {
        timer = setTimeout(update, 500, signal, false, performance.now() + 1000);
        return;
      }
      if (jpeg) {
        const nextUrl = URL.createObjectURL(jpeg);
        if (frameUrl) URL.revokeObjectURL(frameUrl);
        frameUrl = nextUrl;
        frame.src = frameUrl;
        frame.hidden = false;
        message = "";
      } else {
        clearFrame();
      }
    } catch {
      if (signal.aborted) return;
      clearFrame();
    }
    if (status.textContent !== message) status.textContent = message;
    const delay = nextPollAt === undefined ? 1000 : Math.max(0, nextPollAt - performance.now());
    timer = setTimeout(update, delay, signal);
  }
  document.addEventListener("visibilitychange", () => document.hidden ? pause() : resume());
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", resume);
  resume();
</script>
`;
}
