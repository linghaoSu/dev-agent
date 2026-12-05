import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Task } from "@ci-agent/shared";
import type { AppConfig } from "../config.ts";
import type { PlaywrightPreviewFrame, PlaywrightPreviewFrameSource, PlaywrightPreviewLease } from "../ports/playwright-preview.ts";
import type { TaskStore } from "../store.ts";
import { oauthUserFromRequest } from "./gitlab-user-auth.ts";
import { publicBaseOrigin } from "./operator-auth.ts";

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
  { config, store, frames }: { config: AppConfig; store: Pick<TaskStore, "getTask">; frames: PlaywrightPreviewFrameSource },
): void {
  const origin = publicBaseOrigin(config);
  const options = { exposeHeadRoute: false, onRequest: setPreviewHeaders };

  async function currentLease(request: FastifyRequest<PreviewRoute>, reply: FastifyReply, document = false): Promise<PlaywrightPreviewLease | undefined> {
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
    const lease = activeLease(await store.getTask(taskId), taskId);
    if (!lease) reply.code(404).send();
    return lease;
  }

  app.get<PreviewRoute>(FRAME_ROUTE, options, async (request, reply) => {
    const lease = await currentLease(request, reply);
    if (!lease) return reply;

    let frame: PlaywrightPreviewFrame | undefined;
    try {
      frame = await readFrame(frames, lease);
    } catch {
      return reply.code(503).send();
    }
    if (!frame) return reply.code(204).send();
    if (!sameLease(lease, frame) || !isBoundedJpeg(frame.jpeg)) return reply.code(404).send();

    const jpeg = Buffer.from(frame.jpeg);
    const current = activeLease(await store.getTask(lease.taskId), lease.taskId);
    if (!current) return reply.code(404).send();
    if (!sameLease(lease, current)) return reply.code(204).send();
    return reply.type("image/jpeg").send(jpeg);
  });

  app.get<PreviewRoute>(VIEW_ROUTE, options, async (request, reply) => {
    const lease = await currentLease(request, reply, true);
    if (!lease) return reply;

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

function activeLease(task: Task | undefined, taskId: string): PlaywrightPreviewLease | undefined {
  if (!task || task.id !== taskId || task.status !== "RUNNING" || task.privateReviewQuestion || !task.runOwner) return;
  const until = Date.parse(task.runClaimUntil ?? "");
  if (!Number.isFinite(until) || until <= Date.now()) return;
  return Object.freeze({ taskId: task.id, generation: task.generation ?? 1, runOwner: task.runOwner });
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
  let frameUrl;
  function clearFrame() {
    if (frameUrl) URL.revokeObjectURL(frameUrl);
    frameUrl = undefined;
    frame.removeAttribute("src");
    frame.hidden = true;
  }
  async function update() {
    let message = "Waiting for a frame";
    try {
      const response = await fetch(${frameUrl}, {
        mode: "same-origin", credentials: "same-origin", cache: "no-store", redirect: "error",
      });
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        clearFrame();
        status.textContent = "Preview ended or access expired";
        return;
      }
      if (response.status === 200 && response.headers.get("content-type") === "image/jpeg") {
        const nextUrl = URL.createObjectURL(await response.blob());
        if (frameUrl) URL.revokeObjectURL(frameUrl);
        frameUrl = nextUrl;
        frame.src = frameUrl;
        frame.hidden = false;
        message = "";
      } else {
        clearFrame();
      }
    } catch {
      clearFrame();
    }
    if (status.textContent !== message) status.textContent = message;
    setTimeout(update, 1000);
  }
  update();
</script>
`;
}
