import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCodexApiKeyCredentialDelivery, createCopilotCredentialDelivery, createCredentialDeliveryRegistry } from "../../apps/server/src/credential-delivery.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import { writeCredentialMaterial } from "../../apps/server/src/credential-storage.ts";
import { GitLabContextProvider } from "../../apps/server/src/gitlab-context.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { loadAxBackend, workerCredentialHooks } from "../../apps/server/src/startup-steps.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { defaultTaskHandlers } from "../../tests/helpers/enforce-worker.ts";
import { hostTaskBrowser } from "./hosting.mts";
import { fixtureBrowserGrants } from "./private-grants.mts";
import { watchBrowser } from "./watch.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.KUBECTL_CONTEXT, "kind-ax-data-cache");
assert.match(process.env.DATABASE_URL ?? "", /^postgresql:\/\/[^@]+@127\.0\.0\.1:[0-9]+\//u);
const root = await mkdtemp(path.join(tmpdir(), "ax-selenium-worker-"));
const database = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL! } } });
const store = new PrismaTaskStore(database as unknown as PrismaTaskStoreClient);
const hostGitLab = `http://${process.env.FIXTURE_GITLAB_ADDRESS}`;
assert.match(hostGitLab, /^http:\/\/127\.0\.0\.1:[0-9]+$/u);
const redis = process.env.FIXTURE_REDIS_ADDRESS!;
assert.match(redis, /^127\.0\.0\.1:[0-9]+$/u);
const gitlabToken = "synthetic-gitlab-key";
const client = new GitLabClient({ baseUrl: hostGitLab, token: gitlabToken });
const fixture = await fetch(`${hostGitLab}/receipt`).then(response => response.json()) as { head: string };
assert.match(fixture.head, /^[a-f0-9]{40}$/u);
const cookie = "synthetic-fixture-viewer=yes";
const initiatorCookie = "synthetic-fixture-initiator=yes";
const origin = "https://ci-agent.example.com";

async function waitFor<T>(read: () => Promise<T | undefined>, description: string, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await sleep(200);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

function failureCategory(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (/fixture-selenium-codex|ENOENT|executable|not found/iu.test(value)) return "executable-or-file";
  if (value === "Codex API Key 网关代理令牌签发失败，本次任务未启动，请稍后重试") return "codex-task-token-missing";
  if (/credential|auth|scope|凭证|授权/iu.test(value)) return "credential-or-auth";
  if (/workspace|checkout|revision|git/iu.test(value)) return "workspace";
  if (/sandbox|ready|atelet|worker pool/iu.test(value)) return "sandbox-readiness";
  if (/timeout|deadline/iu.test(value)) return "timeout";
  if (/exit|result|JSON/iu.test(value)) return "agent-exit";
  return "unclassified";
}

try {
  const credentialRoot = path.join(root, "credentials");
  const artifactRoot = path.join(root, "trusted-browser-artifacts");
  await mkdir(artifactRoot);
  const credential = await store.createCredential({ method: "apikey", agent: "codex", label: "Synthetic browser agent",
    ownerGitlabUserId: 1, ownerUsername: "fixture", storageDir: "native-fixture", verifiedOk: true,
    verifiedAt: new Date().toISOString() });
  await writeCredentialMaterial(path.join(credentialRoot, "native-fixture"), "codex", "apiKey", "fixture-native-api-key");
  await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "codex",
    targetKind: "project", targetRef: "123", boundByUserId: 1 });

  for (const [iid, expected] of [[1, "COMPLETED"], [2, "CANCELLED"]] as const) {
    const browser = await hostTaskBrowser({
      bind: process.env.FIXTURE_BROWSER_HOST!,
      grid: process.env.FIXTURE_BROWSER_GRID!,
      nodeId: process.env.FIXTURE_BROWSER_WORKER_ID!,
      noVnc: process.env.FIXTURE_BROWSER_VNC!,
      videoRoot: process.env.FIXTURE_BROWSER_VIDEO_DIR!,
      artifactRoot, db: database, readTask: id => store.getTask(id),
    });
    fixtureBrowserGrants.set(browser.remote, browser.grant);
    const config = loadConfig({
      ...process.env, GITLAB_FE_PR_TOKEN: gitlabToken,
      PUBLIC_BASE_URL: origin, CREDENTIALS_ROOT: credentialRoot, CREDENTIALS_ROOT_HOST: credentialRoot,
      TASK_CONTROL_ENABLED: "false", CODEX_EXECUTABLE: "/opt/ci-agent/fixture-selenium-codex",
      WORKSPACE_ROOT: path.join(root, "workspaces"), BROWSER_ARTIFACT_ROOT: path.join(root, "legacy-artifacts"),
      BROWSER_RECORDING_ENABLED: "1", SELENIUM_REMOTE_URL: browser.remote,
      SELENIUM_PREVIEW_URL: `${origin}/web/browser-preview/vnc.html`,
      GITLAB_OAUTH_CLIENT_ID: "preview-fixture", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-secret",
    });
    assert.equal(config.taskControl, undefined);
    const queue = createTaskQueue(`redis://${redis}/1`, { name: `selenium-worker-${iid}`, concurrency: 1 });
    const tokens = createProxyTaskTokenService(store);
    const credentialDelivery = createCopilotCredentialDelivery({ config, tokens });
    const credentialDeliveries = createCredentialDeliveryRegistry([
      credentialDelivery, createCodexApiKeyCredentialDelivery({ config, tokens }),
    ]);
    const backend = await loadAxBackend(config, store, { credentialDelivery });
    assert(backend);
    const docker = new DockerAgentRunner(async () => { throw new Error("AX Selenium fell through to Docker"); });
    const noDocker = () => { throw new Error("AX Selenium fell through to Docker"); };
    docker.executePrompt = noDocker;
    docker.executePromptInContainer = noDocker;
    docker.ensurePersistentContainer = noDocker;

    const userAuth = new GitLabUserAuth(config, store);
    const authenticate = userAuth.authenticate.bind(userAuth);
    userAuth.authenticate = async request => {
      const session = request.headers.cookie;
      if (session !== cookie && session !== initiatorCookie) return authenticate(request);
      const initiating = session === initiatorCookie;
      return {
        id: initiating ? 1 : 42,
        username: initiating ? "fixture" : "synthetic-viewer",
        scopes: initiating ? ["api", "write_repository"] : ["read_api"],
        accessToken: initiating ? "synthetic-initiator-token" : "synthetic-viewer-token",
        accessTokenExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      };
    };
    userAuth.hasProjectAccess = async (user, projectId, minimumAccessLevel) =>
      String(projectId) === "123" && minimumAccessLevel <= (user.id === 1 ? 30 : 20);

    const app = await createEnforceServerApp({
      config, store, queue, runner: docker, userAuth,
      axBrowserSessions: {
        previewStatus: async task => {
          const status = await browser.previewStatus(task);
          return status === "ready" && !browser.displayPort ? "pending" : status;
        },
        artifactDirectory: taskId => path.join(artifactRoot, taskId),
      },
    });
    try {
      const worker = createWorkerForQueue({ store, config, runner: docker, queue, axRollout: backend.worker,
        credentialDelivery, credentialDeliveries, gitlabClient: client, contextProvider: new GitLabContextProvider(client),
        workspaceProvider: new WorkspaceProvider({ gitlabUrl: hostGitLab, gitlabToken,
          gitlabUsername: config.botUsername, defaultBranch: config.defaultBranch, workspaceRoot: config.workspaceRoot }),
        taskHandlers: defaultTaskHandlers(store, config, { gitlabClient: client }),
        ...workerCredentialHooks({ store, gitlab: client, cache: createCredentialResolverCache(), config }),
      });
      queue.start(taskId => worker.processTask(taskId));
      const { task } = await store.reserveMergeRequestReviewTask({
        trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
        project: { id: 123, pathWithNamespace: "synthetic/project", defaultBranch: "main" },
        mergeRequest: { iid, title: "Synthetic browser Worker", sourceBranch: "fixture-change", targetBranch: "main" },
        triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: { object_kind: "merge_request" }, headSha: fixture.head,
      });
      assert.equal(task.status, "PENDING");
      assert.equal(savedRunnerRoute(task), undefined);
      browser.attach(task);
      const api = await app.listen({ host: "127.0.0.1", port: 0 });
      await queue.enqueue(task.id);
      let previous = "";
      const running = await waitFor(async () => {
        const current = await store.getTask(task.id);
        assert(current);
        const payload = current.payload as { runnerSandbox?: unknown } | undefined;
        const state = JSON.stringify({
          status: current.status, preparation: current.workerPhase, route: savedRunnerRoute(current),
          claim: Boolean(current.runOwner && current.runClaimUntil), sandbox: Boolean(payload?.runnerSandbox),
          workspace: Boolean(current.workspacePath), checkpoint: current.runnerExecution?.phase,
          execution: /^agent-/u.test(current.runnerExecution?.execution.executionId ?? "") ? "agent"
            : current.runnerExecution ? "preparation" : undefined,
        });
        if (previous !== state) {
          console.log(`Worker browser state ${state}`);
          previous = state;
        }
        if (current.status !== "RUNNING" && current.status !== "PENDING") {
          const logs = await store.getLogs(task.id);
          const safeProbeInput = JSON.stringify(logs);
          const stages = safeProbeInput.matchAll(/Synthetic AX Selenium stage=(environment|webdriver-start|webdriver-page|direct-grid-denial|webdriver-screenshot|viewer-release|webdriver-end|webdriver-reopen)(?=[^a-z-]|$)/gu);
          const direct = safeProbeInput.match(/Synthetic AX direct Grid outcome=(grid-response|blocked-http|blocked-transport|uncertain) status=([0-9]{1,3}) grid=(true|false)/u);
          console.error(JSON.stringify({
            terminal: current.status, phase: current.workerPhase, route: savedRunnerRoute(current),
            checkpoint: current.runnerExecution?.phase, process: Boolean(current.runnerExecution?.processId),
            exit: current.runnerExecution?.exitCode, cause: failureCategory(current.errorMessage),
            agentStage: [...stages].map(match => match[1]), browser: browser.diagnostic(),
            ...(direct ? { directGrid: { outcome: direct[1], status: Number(direct[2]), grid: direct[3] === "true" } } : {}),
          }));
          throw new Error("Task ended before its browser receipt");
        }
        return current.status === "RUNNING" && current.runnerExecution?.phase === "running" &&
          browser.receipt && browser.screenshot && browser.displayPort ? current : undefined;
      }, "real AX Worker and browser screenshot");
      assert.equal(savedRunnerRoute(running), "ax");
      const runningProcess = running.runnerExecution!;
      assert(runningProcess.processId);
      const receipt = browser.receipt!;
      assert.equal(receipt.gridSessionId, browser.screenshot!.session);
      const detail = await app.inject({ method: "GET", url: `/api/tasks/${task.id}`, headers: { cookie } });
      assert.equal(detail.statusCode, 200);
      const live = detail.json() as { browserPreviewStatus?: string; browserPreviewUrl?: string };
      assert.equal(live.browserPreviewStatus, "ready");
      assert.equal(new URL(live.browserPreviewUrl!).searchParams.get("path"), `web/browser-preview/${task.id}/websockify`);
      const viewer = await watchBrowser({ api, origin, cookie, taskId: task.id, relayPort: browser.displayPort!,
        noVnc: process.env.FIXTURE_BROWSER_VNC!, directory: root });
      try {
        if (expected === "COMPLETED") browser.openReleaseGate();
        else {
          const url = `/api/tasks/${task.id}/cancel`;
          const missingOrigin = await app.inject({ method: "POST", url, headers: { cookie: initiatorCookie } });
          assert.equal(missingOrigin.statusCode, 403);
          assert.equal(missingOrigin.json().error, "GitLab origin rejected");
          const denied = await app.inject({ method: "POST", url, headers: { cookie, origin } });
          assert.equal(denied.statusCode, 403);
          assert.equal(denied.json().error, "GitLab write authorization required");
          const stillRunning = await store.getTask(task.id);
          assert.equal(stillRunning?.status, "RUNNING");
          assert.equal(stillRunning?.runnerExecution?.processId, runningProcess.processId);
          const request = await app.inject({ method: "POST", url, headers: { cookie: initiatorCookie, origin } });
          assert.equal(request.statusCode, 200);
          assert.equal(request.json().cancelled, true);
        }
        const terminal = await waitFor(async () => {
          const current = await store.getTask(task.id);
          return current && current.status !== "RUNNING" && current.status !== "PENDING" ? current : undefined;
        }, "normal Worker terminal state");
        assert.equal(terminal.status, expected);
        if (expected === "CANCELLED") {
          const controller = new AbortController();
          const enteredFinalize = browser.pauseNextFinalize();
          const interrupted = browser.retire(controller.signal);
          void interrupted.catch(() => undefined);
          await Promise.race([enteredFinalize, sleep(8_000).then(() => { throw new Error("Terminal driver did not enter recording"); })]);
          const shutdown = new Error("synthetic retirement caller cancelled");
          controller.abort(shutdown);
          await assert.rejects(interrupted, error => error === shutdown);
          assert.equal(browser.closed, false);
          const exact = { taskId: task.id, gridSessionId: receipt.gridSessionId, displayId: receipt.displayId };
          const retained = await database.axBrowserSessionBinding.findFirst({ where: { ...exact, closedAt: null } });
          assert(retained?.retirementOwner);
          // Move only the fixture sweep claim clock. The same physical lease
          // remains reserved until the retry confirms Grid and recording.
          const expired = await database.axBrowserSessionBinding.updateMany({
            where: { ...exact, retirementOwner: retained.retirementOwner, closedAt: null },
            data: { retirementClaimUntil: new Date(0) },
          });
          assert.equal(expired.count, 1);
        }
        await browser.retire();
        assert(browser.closed);
        const leases = browser.releasedSessions;
        assert.equal(leases.length, expected === "COMPLETED" ? 2 : 1);
        assert.equal(leases[0]?.gridSessionId, receipt.gridSessionId);
        if (expected === "COMPLETED") {
          assert.notEqual(leases[1]?.gridSessionId, receipt.gridSessionId);
          assert.notEqual(leases[1]?.displayId, receipt.displayId);
          assert(browser.reopenedVideo);
          await promisify(execFile)("ffmpeg", ["-v", "error", "-xerror", "-i", browser.reopenedVideo,
            "-map", "0:v:0", "-f", "null", "-"], { timeout: 20_000 });
        }
        await viewer.closed;
        const gone = await fetch(`${process.env.FIXTURE_BROWSER_GRID}/session/${receipt.gridSessionId}/url`);
        assert.equal(gone.status, 404);
        const playback = await browser.range().assertRange(app, { cookie });
        const duration = await promisify(execFile)("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", playback.video]);
        assert(playback.videoTimeMs <= Number(duration.stdout.trim()) * 1_000 + 1_000);
        await promisify(execFile)("ffmpeg", ["-v", "error", "-xerror", "-i", playback.video, "-map", "0:v:0", "-f", "null", "-"], { timeout: 20_000 });
        console.log(JSON.stringify({ task: iid, terminal: expected, route: "ax", controlled: false,
          exactSessionClosed: true, range: playback.range, playbackDecoded: true, ordinaryReopened: expected === "COMPLETED", abortedRetirementRetried: expected === "CANCELLED", pngSha256: playback.pngSha256 }));
      } finally {
        await viewer.stop();
      }
    } finally {
      fixtureBrowserGrants.delete(browser.remote);
      await browser.close();
      await queue.close();
      await app.close();
      await backend.close();
    }
  }
} finally {
  await database.$disconnect();
  await rm(root, { recursive: true, force: true });
}
