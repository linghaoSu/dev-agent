import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { connect, constants, createServer } from "node:http2";
import { setTimeout as sleep } from "node:timers/promises";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { runAxExecution } from "../../apps/server/src/runtime/ax/execution/checkpoint.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createTaskRedactor } from "../../packages/shared/src/index.ts";
import { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import {
  planAxExecution, uploadAxExecution, type AxExecution,
} from "../../packages/runner/src/ax/execution.ts";

const [phase, address, atespace, name, savedPath, expectedHead] = process.argv.slice(2);
assert(address && /^127\.0\.0\.1:[0-9]+$/.test(address));
assert(atespace && name && savedPath && /^[a-f0-9]{40}$/.test(expectedHead ?? ""));
const task = { atespace, name };
const root = "/workspace/fixed-guest-router";
const releasePath = `${root}/release-child`;
const launchedPath = `${root}/launched-once`;
const router = new AxGuestClient({ address, insecure: true });
const database = new URL(process.env.DATABASE_URL ?? "");
assert(database.protocol === "postgresql:" && database.hostname === "127.0.0.1");
const prisma = new PrismaClient({ datasources: { db: { url: database.href } } });
const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
const redactor = createTaskRedactor({ secrets: [] });
const startPath = "/ateenv.v1alpha.ProcessService/StartProcess";

async function guestFile(path: string) {
  const chunks = [];
  for await (const chunk of router.readFile(task, path)) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function waitFor<T>(read: () => Promise<T | undefined>) {
  for (let i = 0; i < 50; i++) {
    const available = await read();
    if (available !== undefined) return available;
    await sleep(100);
  }
  throw new Error("ACTOR did not publish the expected durable fixture receipt");
}

async function loseStartResponse(taskId: string, execution: AxExecution) {
  const upstream = connect(`http://${address}`);
  const proxy = createServer();
  const dropped = Promise.withResolvers<void>();
  void dropped.promise.catch(() => {});
  upstream.on("error", dropped.reject);
  const timer = setTimeout(() => dropped.reject(new Error("Timed out waiting for successful upstream Start")), 15_000);
  let requests = 0;
  proxy.on("stream", (downstream, headers) => {
    downstream.on("error", () => {});
    try {
      assert.equal(++requests, 1, "Start must be issued once");
      assert.equal(headers[":path"], startPath);
      assert.equal(headers["ate-target-actor"], `${task.atespace}/${task.name}`);
      const active = upstream.request({ ...headers, ":authority": address });
      let responseStatus: number | undefined;
      let grpcStatus: unknown;
      let bytes = 0;
      active.on("response", value => { responseStatus = value[":status"]; });
      active.on("trailers", value => { grpcStatus = value["grpc-status"]; });
      active.on("data", chunk => { bytes += chunk.length; });
      active.on("error", dropped.reject);
      active.on("end", () => {
        try {
          assert.equal(responseStatus, 200);
          assert.equal(grpcStatus, "0");
          assert(bytes > 5, "Router must return a real Guest StartProcess reply");
          // Forward the request, but make its successful reply unobservable to the caller.
          downstream.close(constants.NGHTTP2_CANCEL);
          dropped.resolve();
        } catch (error) {
          dropped.reject(error);
          downstream.close(constants.NGHTTP2_INTERNAL_ERROR);
        }
      });
      downstream.pipe(active);
    } catch (error) {
      dropped.reject(error);
      downstream.close(constants.NGHTTP2_INTERNAL_ERROR);
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const listener = proxy.address();
  assert(listener && typeof listener === "object");
  const caller = new AxGuestClient({ address: `127.0.0.1:${listener.port}`, insecure: true });
  try {
    await Promise.all([
      assert.rejects(runAxExecution({ store, guest: caller, taskId, runOwner: "owner-before", execution, redactor, timeoutMs: 45_000 })),
      dropped.promise,
    ]);
    assert.equal(requests, 1);
  } finally {
    caller.close();
    upstream.destroy();
    proxy.close();
    clearTimeout(timer);
  }
}

try {
  if (phase === "start") {
    const workspace = await waitFor(async () => {
      try { return JSON.parse(await guestFile(`${root}/state/.ci-agent/executions/router-prepare/workspace.json`)).workspacePath as string; }
      catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === 14) return;
        throw error;
      }
    });
    assert(workspace.startsWith(`${root}/`));
    const upload = planAxExecution(task, {
      executionId: "router-lost-start", workspace: root, cwd: workspace,
      command: ["node", "/fixture/lifecycle-process.mjs", releasePath, launchedPath],
    });
    const project = { id: 1, pathWithNamespace: "synthetic/project", webUrl: "https://gitlab.example/synthetic/project", defaultBranch: "main" };
    const persisted = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW", agent: "codex", project,
      mergeRequest: { iid: 1, title: "Synthetic change", sourceBranch: "fixture", targetBranch: "main",
        webUrl: `${project.webUrl}/-/merge_requests/1` },
      headSha: expectedHead, workspacePath: workspace, containerId: "", payload: { runnerRoute: "ax" },
    });
    const now = new Date();
    const claimUntil = new Date(+now + 120_000).toISOString();
    assert.equal((await store.claimProcessTask({ taskId: persisted.id, runOwner: "owner-before", claimUntil,
      now: now.toISOString(), workerPhase: "EXECUTING" }))?.runOwner, "owner-before");
    await writeFile(savedPath, JSON.stringify({ taskId: persisted.id, execution: upload.execution }), { mode: 0o600, flag: "wx" });
    await uploadAxExecution(router, upload);
    await loseStartResponse(persisted.id, upload.execution);
    const saved = await store.getTask(persisted.id);
    assert.equal(saved?.runnerExecution?.phase, "unconfirmed");
    assert.equal(saved?.runnerExecution?.processId, undefined);
    assert.deepEqual(saved?.runnerExecution?.execution, upload.execution);
    console.log(`Router acknowledged Start, downstream reply lost, attempt=${upload.execution.executionId} result=unconfirmed`);
  } else {
    assert.equal(phase, "recover");
    const saved: { taskId: string; execution: AxExecution } = JSON.parse(await readFile(savedPath, "utf8"));
    const { taskId, execution } = saved;
    const before = await store.getTask(taskId);
    assert(before?.runClaimUntil && before.runnerExecution);
    assert.deepEqual(before.runnerExecution.execution, execution);
    assert.deepEqual(execution.task, task);
    assert.equal(before.headSha, expectedHead);
    assert(before.workspacePath?.startsWith(`${root}/repositories/`));
    assert.equal(before.project.pathWithNamespace, "synthetic/project");
    const claim = { taskId, runOwner: "owner-after", workerPhase: "EXECUTING" as const,
      claimUntil: new Date(Date.parse(before.runClaimUntil) + 120_000).toISOString() };
    const justBeforeExpiry = new Date(Date.parse(before.runClaimUntil) - 1).toISOString();
    assert(!(await store.listRecoverableProcessTasks(justBeforeExpiry)).some(item => item.id === taskId));
    assert.equal(await store.claimProcessTask({ ...claim, now: justBeforeExpiry }), undefined);
    assert((await store.listRecoverableProcessTasks(before.runClaimUntil)).some(item => item.id === taskId));
    // Move the claim clock across the original lease, using the real SQL claim gate.
    assert.equal((await store.claimProcessTask({ ...claim, now: before.runClaimUntil }))?.runOwner, claim.runOwner);
    await assert.rejects(runAxExecution({ store, guest: router, taskId, runOwner: "owner-before",
      execution, resumeOnly: true, redactor, timeoutMs: 20_000 }), /worker claim is no longer valid/);

    await router.writeFile(task, releasePath, "go\n");
    await waitFor(async () => {
      try { return await guestFile(`${execution.directory}/result.json`); }
      catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === 5) return;
        throw error;
      }
    });
    const result = await runAxExecution({ store, guest: router, taskId, runOwner: claim.runOwner,
      execution, resumeOnly: true, redactor, timeoutMs: 20_000 });
    assert.equal(result, 0);
    const checkpoint = (await store.getTask(taskId))?.runnerExecution;
    assert.equal(checkpoint?.phase, "exited");
    assert.deepEqual(checkpoint.execution, execution);
    const logs = (await store.getLogs(taskId)).filter(log => log.stream === "stdout");
    assert.equal(logs.length, 1);
    const text = logs[0]!.message;
    const line = /^LIFECYCLE_RUNNING ([^\r\n]+)\r?\n$/m.exec(text);
    assert(line);
    const proof = JSON.parse(line[1]!);
    assert.equal(proof.head, expectedHead);
    assert.equal(proof.content, "original\n");
    assert.equal(await guestFile(launchedPath), String(proof.pid));
    assert.equal(checkpoint.offsets.stdout, Buffer.byteLength(text));
    console.log(`Router recovered from persisted request after caller process exit, head=${proof.head} request=${execution.requestHash} bytes=${checkpoint.offsets.stdout} exit=0 active-claim-refused=true stale-owner-fenced=true`);
  }
} finally {
  router.close();
  await prisma.$disconnect();
}
