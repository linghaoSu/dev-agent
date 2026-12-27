import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "../apps/server/src/config.ts";
import { prepareDockerPlaywrightPreview } from "../apps/server/src/docker-playwright-preview.ts";
import { GitLabUserAuth } from "../apps/server/src/http/gitlab-user-auth.ts";
import type { PlaywrightPreviewFrameSource } from "../apps/server/src/ports/playwright-preview.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { AgentRunner } from "../packages/runner/src/index.ts";
import { nativePreviewBodyLimit } from "../apps/server/src/runtime/substrate/browser-preview.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
});

const cookie = "ci_agent_session=read-only-viewer";
const origin = "https://ci-agent.example";
const viewer = {
  id: 42, username: "viewer", scopes: ["read_api"], accessToken: "synthetic-preview-token",
  accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
};
// The HTTP route verifies the JPEG envelope, while decoding is the browser's job.
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);

async function fixture({ oauth = true, enabled = true, directIssue = false } = {}) {
  const config = loadConfig({
    PUBLIC_BASE_URL: origin,
    ...(oauth ? {
      GITLAB_OAUTH_CLIENT_ID: "preview-client",
      GITLAB_OAUTH_CLIENT_SECRET: "preview-client-secret",
      GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    } : {}),
  });
  const store = new InMemoryStore();
  const task = await store.createTask({
    project: { id: 123, pathWithNamespace: "group/project" },
    ...(directIssue ? { trigger: "ISSUE_PLANNED_IMPLEMENTATION" as const, issue: { iid: 4 } }
      : { trigger: "MR_ASSIGNED_REVIEW" as const, mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" } }),
    agent: "codex", payload: {}, triggerActor: { gitlabUserId: 7, username: "initiator" },
  });
  await store.updateTask(task.id, {
    status: "RUNNING", generation: 3, runOwner: "current-worker",
    runClaimUntil: new Date(Date.now() + 60_000).toISOString(),
  });
  const userAuth = new GitLabUserAuth(config, store);
  vi.spyOn(userAuth, "authenticate").mockImplementation(async (request) =>
    request.headers.cookie === cookie ? viewer : undefined);
  const projectAccess = vi.spyOn(userAuth, "hasProjectAccess").mockResolvedValue(false);
  const getTask = vi.spyOn(store, "getTask");
  const latestFrame = vi.fn<PlaywrightPreviewFrameSource["latestFrame"]>(async (lease) => ({ ...lease, jpeg }));
  const app = await createEnforceServerApp({
    config, store, userAuth, runner: {} as AgentRunner, queue: {} as TaskQueueAdapter,
    ...(enabled ? { playwrightPreviewFrames: { latestFrame } } : {}),
  });
  apps.push(app);
  return {
    app, store, task, getTask, projectAccess, latestFrame,
    frameUrl: `/api/tasks/${task.id}/playwright-preview.jpg`,
    pageUrl: `/web/tasks/${task.id}/playwright-preview`,
  };
}

describe("task-bound read-only Playwright preview", () => {
  it("limits the Nginx preview upload to the signed PUT and Fastify byte ceiling", async () => {
    const nginx = await readFile(new URL("../apps/web/nginx.conf", import.meta.url), "utf8");
    const start = nginx.indexOf('location ~ "^/internal/substrate/runs/[a-zA-Z0-9_-]{1,128}/browser-preview$"');
    expect(start).toBeGreaterThan(0);
    const location = nginx.slice(start, nginx.indexOf("\n  }", start));
    expect(location).toContain("if ($request_method != PUT) { return 404; }");
    expect(location).toContain("proxy_request_buffering off;");
    expect(location).toContain(`client_max_body_size ${nativePreviewBodyLimit};`);
  });

  it("publishes only fresh approved Issue frames, requiring project access on every native GET", async () => {
    const config = loadConfig({
      PUBLIC_BASE_URL: origin, GITLAB_OAUTH_CLIENT_ID: "preview-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic",
      GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    });
    const store = new InMemoryStore();
    const project = { id: 123, pathWithNamespace: "group/project" };
    const task = await store.createTask({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", project, issue: { iid: 4, title: "Fixture" },
      agent: "codex", payload: { runnerSubstrateReview: true },
    });
    const review = await store.createTask({
      trigger: "SLASH_REVIEW", project, mergeRequest: { iid: 1, sourceBranch: "topic", targetBranch: "main" },
      agent: "codex", payload: { runnerSubstrateReview: true },
    });
    const lease = { status: "RUNNING" as const, generation: 3, runOwner: "worker", runClaimUntil: "2100-01-01T00:00:00Z" };
    for (const { id } of [task, review]) await store.updateTask(id, lease);
    const userAuth = new GitLabUserAuth(config, store);
    vi.spyOn(userAuth, "authenticate").mockImplementation(async request => request.headers.cookie === cookie ? viewer : undefined);
    const access = vi.spyOn(userAuth, "hasProjectAccess").mockResolvedValue(true);
    const frames = { latestFrame: vi.fn<PlaywrightPreviewFrameSource["latestFrame"]>(async current => ({ ...current, jpeg })),
      stillCurrent: vi.fn(() => true) };
    const app = await createEnforceServerApp({ config, store, userAuth, runner: {} as AgentRunner, queue: {} as TaskQueueAdapter,
      nativePreviewFrames: () => frames });
    apps.push(app);
    const detail = `/api/tasks/${task.id}`, page = `/web/tasks/${task.id}/playwright-preview`, image = detail + "/playwright-preview.jpg";
    const get = (url: string) => app.inject({ url, headers: { cookie, origin, "sec-fetch-site": "same-origin" } });
    expect((await get(detail)).json()).toMatchObject({ browserPreviewUrl: page, browserPreviewStatus: "ready" });
    expect((await get(page)).statusCode).toBe(200);
    expect((await get(image)).rawPayload).toEqual(jpeg);
    expect(access).toHaveBeenLastCalledWith(viewer, project.id, 20);
    expect((await get(`/api/tasks/${review.id}/playwright-preview.jpg`)).statusCode).toBe(404);
    for (const trigger of ["MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "SLASH_REVIEW"] as const) {
      const mr = await store.createTask({ trigger, project, agent: "codex",
        mergeRequest: { iid: 2, sourceBranch: "topic", targetBranch: "main" },
        payload: { runnerSubstrateReview: true, substrateVisualVerification: "enabled",
          substrateVisualVerificationTrigger: "all", providerResolved: { actual: "custom", gateway: "codex-native-oauth",
            model: "fixture", credentialId: "synthetic" } } });
      await store.updateTask(mr.id, lease);
      const path = `/api/tasks/${mr.id}/playwright-preview.jpg`;
      expect((await get(path)).rawPayload).toEqual(jpeg);
      expect(access).toHaveBeenLastCalledWith(viewer, project.id, 20);
      access.mockResolvedValue(false);
      expect((await get(path)).statusCode).toBe(404);
      access.mockResolvedValue(true);
    }
    expect((await app.inject({ url: image })).statusCode).toBe(401);
    expect((await app.inject({ url: image, headers: { cookie, origin: "https://outside.example" } })).statusCode).toBe(403);
    access.mockResolvedValue(false);
    frames.latestFrame.mockClear();
    for (const url of [page, image, detail]) expect((await get(url)).statusCode).toBe(404);
    expect(frames.latestFrame).not.toHaveBeenCalled();
    access.mockResolvedValue(true);
    frames.stillCurrent.mockReturnValue(false);
    expect((await get(image)).statusCode).toBe(204);
    expect((await get(detail)).json().browserPreviewUrl).toBeUndefined();
    frames.stillCurrent.mockReturnValue(true);
    await store.updateTask(task.id, { status: "CANCELLED" });
    expect((await get(image)).statusCode).toBe(404);
    expect((await get(detail)).json().browserPreviewUrl).toBeUndefined();
    const pending = vi.fn(async (_id: string) => true);
    Object.assign(store, { isBrowserRecordingPending: pending });
    access.mockResolvedValue(false);
    expect((await get(detail)).statusCode).toBe(404);
    expect(pending).not.toHaveBeenCalled();
    access.mockResolvedValue(true);
    expect((await get(detail)).json().browserRecordingPending).toBe(true);
    expect(pending).toHaveBeenCalledWith(task.id);
    pending.mockResolvedValue(false);
    expect((await get(detail)).json()).not.toHaveProperty("browserRecordingPending");
  });

  it("checks OAuth before task lookup and gives anonymous navigation only a login redirect", async () => {
    const { app, getTask, latestFrame, frameUrl, pageUrl } = await fixture();
    const anonymous = await app.inject({ url: frameUrl });
    const anonymousMissing = await app.inject({ url: "/api/tasks/missing/playwright-preview.jpg" });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymousMissing.statusCode).toBe(401);
    expect(anonymous.body).toBe(anonymousMissing.body);
    expect(anonymous.headers["cache-control"]).toBe("no-store");

    const page = await app.inject({ url: pageUrl, headers: { accept: "text/html" } });
    expect(page.statusCode).toBe(302);
    expect(page.headers.location).toBe(`/api/auth/gitlab/start?returnTo=${encodeURIComponent(pageUrl)}`);
    expect(getTask).not.toHaveBeenCalled();
    expect(latestFrame).not.toHaveBeenCalled();
  });

  it("lets a signed-in non-initiator view the current frame without project or artifact access", async () => {
    const { app, task, projectAccess, latestFrame, frameUrl, pageUrl } = await fixture();
    const headers = { cookie, origin, "sec-fetch-site": "same-origin" };
    const page = await app.inject({ url: pageUrl, headers });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(page.body).toContain(frameUrl);
    expect(page.body).not.toContain(viewer.accessToken);
    expect(latestFrame).not.toHaveBeenCalled();

    const frame = await app.inject({ url: frameUrl, headers });
    expect(frame.statusCode).toBe(200);
    expect(frame.rawPayload).toEqual(jpeg);
    expect(frame.headers["content-type"]).toBe("image/jpeg");
    expect(frame.headers["cache-control"]).toBe("no-store");
    expect(frame.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(frame.headers["x-content-type-options"]).toBe("nosniff");
    expect(frame.headers["access-control-allow-origin"]).toBeUndefined();
    expect(latestFrame).toHaveBeenCalledTimes(1);
    expect(latestFrame).toHaveBeenCalledWith({
      taskId: task.id, generation: 3, runOwner: "current-worker",
    }, expect.any(AbortSignal));
    expect(projectAccess).not.toHaveBeenCalled();

    const detail = await app.inject({ url: `/api/tasks/${task.id}`, headers });
    expect(detail.statusCode).toBe(404);
    expect(projectAccess).toHaveBeenCalledWith(viewer, task.project.id, 20);
  });

  it.each([false, true])("checks Reporter access before a scoped Docker preview or frame (direct Issue %s)", async directIssue => {
    const { app, store, task, projectAccess, latestFrame, frameUrl, pageUrl } = await fixture({ directIssue });
    await store.updateTask(task.id, { payload: { dockerPlaywrightReview: task.id } });
    const headers = { cookie, origin };
    for (const url of [pageUrl, frameUrl]) expect((await app.inject({ url, headers })).statusCode).toBe(404);
    expect(latestFrame).not.toHaveBeenCalled();
    projectAccess.mockResolvedValue(true);
    expect((await app.inject({ url: pageUrl, headers })).statusCode).toBe(200);
    expect((await app.inject({ url: frameUrl, headers })).rawPayload).toEqual(jpeg);
    expect(projectAccess).toHaveBeenLastCalledWith(viewer, task.project.id, 20);
    projectAccess.mockResolvedValue(false);
    expect((await app.inject({ url: frameUrl, headers })).statusCode).toBe(404);
    expect(latestFrame).toHaveBeenCalledTimes(1);
  });

  it("opens a shared top-level preview link while keeping frame fetches same-origin", async () => {
    const { app, pageUrl, frameUrl, latestFrame } = await fixture();
    const headers = { accept: "text/html", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    expect((await app.inject({ url: pageUrl, headers })).statusCode).toBe(302);
    expect((await app.inject({ url: pageUrl, headers: { ...headers, cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: pageUrl, headers: { ...headers, cookie, "sec-fetch-dest": "iframe" } })).statusCode).toBe(403);
    expect((await app.inject({ url: frameUrl, headers: { ...headers, cookie } })).statusCode).toBe(403);
    expect(latestFrame).not.toHaveBeenCalled();
  });

  it("rejects other origins, methods and request-selected sources before frame reads", async () => {
    const { app, getTask, latestFrame, frameUrl, pageUrl } = await fixture();
    const foreign = "https://other.example";
    for (const url of [frameUrl, pageUrl]) {
      const crossOrigin = await app.inject({ url, headers: { cookie, origin: foreign } });
      expect(crossOrigin.statusCode).toBe(403);
      expect(crossOrigin.headers["access-control-allow-origin"]).toBeUndefined();
      const crossSite = await app.inject({ url, headers: { cookie, "sec-fetch-site": "same-site" } });
      expect(crossSite.statusCode).toBe(403);
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const) {
        const rejected = await app.inject({
          method, url, headers: { cookie, origin: foreign, "access-control-request-method": "GET" },
        });
        expect(rejected.statusCode).toBeGreaterThanOrEqual(400);
        expect(rejected.headers["access-control-allow-origin"]).toBeUndefined();
      }
    }
    expect((await app.inject({ url: frameUrl + "?source=other", headers: { cookie } })).statusCode).toBe(404);
    expect(getTask).not.toHaveBeenCalled();
    expect(latestFrame).not.toHaveBeenCalled();
  });

  it("fails closed with OAuth disabled and mounts nothing without the trusted source", async () => {
    const closed = await fixture({ oauth: false });
    expect((await closed.app.inject({ url: closed.frameUrl, headers: { cookie } })).statusCode).toBe(401);
    expect((await closed.app.inject({ url: closed.pageUrl, headers: { cookie } })).statusCode).toBe(401);
    expect(closed.getTask).not.toHaveBeenCalled();
    expect(closed.latestFrame).not.toHaveBeenCalled();
    const off = await fixture({ enabled: false });
    expect((await off.app.inject({ url: off.frameUrl, headers: { cookie } })).statusCode).toBe(404);
    expect((await off.app.inject({ url: off.pageUrl, headers: { cookie } })).statusCode).toBe(404);
  });

  it("serves only bounded JPEG bytes for the exact live lease", async () => {
    const { app, store, task, latestFrame, frameUrl } = await fixture();
    const getFrame = () => app.inject({ url: frameUrl, headers: { cookie } });
    const oversized = Buffer.alloc(2 * 1024 * 1024 + 1);
    jpeg.copy(oversized);
    jpeg.subarray(-2).copy(oversized, oversized.length - 2);
    latestFrame
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async (lease) => ({ ...lease, jpeg: Buffer.from("not an image") }))
      .mockImplementationOnce(async (lease) => ({ ...lease, jpeg: oversized }))
      .mockImplementationOnce(async (lease) => ({ ...lease, jpeg, taskId: "other-task" }))
      .mockImplementationOnce(async (lease) => ({ ...lease, jpeg, runOwner: "old-worker" }))
      .mockImplementationOnce(async (lease) => ({ ...lease, jpeg, generation: 2 }))
      .mockImplementationOnce(async (lease) => {
        await store.updateTask(task.id, { runOwner: "new-worker", generation: 4 });
        return { ...lease, jpeg };
      });
    expect((await getFrame()).statusCode).toBe(204);
    for (let attempt = 0; attempt < 5; attempt++) {
      const unavailable = await getFrame();
      expect(unavailable.statusCode).toBe(404);
      expect(unavailable.rawPayload).toHaveLength(0);
    }
    expect((await getFrame()).statusCode).toBe(204);
    expect((await getFrame()).statusCode).toBe(200);
    expect(latestFrame).toHaveBeenLastCalledWith({
      taskId: task.id, generation: 4, runOwner: "new-worker",
    }, expect.any(AbortSignal));
    await store.updateTask(task.id, { runClaimUntil: "2000-01-01T00:00:00.000Z" });
    expect((await getFrame()).statusCode).toBe(404);
    expect(latestFrame).toHaveBeenCalledTimes(8);
  });

  it("uses the first generation for an older task without a stored generation", async () => {
    const { app, store, task, latestFrame, frameUrl } = await fixture();
    await store.updateTask(task.id, { generation: undefined });
    const response = await app.inject({ url: frameUrl, headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(latestFrame).toHaveBeenCalledWith({
      taskId: task.id, generation: 1, runOwner: "current-worker",
    }, expect.any(AbortSignal));
  });
});


it("prepares a private Docker preview mount on a fresh deployment", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "playwright-preview-"));
  try {
    const root = path.join(workspace, "browser-artifacts");
    const preview = await prepareDockerPlaywrightPreview(root, { taskId: "first-task", generation: 1, runOwner: "worker" });
    expect((await stat(preview.dir)).mode & 0o777).toBe(0o700);
    await preview.close();
    await expect(stat(preview.dir)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
