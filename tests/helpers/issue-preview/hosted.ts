import type { TestApiFixture } from "./test-api.ts";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { expect, onTestFinished, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "../../../apps/server/src/config.ts";
import { GitLabUserAuth } from "../../../apps/server/src/http/gitlab-user-auth.ts";
import type { PrismaTaskStore } from "../../../apps/server/src/prisma-store.ts";
import type { NativePlaywrightPreview } from "../../../apps/server/src/runtime/substrate/browser-preview.ts";
import type { TaskQueueAdapter } from "../../../apps/server/src/task-queue.ts";
import type { AgentRunner } from "../../../packages/runner/src/index.ts";
import { createEnforceServerApp } from "../enforce-app.ts";
import { verifyNextBrowserClaims } from "./project-switch.ts";

const chromium = "dev-agent-playwright:protected-preview";
const manager = "dev-agent-manager:browser-fixture";
const isolated = ["--network", "none", "--pull", "never"];
const origin = "https://ci-agent.example";
const cookie = "ci_agent_session=synthetic";
const viewer = { id: 8, username: "approver", scopes: ["api", "write_repository"], accessToken: "synthetic",
  accessTokenExpiresAt: "2099-01-01T00:00:00.000Z" };
const docker = (...args: string[]) => promisify(execFile)("docker", args, { timeout: 15_000 });

type Uplink = { id: number; method: "GET" | "PUT" | "POST"; path: string; body?: string; signature?: string; contentType?: string };

// Renderer, Runner and Manager share loopback only. Keep Runner control
// and result volumes off the Chromium sidecar.
export async function offlineMrRunner(rsbuild = false, ip = false) {
  const name = "offline-mr-" + randomUUID();
  const command = name + "-command:/run/ci-agent-browser-command";
  const control = name + "-control:/run/ci-agent-control";
  const output = name + "-output:/run/ci-agent-output";
  const cache = name + "-store:/run/ci-agent-vue-cache", workspace = name + "-checkout:/workspace";
  const volumes = [command, control, output, cache, workspace].map(v => v.split(":")[0]!);
  onTestFinished(async () => {
    await docker("rm", "-f", name, name + "-seed").catch(() => {});
    await docker("volume", "rm", ...volumes);
  });
  const mounts = ["-v", cache, "-v", workspace,
    "-v", process.cwd() + "/tests/substrate-playwright-offline.mjs:/tmp/substrate-playwright-offline.mjs:ro",
    "-v", process.cwd() + "/tests/helpers/issue-preview/mr-runner.mjs:/tmp/mr-runner.mjs:ro"];
  if (ip) mounts.push("-v", process.cwd() + "/tests/helpers/issue-preview/test-api.mjs:/tmp/test-api.mjs:ro");
  const runnerImage = "dev-agent-codex:browser-contract";
  // Reuse only the package store and checkout. No registry, HOME or
  // node_modules survive the disposable seed container.
  if (rsbuild) {
    mounts.push("-v", process.cwd() + "/tests/helpers/issue-preview/rsbuild.mjs:/tmp/rsbuild.mjs:ro");
    await promisify(execFile)("docker", ["run", "--name", name + "-seed", "--rm", "--pull", "never",
      ...mounts, "--entrypoint", "node", runnerImage, "/tmp/rsbuild.mjs", "seed"], { timeout: 90_000 });
  } else await docker("run", "--rm", ...isolated, ...mounts, "--entrypoint", "node", runnerImage, "/tmp/mr-runner.mjs", "seed");
  const caps = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID"].flatMap(cap => ["--cap-add", cap]);
  await docker("run", "--name", name, "-d", ...isolated, "--cap-drop", "ALL", ...caps, ...mounts, "-v", command + ":ro", "-v", control + ":ro", "-v", output,
    "-e", "CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE=/run/ci-agent-browser-command/ready.json",
    "--entrypoint", "bash", runnerImage, "-ec", "node /tmp/mr-runner.mjs && exec /usr/local/bin/ci-agent-runner");
  const head = await docker("exec", name, "bash", "-ec", "until test -s /tmp/mr-head; do sleep .1; done; cat /tmp/mr-head");
  expect(head.stdout).toMatch(/^[a-f0-9]{40}$/);
  const network = ["--network", "container:" + name, "--pull", "never"];
  return { name, rsbuild, head: head.stdout, command, managerArgs: [...network, "-v", control, "-v", output + ":ro"], network };
}

export async function exerciseIssuePreview(store: PrismaTaskStore, taskId: string, receiver: FastifyInstance,
  authorization: string, preview: NativePlaywrightPreview, browserRoot: string, mr?: Awaited<ReturnType<typeof offlineMrRunner>>, api?: TestApiFixture) {
  const config = loadConfig({ PUBLIC_BASE_URL: origin, BROWSER_ARTIFACT_ROOT: browserRoot, GITLAB_OAUTH_CLIENT_ID: "preview-client",
    GITLAB_OAUTH_CLIENT_SECRET: "synthetic", GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64") });
  const userAuth = new GitLabUserAuth(config, store);
  vi.spyOn(userAuth, "authenticate").mockImplementation(async request => request.headers.cookie === cookie ? viewer : undefined);
  const access = vi.spyOn(userAuth, "hasProjectAccess").mockResolvedValue(true);
  const app = await createEnforceServerApp({ store, config, userAuth, runner: {} as AgentRunner, queue: {} as TaskQueueAdapter,
    nativePreviewFrames: () => preview.source });
  const detail = "/api/tasks/" + taskId, image = detail + "/playwright-preview.jpg";
  const toggleBrowserDuringReview = mr && !mr.rsbuild && !api;
  const get = (url: string) => app.inject({ url, headers: { cookie, origin, "sec-fetch-site": "same-origin" } });
  const prefix = "preview-" + randomUUID(), owner = prefix + "-playwright", producer = prefix + "-manager";
  const artifacts = "/run/ci-agent-browser-artifacts", finalize = "/run/ci-agent-browser-finalize";
  const a = prefix + "-a", f = prefix + "-f";
  const mount = (name: string) => process.cwd() + "/tests/helpers/issue-preview/" + name + ":/tmp/" + name + ":ro";
  try {
    await docker("volume", "create", a);
    await docker("volume", "create", f);
    await docker("run", "--rm", ...isolated, "-v", a + ":/a", "-v", f + ":/f",
      ...(mr ? ["-v", mr.command] : []), "--entrypoint", "sh", manager,
      "-ec", "chown 1000:1000 /a; chown 0:1000 /f; chmod 0750 /a /f" +
        (mr ? "; chown 1000:1000 /run/ci-agent-browser-command; chmod 0700 /run/ci-agent-browser-command" : ""));
    await docker("run", "--name", owner, "-d", ...(mr?.network ?? isolated), "--user", "1000:1000",
      "-v", a + ":" + artifacts, "-v", f + ":" + finalize + ":ro", "-v", mount("sidecar.mjs"),
      ...(mr ? ["-v", mr.command, "-e", "FIXTURE_MR=1"] : ["--tmpfs", "/run/ci-agent-browser-command:uid=1000,gid=1000,mode=0700"]),
      "--entrypoint", "node", chromium, "/tmp/sidecar.mjs", ...(api?.origins ?? []));
    await docker("exec", owner, "node", "-e",
      "const poll = setInterval(() => { if(require('node:fs').existsSync('/tmp/preview-ready')) clearInterval(poll); }, 50)");
    const processManager = spawn("docker", ["run", "--name", producer, "-i", ...(mr?.managerArgs ?? isolated), "-v", a + ":" + artifacts + ":ro",
      "-v", f + ":" + finalize, "-v", mount("relay.mjs"), "-e", "NODE_OPTIONS=--import=/tmp/relay.mjs", "-e", "FIXTURE_MR=" + (mr ? "1" : "0"), manager,
      ...(api ? ["--review-test-apis", JSON.stringify(api.origins)] : [])],
    { stdio: ["pipe", "pipe", "inherit"] });
    processManager.stdin.on("error", () => {});
    let prepared = false, armed = false, viewed = false, cancelled = false, sealed = false, received = false;
    const watchdog = setTimeout(() => processManager.kill(), mr?.rsbuild ? 75_000 : 49_000);
    try {
      for await (const line of createInterface({ input: processManager.stdout })) {
        const message: Uplink = JSON.parse(line);
        const { id, method, path, body, signature, contentType } = message;
        expect(path === "/internal/substrate/run/input" || path.startsWith("/internal/substrate/runs/" + taskId + "/")).toBe(true);
        const payload = body ? Buffer.from(body, "base64") : undefined;
        const relay = api && path.endsWith("/test-request");
        const target = relay && JSON.parse(payload!.toString()).path;
        const revoked = target === "/revoked";
        if (revoked) await api!.lease(false);
        const result = await receiver.inject({ method, url: path, payload, headers: { authorization,
          ...(contentType && { "content-type": contentType }), ...(signature && { "x-dev-agent-manager-signature": signature }) } });
        const live = path.endsWith("/browser-preview");
        if (relay) {
          if (revoked) await api!.lease(true);
          expect(result.statusCode).toBe(revoked ? 403 : target === "/untrusted" ? 502 : 200);
        } else if (live && cancelled) expect(result.statusCode).toBe(404);
        else if (live && viewed) expect([204, 429]).toContain(result.statusCode);
        else if (path.endsWith("/browser-seal")) {
          expect(result.statusCode).toBe(cancelled ? 202 : 204);
          if (cancelled) sealed = true;
          else armed = true;
        } else if (path.endsWith("/browser-artifacts") || path.endsWith("/browser-recording")) {
          if (!mr) expect(sealed).toBe(true);
          expect(result.statusCode).toBe(204);
          if (path.endsWith("/browser-recording")) received = true;
        } else if (mr && path.endsWith("/activity")) {
          expect(prepared).toBe(false);
          expect(method).toBe("POST");
          expect(JSON.parse(payload!.toString())).toEqual({ targetSha: mr.head, reviewStore: { state: "exit", exitCode: 0 } });
          expect(result.statusCode).toBe(204);
          expect((await get(detail)).json().logs).toContainEqual(expect.objectContaining({
            stream: "system", message: "系统预处理 · 浏览器评审依赖：离线安装成功（退出码 0）",
          }));
          prepared = true;
        } else if (mr && path.endsWith("/result")) {
          expect(prepared).toBe(true);
          api?.check();
          expect(JSON.parse(payload!.toString())).toMatchObject({
            targetSha: mr.head, status: "completed", review: { changeSummary: "offline-installed" },
          });
          expect(result.statusCode).toBe(204);
          expect(viewed && received).toBe(true);
        } else {
          expect(path.endsWith("/input") || path.endsWith("/manager-key") || live).toBe(true);
          expect([200, 204]).toContain(result.statusCode);
        }
        processManager.stdin.write(JSON.stringify({ id, status: result.statusCode, headers: result.headers,
          body: result.rawPayload.toString("base64") }) + "\n");
        if (mr && path.endsWith("/result")) {
          expect((await docker("wait", owner)).stdout.trim()).toBe("0");
          await store.updateTask(taskId, { status: "COMPLETED" });
          expect((await get(image)).statusCode).toBe(404);
          await verifyArchive(app, detail, mount, enabled => access.mockResolvedValue(enabled), "COMPLETED", mr.rsbuild);
          if (toggleBrowserDuringReview) await verifyNextBrowserClaims(store, taskId, "substrate");
          console.log("Verified live MR Chromium JPEG and access revocation with offline Runner and WebM playback");
          return;
        }
        if (!mr && received) {
          expect((await docker("wait", owner)).stdout.trim()).toBe("0");
          console.log("Verified Manager interruption marker and production Playwright owner shutdown");
          await verifyArchive(app, detail, mount, enabled => access.mockResolvedValue(enabled));
          console.log("Verified live Chromium JPEG via Manager signature, PostgreSQL, cancellation and authorized WebM playback");
          return;
        }
        if (live && !viewed && payload && JSON.parse(payload.toString()).kind === "frame") {
          const sample = JSON.parse(payload.toString());
          const frame = await get(image);
          expect(frame.statusCode).toBe(200);
          expect(access).toHaveBeenLastCalledWith(viewer, 1, 20);
          expect(frame.rawPayload.length).toBeGreaterThan(1000);
          expect(frame.rawPayload.equals(Buffer.from(sample.jpegBase64, "base64"))).toBe(true);
          if (toggleBrowserDuringReview) await store.updateProjectSettings(1, { reviewVisualVerification: false });
          expect((await get(detail)).json()).toMatchObject({ browserPreviewStatus: "ready",
            browserPreviewUrl: "/web/tasks/" + taskId + "/playwright-preview" });
          expect((await app.inject({ url: image })).statusCode).toBe(401);
          access.mockResolvedValue(false);
          expect((await get(image)).statusCode).toBe(404);
          access.mockResolvedValue(true);
          if (mr) {
            await promisify(execFile)("docker", ["exec", mr.name, "bash", "-ec",
              // The API page can still be waiting for a signed POST in this same loop.
              api ? "touch /tmp/mr-viewed" : "until test -f /tmp/mr-rendered; do sleep .1; done; touch /tmp/mr-viewed"], { timeout: mr.rsbuild ? 45_000 : 15_000 });
          }
          viewed = true;
        }
        if (armed && viewed && !cancelled) {
          const reply = await app.inject({ method: "POST", url: detail + "/cancel", headers: { cookie, origin } });
          expect(reply.statusCode).toBe(200);
          expect(access).toHaveBeenLastCalledWith(viewer, 1, 30);
          expect(reply.json().cancelled).toBe(true);
          cancelled = true;
          expect((await get(detail)).json().browserRecordingPending).toBe(true);
          expect((await get(image)).statusCode).toBe(404);
        }
      }
      throw new Error("Manager ended before the cancelled video was accepted " + JSON.stringify({ viewed, armed, cancelled, sealed }));
    } finally { clearTimeout(watchdog); }
  } catch (error) {
    const logs = await docker("logs", owner).catch(() => undefined);
    if (logs?.stderr) console.error("Fixture sidecar failure class", logs.stderr.match(/(?:TypeError|SyntaxError|EACCES|ENOENT|Error)/)?.[0] ?? "unknown");
    throw error;
  } finally {
    await app.close();
    await docker("rm", "-f", producer, owner).catch(() => {});
    await docker("volume", "rm", a, f);
  }
}

async function verifyArchive(app: FastifyInstance, detail: string, mount: (path: string) => string,
  setAccess: (enabled: boolean) => void, status = "CANCELLED", rsbuild = false) {
  const get = (url: string, range?: string) => app.inject({ url, headers: { cookie, origin, ...(range && { range }) } });
  const state = (await get(detail)).json();
  expect(state.task.status).toBe(status);
  expect(state.browserRecordingPending).toBeUndefined();
  expect(state.browserPreviewUrl).toBeUndefined();
  const ops: Array<{ videoUrl?: string; screenshotUrl?: string }> = state.browserArtifacts.operations;
  const video = ops.find(op => op.videoUrl)?.videoUrl;
  const png = (rsbuild ? ops.slice().reverse() : ops).find(op => op.screenshotUrl)?.screenshotUrl;
  if (!video || !png) throw new Error("Missing task-bound video or screenshot");
  for (const url of [video, png]) {
    expect(url.startsWith(detail + "/browser-artifacts/file?")).toBe(true);
    setAccess(false);
    expect((await get(url)).statusCode).toBe(404);
    setAccess(true);
  }
  const first = await get(video, "bytes=0-31");
  expect(first.statusCode).toBe(206);
  const rest = await get(video, "bytes=32-");
  expect(rest.statusCode).toBe(206);
  expect(first.headers["content-range"]).toBe("bytes 0-31/" + (32 + rest.rawPayload.length));
  const poster = await get(png);
  expect(poster.statusCode).toBe(200);
  const player = spawn("docker", ["run", "--rm", "-i", ...isolated, "-v", mount("playback.mjs"),
    "--entrypoint", "node", chromium, "/tmp/playback.mjs"], { stdio: ["pipe", "inherit", "inherit"], timeout: 18_000 });
  player.stdin.on("error", () => {});
  const done = once(player, "close");
  player.stdin.end(JSON.stringify({ video: Buffer.concat([first.rawPayload, rest.rawPayload]).toString("base64"),
    rsbuild, png: poster.rawPayload.toString("base64") }));
  expect((await done)[0]).toBe(0);
  if (rsbuild) console.log("Verified offline Rsbuild and Vitest with rendered PNG and WebM");
}
