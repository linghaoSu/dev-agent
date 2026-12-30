// Live Worker and database. Only the GitLab, login, OAuth and model endpoints plus the CLI are fixtures.
import Fastify from "fastify";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { createCodexNativeOAuthCredentialDelivery, createCredentialDeliveryRegistry } from "../apps/server/src/credential-delivery.ts";
import { registerCodexApiKeyGateway, registerSubstrateCodexGateway, SUBSTRATE_CODEX_GATEWAY_BASE_PATH } from "../apps/server/src/http/gateway-proxy.ts";
import { usageTaskRef, type ModelRequestReceipt } from "../apps/server/src/model-request.ts";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { mergeProviderResolvedPayload } from "../apps/server/src/provider-config.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { PrismaActorRunStore } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import { createSubstrateActorReaper } from "../apps/server/src/runtime/substrate/actor-reaper.ts";
import { SubstrateReviewDispatcher } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import { registerSubstrateReviewIntake } from "../apps/server/src/runtime/substrate/review-intake.ts";
import { authorizeSubstrateCodexModel } from "../apps/server/src/runtime/substrate/review-model-binding.ts";
import { SubstrateReviewReceipts } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { writeReviewModelUsage } from "../apps/server/src/runtime/substrate/review-usage.ts";
import { createLocalDockerControlledDriver } from "../apps/server/src/task-control-runtime.ts";
import { actorVerifier, createUsageTemplate } from "../fixtures/metering/worker-actor.mts";
import { DockerAgentRunner } from "../packages/runner/src/docker-runner.ts";
import { responseStream } from "./helpers/codex-responses-fixture.mjs";
import { credentialsApp } from "./helpers/credentials-api.ts";
import { enforceWorkerDeps, ownCredentialSetup } from "./helpers/enforce-fixture.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase } from "./helpers/test-database.ts";

const model = "gpt-5.4", port = 8067;
const review = { changeSummary: "Synthetic review complete", comments: [] };
const day = () => new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
const backend = process.env.METER_WORKER;
type Seen = { pid: number; outputs: (number | null)[]; retried?: boolean };

function syntheticModel() {
  const frame = (status: string, output: number | null) => "data: " + JSON.stringify({
    type: "response." + status, response: { id: "resp_" + status, status, model,
      usage: output === null ? null : { input_tokens: 8, output_tokens: output } },
  }) + "\n\n";
  const delta = 'data: {"type":"response.output_text.delta","delta":"partial-answer"}\n\n';
  const replies = [frame("in_progress", 1) + frame("in_progress", 3).repeat(2) + delta,
    frame("in_progress", null) + delta, frame("failed", 4).repeat(2),
    responseStream(JSON.stringify(review), model), frame("incomplete", null)];
  let cancelled = 0, attempts = 0;
  return {
    stats: () => ({ cancelled, attempts }),
    fetch: async () => {
      attempts++;
      const body = replies.shift();
      if (!body) throw Error("Unexpected upstream request");
      const bytes = new TextEncoder().encode(body);
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 37) controller.enqueue(bytes.slice(i, i + 37));
          if (!body.endsWith(delta)) controller.close();
        },
        cancel() { cancelled++; },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  };
}

function dockerClientAlive(id: string, pid: number) {
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
  if (docker("ps", "-q", "--no-trunc", "--filter", "id=" + id) !== id) return false;
  return docker("exec", id, "sh", "-c", 'if test -r /proc/$1/cmdline; then cat /proc/$1/cmdline; fi', "sh", String(pid))
    .split("\0").includes("/fixture/worker-client.mjs");
}

it.runIf(backend)("traces real Worker cancellations and retries to a shared credential on " + backend, async () => {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(["docker", "substrate"]).toContain(backend);
  const native = backend === "substrate";
  const { RUNNER_TEMP: root, PROOF_HEAD_SHA: headSha, PROOF_BASE_SHA: baseSha, PROOF_IMAGE: image, USAGE_HOST: host } = process.env;
  expect(image).toMatch(/^sha256:[a-f0-9]{64}$/);
  if (!root || !headSha || !baseSha || !host || !image) throw Error("Missing Worker fixture");
  const url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "worker_meter");
  await resetPrismaDatabase(url);
  const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
  const { PrismaClient } = await import(modulePath);
  const options = { datasources: { db: { url } } };
  const db = new PrismaClient(options), observer = new PrismaClient(options);
  const store = new PrismaTaskStore(db), reader = new PrismaTaskStore(observer);
  const runner = new DockerAgentRunner(undefined, createLocalDockerControlledDriver("/var/run/docker.sock"));
  const tokens = createProxyTaskTokenService(store);
  const owner = await credentialsApp({ store: reader, projectAccess: () => 40, runner, proxyTaskTokens: tokens });
  const get = async (url: string, status = 200) => {
    const response = await owner.app.inject({ url, headers: owner.headers });
    expect(response.statusCode).toBe(status);
    return response.json();
  };
  const gateway = Fastify(), upstream = syntheticModel();
  const project = { id: 17, pathWithNamespace: "example/project", defaultBranch: "main", webUrl: "https://gitlab.example/example/project" };
  const credentialsRoot = root + "/auth";
  const runs = new PrismaActorRunStore(db);
  const receipts = new SubstrateReviewReceipts(db);
  const from = day();
  try {
    const { id: credentialId, label } = await store.createCredential({
      agent: "codex", method: "oauth", label: "shared", ownerGitlabUserId: 7, ownerUsername: "alice",
    });
    await mkdir(credentialsRoot + "/" + credentialId, { recursive: true });
    await store.createCredentialBinding({ targetKind: "project", targetRef: String(project.id), credentialId,
      runnerAgent: "codex", boundByUserId: 7 });
    await store.upsertRunPreference({ scopeKind: "system" }, { perAgent: { codex: { model } } });
    const credential = { credentialId, label, ownerUsername: "alice", source: "project" } as const;
    const common = {
      modelUpstream: upstream,
      recordModelRequest: (receipt: ModelRequestReceipt) => store.recordModelRequest(receipt),
    };
    const authorization = { bearer: "synthetic-upstream" };
    const verified = new Set<string>();
    if (native) {
      const verify = await actorVerifier();
      registerSubstrateReviewIntake(gateway, receipts, verify);
      await registerSubstrateCodexGateway(gateway, { ...common, authorize: authorizeSubstrateCodexModel({
        project, store, receipts, verify: async token => {
          const actor = await verify(token);
          if (actor) verified.add(actor.uid);
          return actor;
        },
        getAuthorization: async () => authorization,
        recordUsage: (binding, usage) => writeReviewModelUsage(db, { ...binding, project: binding.project ?? project }, usage),
      }) });
    } else {
      await registerCodexApiKeyGateway(gateway, { ...common, store, config: { credentialsRoot }, taskTokens: tokens,
        getNativeCodexOAuth: async () => authorization });
    }
    let seen: Seen | undefined, resume: (() => void) | undefined;
    gateway.post<{ Body: Seen }>("/fixture/seen", async req => {
      seen = req.body;
      await new Promise<void>(resolve => { resume = resolve; });
      return { ok: true };
    });
    const callback = await gateway.listen({ host, port });
    const config = ownCredentialSetup(loadConfig({
      GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture", GITLAB_FE_PR_TOKEN_NAME: "fixture-bot",
      PUBLIC_BASE_URL: callback, RUNNER_IMAGE: image, RUNNER_DOCKER_NETWORK: native ? "none" : "review-proof",
      CODEGRAPH_INIT_ENABLED: "0", CODEGRAPH_INSTALL_ENABLED: "0", REVIEW_VIEW_ENABLED: "0", REVIEW_VIEW_HOVER_ENABLED: "0",
      CODEX_EXECUTABLE: "/fixture/worker-client.mjs", WORKSPACE_ROOT: root + "/workspaces",
      CREDENTIALS_ROOT: credentialsRoot, CREDENTIALS_ROOT_HOST: credentialsRoot, AGENT_AUTH_MANAGER_USERS: "alice",
    }));
    const ledger = () => reader.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z", { credentialId });
    const tasks = [];
    for (const mode of ["cancel", "unknown", "retry"] as const) {
      const retry = mode === "retry";
      const actor = retry ? { gitlabUserId: 9, username: "carol" } : { gitlabUserId: 8, username: "bob" };
      const cookie = await owner.signInAs({ id: actor.gitlabUserId, username: actor.username });
      const mergeRequest = { iid: 8 + tasks.length, sourceBranch: "feature", targetBranch: "main", title: "Fixture review" };
      const { task: reserved } = await store.reserveMergeRequestReviewTask({
        trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
        project, mergeRequest, headSha, generation: 1, triggerActor: actor,
        payload: mergeProviderResolvedPayload({ object_kind: "note" },
          { provider: "custom", gateway: "codex-native-oauth" }, { model, credential }),
      });
      if (!reserved) throw Error("Review reservation missing");
      const taskId = reserved.id, task = await reader.getTask(taskId);
      if (task?.status !== "PENDING") throw Error("Expected PENDING review");
      const taskRef = usageTaskRef(task), detailUrl = "/api/tasks/" + taskId;
      const usageUrl = "/api/token-usage/tasks/" + taskRef + "?taskId=" + taskId;
      expect((await get(usageUrl)).requestCount).toBeNull();
      const gitlab = {
        getProject: async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: "main" }),
        getMergeRequest: async () => ({
          state: "opened", iid: mergeRequest.iid, project_id: project.id, source_project_id: project.id, target_project_id: project.id,
          source_branch: "feature", target_branch: "main", sha: headSha,
          diff_refs: { base_sha: baseSha, start_sha: baseSha, head_sha: headSha },
        }),
        createDraftMergeRequest: async () => { throw Error("Unexpected write"); },
      };
      const guest = native ? await createUsageTemplate("usage.ate-project-tools.svc.cluster.local", port,
        SUBSTRATE_CODEX_GATEWAY_BASE_PATH + "/responses", model, runs, taskId) : undefined;
      const worker = await createEnforceWorker(store, config, runner, undefined, {
        ...enforceWorkerDeps(store, config), gitlabClient: gitlab,
        credentialDeliveries: createCredentialDeliveryRegistry([createCodexNativeOAuthCredentialDelivery({ config, tokens })]),
        substrateReview: guest && new SubstrateReviewDispatcher({
          project, modelProvider: "codex-native-oauth", gitlabOrigin: config.gitlabUrl, gitlab,
          runs, receipts, actors: guest.actors, plan: async () => guest.plan,
        }),
        workspaceProvider: {
          async prepareMergeRequest() {
            if (native) throw Error("Unexpected Docker fallback");
            const workspacePath = config.workspaceRoot + "/" + taskId;
            execFileSync("git", ["clone", "-q", "-b", "feature", "fixtures/metering/review.bundle", workspacePath]);
            return { headSha, workspacePath };
          },
          prepareIssue: async () => { throw Error("Unexpected Issue"); },
          isWorkspaceDirty: async () => false, discardIssueWorkspace: async () => {},
        },
      });
      seen = undefined;
      verified.clear();
      let container: string | undefined;
      try {
        console.log(backend, mode, "dispatching", taskId);
        let finished = false;
        const processing = worker.processTask(taskId).finally(() => { finished = true; });
        await vi.waitFor(() => expect(Boolean(seen || finished)).toBe(true), { timeout: native ? 165_000 : 45_000, interval: 250 });
        const running = await reader.getTask(taskId);
        if (running?.status !== "RUNNING" || !running.runOwner || running.workerPhase !== "EXECUTING") {
          const errors = (await reader.getLogs(taskId)).filter(log => log.stream === "stderr").slice(-6)
            .map(log => log.message.replace(/[A-Za-z0-9._-]{25,}/g, "[id]").slice(0, 190));
          console.log("Worker ended early", running?.status, running?.workerPhase, upstream.stats(), running?.errorMessage?.slice(0, 160), errors);
          throw Error("No live Worker execution");
        }
        const frame = seen as Seen | undefined;
        if (!frame) throw Error("Client did not reach the model");
        expect(frame).toMatchObject({ headSha, baseSha, outputs: retry ? [4, 4, 5, null] : mode === "cancel" ? [1, 3, 3] : [null] });
        const active = await guest?.runningActor();
        if (active) {
          expect(active).toMatchObject({ taskId, runId: taskId, targetSha: headSha });
          expect([...verified]).toEqual([active.progress.actorUid]);
        } else {
          const launch = await runner.containerLaunch(running.containerId!);
          expect(launch).toMatchObject({ imageId: image, running: true });
          container = launch!.containerId!;
          expect(dockerClientAlive(container, frame.pid)).toBe(true);
        }
        console.log(backend, mode, "EXECUTING", frame.outputs, upstream.stats());
        resume!();
        if (!retry) {
          const prior = tasks.length;
          expect(upstream.stats()).toEqual({ cancelled: prior, attempts: prior + 1 });
          const cancel = await owner.app.inject({ method: "POST", url: detailUrl + "/cancel", headers: { ...owner.headers, cookie } });
          expect(cancel.statusCode).toBe(200);
          expect(cancel.json()).toMatchObject({ cancelled: true });
          expect(await reader.listAuditEvents({ taskId, actions: ["cancel"] })).toMatchObject([
            { actor, result: "cancelled", source: "console" },
          ]);
          if (guest && active) {
            // Advance the real terminal-task sweep before fixture teardown, without waiting for the minute timer.
            const reaper = createSubstrateActorReaper(db, guest.actors, guest.plan.atespace, () => console.log("Retrying cleanup"));
            try {
              await vi.waitFor(async () => {
                await reaper.reap();
                expect((await runs.get(taskId))?.progress.state).toBe("released");
                expect(await guest.control.getActor(active.actor)).toBeFalsy();
              }, { timeout: 60_000, interval: 500 });
            } finally { await reaper.close(); }
          } else {
            await vi.waitFor(() => expect(dockerClientAlive(container!, frame.pid)).toBe(false), { timeout: 15_000, interval: 350 });
          }
          await vi.waitFor(() => expect(upstream.stats().cancelled).toBe(prior + 1), { timeout: 10_000 });
          console.log(backend, mode, "execution stopped before fixture cleanup");
        } else {
          expect(frame.retried).toBe(true);
        }
        await processing;
        const status = retry ? "COMPLETED" : "CANCELLED";
        const saved = await reader.getTask(taskId);
        expect(saved?.status, saved?.errorMessage).toBe(status);
        if (!retry) expect(saved?.runOwner).toBeUndefined();
        if (native && retry) expect(await receipts.result(taskId, taskId)).toEqual({ status: "completed", targetSha: headSha, review });
        await vi.waitFor(async () => expect((await get(usageUrl)).requestCount).toBe(retry ? 3 : 1), { timeout: 5_000 });
        const detail = await get(detailUrl);
        const records = await reader.listAuditEvents({ taskId, actions: ["execution_receipt"] });
        if (retry) {
          expect(records).toMatchObject([{ source: "system", result: backend, detail: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
          expect((await get(detailUrl + "?expectedBackend=" + backend)).task.execution).toEqual({ backend, runId: records[0].detail });
        } else {
          expect(records).toHaveLength(0);
          expect(detail.task.execution.backend).toBe("unknown");
          await get(detailUrl + "?expectedBackend=" + backend, 409);
        }
        const summary = await get(usageUrl);
        expect(summary).toMatchObject({ taskRef, status, retryCount: 0, backend: retry ? backend : "unknown",
          resources: { queueSlotHeld: false, runnerReceipt: retry ? "observed" : "unconfirmed" } });
        const outcomes = summary.requests.map((row: { gateway: string; outcome: string; totalTokens: number | null }) => {
          expect(row.gateway).toBe(native ? "substrate_actor" : "task_token");
          return [row.outcome, row.totalTokens];
        }).sort();
        expect(outcomes).toEqual(retry ? [["processed", 12], ["processed", 15], ["usage_missing", null]]
          : mode === "cancel" ? [["processed", 11]] : [["usage_missing", null]]);
        const totalTokens = retry ? 27 : mode === "cancel" ? 11 : null;
        if (totalTokens === null) expect(detail.tokenUsage.samples).toEqual([]);
        else expect(detail.tokenUsage.total.totalTokens).toBe(totalTokens);
        tasks.push({ taskId, taskRef, actor, mode, status, totalTokens, outcomes, outputs: frame.outputs,
          execution: detail.task.execution, workerPhase: running.workerPhase, gatewayRetries: summary.retryCount,
          live: native ? "PG run + verified Actor UID + gVisor worker Pod" : "image ID + container + client PID",
          cancellation: retry ? null : { console: true, stoppedBeforeTeardown: native ? "Actor absent and run released" : "process exited" } });
      } finally {
        resume?.();
        await worker.shutdown(15_000);
        await guest?.close();
        if (container) await runner.stopPersistentContainer(container);
      }
    }
    expect(upstream.stats()).toEqual({ cancelled: 2, attempts: 5 });
    const events = await ledger();
    expect(events.map(row => row.totalTokens).sort()).toEqual([11, 12, 15]);
    const range = "from=" + from + "&to=" + day();
    const report = await get("/api/credentials/" + credentialId + "/usage?" + range);
    const { period, topTasks } = await get("/api/token-usage?projectId=" + project.id + "&" + range);
    expect(report).toMatchObject({ totalTokens: 38, unallocatedTaskCount: 0 });
    expect(report.tasks).toHaveLength(2);
    expect(topTasks).toHaveLength(2);
    expect(period.total).toMatchObject({ inputTokens: 26, outputTokens: 12, totalTokens: 38 });
    expect(period.breakdowns.actor).toMatchObject([{ key: "carol", totalTokens: 27 }, { key: "bob", totalTokens: 11 }]);
    for (const { taskId, taskRef, actor, totalTokens } of tasks) {
      const rows = events.filter(row => row.taskId === taskId);
      if (totalTokens === null) {
        expect(rows).toEqual([]);
        expect(report.tasks).not.toContainEqual(expect.objectContaining({ taskId }));
        continue;
      }
      expect(rows.every(row => row.credentialId === credentialId && row.usageActorGitlabUserId === actor.gitlabUserId)).toBe(true);
      expect(rows.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(totalTokens);
      expect(report.tasks).toContainEqual(expect.objectContaining({ taskId, actorGitlabUserId: actor.gitlabUserId,
        actorUsername: actor.username, projectPath: project.pathWithNamespace, retained: true, totalTokens }));
      expect(topTasks).toContainEqual(expect.objectContaining({ taskId, taskRef, totalTokens }));
    }
    const evidence = { sha: process.env.GITHUB_SHA, run: process.env.GITHUB_RUN_ID, backend, headSha, baseSha,
      worker: true, postgres: true, entry: "Worker.processTask", simulated: ["GitLab", "OAuth", "model", "CLI", "queue", "sessions"],
      tasks, upstream: upstream.stats(), clientRetries: 1, ledger: events.map(row => row.totalTokens),
      credential: { id: credentialId, totalTokens: report.totalTokens, tasks: report.tasks, unallocated: report.unallocatedTaskCount },
      project: { total: period.total, actors: period.breakdowns.actor,
        topTasks: topTasks.map(({ taskId, taskRef, totalTokens }: { taskId: string; taskRef: string; totalTokens: number }) =>
          ({ taskId, taskRef, totalTokens })) } };
    console.log("Worker metering", JSON.stringify(evidence));
    await writeFile(root + "/meter-" + backend + ".json", JSON.stringify(evidence, null, 2));
  } finally {
    await Promise.all([gateway.close(), owner.cleanup()]);
    await Promise.all([db.$disconnect(), observer.$disconnect()]);
    vi.unstubAllGlobals();
  }
}, 590_000);
