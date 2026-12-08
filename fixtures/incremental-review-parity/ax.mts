import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { Task } from "@ci-agent/shared";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { claimAxSandboxIdleSuspend, readAxMrAgentResult, releaseAxSandboxIdleSuspend } from "../../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { taskAxSandboxRef } from "../../apps/server/src/runtime/ax/task/sandbox.ts";
import { retireTaskAxSandbox } from "../../apps/server/src/runtime/ax/task/retention.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { databaseClock, PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { loadAxBackend } from "../../apps/server/src/startup-steps.ts";
import { readAxPrivateSourceFile } from "../../apps/server/src/runtime/ax/credentials/ax-credential-files.ts";
import { parseSocksProxy } from "../../docker/ax-socks-proxy.mjs";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";
import { enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";
import { prepareStockCursorReview } from "./cursor.mts";
import { driveIncrementalReview } from "./drive.mts";
import { startIncrementalGitLab } from "./gitlab.mts";
import { stageStockOpenCodeAuth, startStockOpenCodeUpstream } from "./opencode.mts";
import { seedIncrementalReviewHistory } from "./scenario.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const cancelLostStart = process.argv[2] === "cancel-lost-start";
const codegraph = process.argv[2] === "codegraph";
const opencode = process.argv[2] === "opencode";
const cursor = process.argv[2] === "cursor";
const scenario = cancelLostStart || codegraph || opencode || cursor ? "indexed" : process.argv[2];
assert(scenario === "indexed" || scenario === "missing-head");
const { RUNNER_TEMP: runnerTemp, AX_ISSUE_PLAN_HOST: host, DATABASE_URL: databaseUrl, AX_RUNNER_IMAGE: image,
  AX_SUBSTRATE_ADDRESS: address, AX_SUBSTRATE_CA_FILE: caFile, AX_SUBSTRATE_TOKEN_FILE: tokenFile,
  AX_SUBSTRATE_AUTHORITY: authority } = process.env;
assert(runnerTemp && host && databaseUrl && new URL(databaseUrl).hostname === "127.0.0.1");
assert(image && /^localhost:5001\/ax-controlled-rollout-native@sha256:[a-f0-9]{64}$/.test(image));
assert(address && /^127[.]0[.]0[.]1:[0-9]+$/.test(address) && caFile && tokenFile && authority);
const root = await mkdtemp(join(runnerTemp, "ax-incremental-review-"));
const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
const substrate = new AxSubstrateReadClient({ address, caFile, tokenFile, authority });
let gitlab: Awaited<ReturnType<typeof startIncrementalGitLab>> | undefined;
let upstream: Awaited<ReturnType<typeof startStockOpenCodeUpstream>> | undefined;
let backend: Awaited<ReturnType<typeof loadAxBackend>>;
try {
  const source = join(root, "source");
  const credentials = join(root, "credentials");
  const codexAuth = join(credentials, enforceCredentialId("codex"));
  await mkdir(source);
  await mkdir(codexAuth, { recursive: true, mode: 0o700 });
  await writeFile(join(codexAuth, "auth.json"), "{}", { mode: 0o600 });
  const projectId = cursor ? 709 : opencode ? 707 : codegraph ? 706 : cancelLostStart ? 705 : scenario === "indexed" ? 703 : 704;
  const iid = cursor ? 7 : opencode ? 5 : codegraph ? 4 : 3;
  if (cursor) {
    const file = process.env.AX_SOCKS_PROXY_FILE;
    assert(file && !process.env.AX_HTTP_PROXY, "AX Cursor requires the operator's approved SOCKS relay");
    const proxy = await readAxPrivateSourceFile(dirname(file), basename(file), 4096);
    assert(proxy && parseSocksProxy(proxy.toString("utf8").trim()).hostname === host,
      "The approved relay must use the existing Kind gateway address");
  }
  const cursorReview = cursor ? await prepareStockCursorReview({
    image, source, credentials, store, projectId, model: process.argv[3], credentialFile: process.argv[4],
  }) : undefined;
  const history = await seedIncrementalReviewHistory(source, { unindexedCaller: scenario === "missing-head" });
  if (opencode) {
    await stageStockOpenCodeAuth(credentials);
    upstream = await startStockOpenCodeUpstream(host, history.h1);
  }
  gitlab = await startIncrementalGitLab({ root: join(root, "gitlab"), source, history, projectId, iid, host,
    captureFindings: opencode || cursor, reviewFocus: cursorReview?.reviewFocus });
  const config = loadConfig({
    ...process.env,
    GITLAB_URL: gitlab.origin, GITLAB_FE_PR_TOKEN: gitlab.botToken, GITLAB_FE_PR_TOKEN_NAME: gitlab.reviewer.username,
    GITLAB_WEBHOOK_SECRET: "synthetic-incremental-webhook", PUBLIC_BASE_URL: "https://dev-agent.example",
    GITLAB_OAUTH_CLIENT_ID: "fixture-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-client-secret",
    REDIS_URL: "", RUNNER_BACKEND: "ax", RUNNER_AX_PROJECTS: "", RUNNER_IMAGE: image,
    DEFAULT_AGENT: cursor ? "cursor" : opencode ? "opencode" : "codex", TASK_CONTROL_ENABLED: "false",
    CODEX_EXECUTABLE: codegraph ? "/opt/fixture/codegraph-codex.mjs" :
      cancelLostStart ? "/opt/fixture/incremental-cancel-codex" : "/opt/fixture/incremental-codex",
    WORKSPACE_ROOT: join(root, "workspaces"), CREDENTIALS_ROOT: credentials, CREDENTIALS_ROOT_HOST: credentials,
    CODEGRAPH_INIT_ENABLED: codegraph ? "1" : "0", CODEGRAPH_INSTALL_ENABLED: codegraph ? "1" : "0",
    BROWSER_ARTIFACT_ROOT: "", REVIEW_VIEW_ENABLED: "1",
    REVIEW_VIEW_HOVER_ROOT: join(root, "review-view"), REVIEW_VIEW_HOVER_ENABLED: "1", REVIEW_VIEW_CODE_INDEX_ENABLED: "1",
    REVIEW_VIEW_CODE_INDEX_TIMEOUT_MS: "30000", REVIEW_INCREMENTAL_ENABLED: "1",
  });
  const credentialDelivery = createCopilotCredentialDelivery({ config, tokens: createProxyTaskTokenService(store) });
  backend = await loadAxBackend(config, store, { credentialDelivery });
  assert(backend?.runner && backend.worker && !backend.worker.controlled);
  const ax = backend.worker;
  const signal = AbortSignal.timeout(240_000);

  async function suspendCompletedReview(task: Task, releaseSignal = signal) {
    const ref = taskAxSandboxRef(task);
    const before = await substrate.getActor(ref, releaseSignal);
    if (!before?.status.workerAssignment?.workerPodUid) return;
    assert(before.metadata.uid && task.runnerExecution?.phase === "exited");
    for (;;) {
      releaseSignal.throwIfAborted();
      const claim = await claimAxSandboxIdleSuspend(ax.db, task.id, await databaseClock(ax.db));
      if (!claim) {
        await delay(250, undefined, { signal: releaseSignal });
        continue;
      }
      try {
        assert.deepEqual(taskAxSandboxRef(claim.task), ref);
        assert.equal((await substrate.getActor(ref, releaseSignal))?.metadata.uid, before.metadata.uid);
        const suspended = await ax.client.suspendTask(ref, { timeoutMs: 30_000, signal: releaseSignal });
        assert.equal(suspended.status?.phase, "Suspended");
      } finally {
        await releaseAxSandboxIdleSuspend(ax.db, claim);
      }
      const retired = await substrate.getActor(ref, releaseSignal);
      assert.equal(retired?.metadata.uid, before.metadata.uid);
      assert(!retired?.status.workerAssignment?.workerPodUid);
      console.log(`AX released the exact completed ${task.trigger} Actor before starting another review`);
      return;
    }
  }

  async function observe(task: Task, expected: { updated: boolean; from: string | null; directCaller: boolean },
    recoveredExecution?: NonNullable<Task["runnerExecution"]>["execution"]) {
    assert.equal(savedRunnerRoute(task), "ax");
    assert.equal(task.trigger, expected.updated ? "MR_UPDATED_REVIEW" : "SLASH_REVIEW");
    assert.equal(task.headSha, expected.updated ? history.h2 : history.h1);
    const ref = taskAxSandboxRef(task);
    const before = await substrate.getActor(ref, signal);
    assert(before?.metadata.uid && before.status.workerAssignment?.workerPodUid);
    const template = await substrate.getActorTemplate(before.actorTemplate, signal);
    assert(template && template.metadata.uid === before.status.currentActorTemplateUid);
    assert.equal(template.sandboxConfig.configName, "gvisor-default");
    assert(template.containers.some(container => container.image === image));
    const saved = (task.payload as { axNativeResult?: Parameters<typeof readAxMrAgentResult>[0] } | undefined)?.axNativeResult;
    const execution = readAxMrAgentResult(saved ?? null);
    assert(execution && execution.exitCode === 0);
    assert.deepEqual(execution.execution.task, ref);
    if (recoveredExecution) assert.deepEqual(execution.execution, recoveredExecution);
    if (!codegraph && !opencode && !cursor) {
      const chunks: Buffer[] = [];
      for await (const chunk of ax.guest.readFile(ref, "/workspace/incremental-review-receipts", signal)) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf8")), { head: task.headSha, ...expected });
    }
    assert.equal(await ax.db.axCredentialReservation.count({ where: { taskId: task.id } }), 0);

    // The updated review is still the source of an automatically queued view.
    // Keep that Actor available until the comparison and MR close have run.
    if (!expected.updated) await suspendCompletedReview(task);
  }

  const reviewed = await driveIncrementalReview({
    config, store, gitlabFixture: gitlab, history, scenario, signal, cancelLostStart,
    ...(codegraph ? { codegraph: true as const } : {}),
    ...(upstream ? { opencode: upstream } : {}),
    ...(cursorReview ? { assertStockCursorReview: cursorReview.assertStockCursorReview } : {}),
    runtime: { kind: "ax", runner: backend.runner, ax },
    suspendCompletedReview,
    assertFirstRun: (task, recoveredExecution) => observe(task, { updated: false, from: null, directCaller: false }, recoveredExecution),
    async assertObservedRun(task, expected) {
      assert.equal(expected.narrowed, scenario === "indexed");
      assert.equal(expected.affectedPath, history.caller);
      await observe(task, { updated: true, from: expected.narrowed ? history.h1 : null, directCaller: expected.narrowed });
    },
  });
  if (!cancelLostStart) {
    if (scenario === "indexed") {
      // The cancellation rehearsal follows in the same disposable pool.
      const ref = taskAxSandboxRef(reviewed);
      const cleanup = AbortSignal.timeout(30_000);
      if (opencode || cursor) {
        assert(await retireTaskAxSandbox(ax.db, ax.client, reviewed.id, await databaseClock(ax.db)));
        assert.equal(await ax.client.getTask(ref), undefined);
      } else {
        await ax.client.deleteTask(ref, cleanup);
      }
      while (await substrate.getActor(ref, cleanup)) await delay(250, undefined, { signal: cleanup });
    }
    console.log(cursor ? "Ordinary AX Cursor review verified the pinned checkout, inline GitLab writeback and Actor retirement"
      : opencode ? "Ordinary AX OpenCode review verified the pinned checkout, inline GitLab writeback and Actor retirement"
      : codegraph ? "Ordinary AX review verified the indexed caller, GitLab writeback and Actor retirement"
      : `AX incremental review verified ${scenario}, exact revisions, caller scope and GitLab writeback`);
  }
} finally {
  try { await backend?.close(); }
  finally {
    substrate.close();
    await Promise.all([gitlab?.close(), upstream?.close(), db.$disconnect(), rm(root, { recursive: true, force: true })]);
  }
}
