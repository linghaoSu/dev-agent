import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { expect, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "../../../apps/server/src/config.ts";
import { GitLabUserAuth } from "../../../apps/server/src/http/gitlab-user-auth.ts";
import type { PrismaTaskStore } from "../../../apps/server/src/prisma-store.ts";
import type { NativePlaywrightPreview } from "../../../apps/server/src/runtime/substrate/browser-preview.ts";
import type { TaskQueueAdapter } from "../../../apps/server/src/task-queue.ts";
import type { AgentRunner } from "../../../packages/runner/src/index.ts";
import { createEnforceServerApp } from "../enforce-app.ts";

const chromium = "dev-agent-playwright:protected-preview";
const manager = "dev-agent-manager:browser-fixture";
const isolated = ["--network", "none", "--pull", "never"];
const origin = "https://ci-agent.example";
const cookie = "ci_agent_session=synthetic";
const viewer = { id: 8, username: "approver", scopes: ["read_api"], accessToken: "synthetic",
  accessTokenExpiresAt: "2099-01-01T00:00:00.000Z" };
const docker = (...args: string[]) => promisify(execFile)("docker", args, { timeout: 15_000 });

type Uplink = { id: number; method: "GET" | "PUT"; path: string; body?: string; signature?: string; contentType?: string };

export async function exerciseIssuePreview(store: PrismaTaskStore, taskId: string, receiver: FastifyInstance,
  authorization: string, preview: NativePlaywrightPreview) {
  const config = loadConfig({ PUBLIC_BASE_URL: origin, GITLAB_OAUTH_CLIENT_ID: "preview-client",
    GITLAB_OAUTH_CLIENT_SECRET: "synthetic", GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64") });
  const userAuth = new GitLabUserAuth(config, store);
  vi.spyOn(userAuth, "authenticate").mockImplementation(async request => request.headers.cookie === cookie ? viewer : undefined);
  const access = vi.spyOn(userAuth, "hasProjectAccess").mockResolvedValue(true);
  const app = await createEnforceServerApp({ store, config, userAuth, runner: {} as AgentRunner, queue: {} as TaskQueueAdapter,
    nativePreviewFrames: () => preview.source });
  const detail = "/api/tasks/" + taskId, image = detail + "/playwright-preview.jpg";
  const get = (url: string) => app.inject({ url, headers: { cookie, origin, "sec-fetch-site": "same-origin" } });
  const prefix = "preview-" + randomUUID(), owner = prefix + "-playwright", producer = prefix + "-manager";
  const artifacts = "/run/ci-agent-browser-artifacts", finalize = "/run/ci-agent-browser-finalize";
  const a = prefix + "-a", f = prefix + "-f";
  const mount = (name: string) => process.cwd() + "/tests/helpers/issue-preview/" + name + ":/tmp/" + name + ":ro";
  try {
    await docker("volume", "create", a);
    await docker("volume", "create", f);
    await docker("run", "--rm", ...isolated, "-v", a + ":/a", "-v", f + ":/f", "--entrypoint", "sh", manager,
      "-ec", "chown 1000:1000 /a; chown 0:1000 /f; chmod 0750 /a /f");
    await docker("run", "--name", owner, "-d", ...isolated, "--user", "1000:1000",
      "-v", a + ":" + artifacts, "-v", f + ":" + finalize + ":ro", "-v", mount("sidecar.mjs"),
      "--entrypoint", "node", chromium, "/tmp/sidecar.mjs");
    const processManager = spawn("docker", ["run", "--name", producer, "-i", ...isolated, "-v", a + ":" + artifacts + ":ro",
      "-v", f + ":" + finalize, "-v", mount("relay.mjs"), "-e", "NODE_OPTIONS=--import=/tmp/relay.mjs", manager],
    { stdio: ["pipe", "pipe", "inherit"] });
    processManager.stdin.on("error", () => {});
    const watchdog = setTimeout(() => processManager.kill(), 35_000);
    try {
      for await (const line of createInterface({ input: processManager.stdout })) {
        const message: Uplink = JSON.parse(line);
        const { id, method, path, body, signature, contentType } = message;
        expect(path === "/internal/substrate/run/input" || path.startsWith("/internal/substrate/runs/" + taskId + "/")).toBe(true);
        const payload = body ? Buffer.from(body, "base64") : undefined;
        const result = await receiver.inject({ method, url: path, payload, headers: { authorization,
          ...(contentType && { "content-type": contentType }), ...(signature && { "x-dev-agent-manager-signature": signature }) } });
        expect([200, 204]).toContain(result.statusCode);
        processManager.stdin.write(JSON.stringify({ id, status: result.statusCode, headers: result.headers,
          body: result.rawPayload.toString("base64") }) + "\n");
        if (!path.endsWith("/browser-preview") || !payload) continue;
        const sample = JSON.parse(payload.toString());
        if (sample.kind !== "frame") continue;
        const frame = await get(image);
        expect(frame.statusCode).toBe(200);
        expect(frame.rawPayload.length).toBeGreaterThan(1000);
        expect(frame.rawPayload.equals(Buffer.from(sample.jpegBase64, "base64"))).toBe(true);
        expect((await get(detail)).json()).toMatchObject({ browserPreviewStatus: "ready",
          browserPreviewUrl: "/web/tasks/" + taskId + "/playwright-preview" });
        expect((await app.inject({ url: image })).statusCode).toBe(401);
        access.mockResolvedValue(false);
        expect((await get(image)).statusCode).toBe(404);
        console.log("Verified live Chromium JPEG via Manager signature, PostgreSQL and Reporter revocation");
        return;
      }
      throw new Error("Manager ended before a verified live image");
    } finally { clearTimeout(watchdog); }
  } catch (error) {
    const logs = await docker("logs", owner).catch(() => undefined);
    if (logs?.stderr.includes("Error")) console.error(logs.stderr.slice(0, 800));
    throw error;
  } finally {
    await app.close();
    await docker("rm", "-f", producer, owner).catch(() => {});
    await docker("volume", "rm", a, f);
  }
}
