// Same signed requests, real queue and disposable guests on both routes. GitLab and Feishu never leave this process.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createFeishuTaskDelivery } from "../../apps/server/src/feishu-task-cards.ts";
import { cancelTaskIfActive } from "../../apps/server/src/http/task-enqueue.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { isPinnedSubstrateReview } from "../../apps/server/src/runner-route.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { ENFORCE_FIXTURE_OWNER } from "../../tests/helpers/enforce-fixture.ts";
import { mockFeishu } from "./feishu.mts";
import { sandboxes } from "./sandboxes.mts";
import { createWorkload, questionReaders } from "./workload.ts";

const { RUNNER_TEMP: root, REDIS_URL: redisUrl, CAPACITY_IMAGE: image } = process.env;
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert(root && redisUrl && image);
assert.equal(process.env.KUBECONFIG, root + "/project-tools.kubeconfig");
assert.match(process.env.DATABASE_URL ?? "", /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:\d+\/capacity_fixture$/);
assert.match(redisUrl, /^redis:\/\/127\.0\.0\.1:\d+$/);
const backend = process.argv[2];
assert(backend === "docker" || backend === "substrate");
const native = backend === "substrate", base = "https://console.example.invalid", head = "a".repeat(40);
const db = new PrismaClient(), reader = new PrismaClient();
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
const readStore = new PrismaTaskStore(reader as unknown as PrismaTaskStoreClient);
const Redis = createRequire(new URL("../../apps/server/package.json", import.meta.url))("ioredis");
const redis = new Redis(redisUrl), secondRedis = new Redis(redisUrl);
const pool = await sandboxes(backend, db, image);
const mock = mockFeishu(base);
const bound = new Map([[7, "ou_fixture_7"], [8, "ou_fixture_8"]]);
const lookupIds = new Set<number>();
const feishu = {
  publicBaseUrl: base, redis, request: mock.request, tenantAccessToken: async () => "synthetic",
  async verifiedOpenId(id: number, projectId: number) {
    assert.equal(projectId, 11);
    lookupIds.add(id);
    return bound.get(id);
  },
};
const deliver = createFeishuTaskDelivery(store, feishu);
const replay = createFeishuTaskDelivery(readStore, { ...feishu, redis: secondRedis });
const guests: { taskId: string; uid: string; rounds: number; removed: boolean }[] = [];
const outcomes = new Map<string, string>();
const faults: unknown[] = [];
const until = async (why: string, ready: () => boolean) => {
  const deadline = AbortSignal.timeout(150_000);
  while (!ready()) {
    if (mock.mistakes.length || faults.length) throw mock.mistakes[0] ?? faults[0];
    if (deadline.aborted) throw Error(backend + " timed out at " + why);
    await sleep(50);
  }
};
const hasPhase = (id: string, phase: string) => [7, 8].every(user => mock.lookup(id, user)?.phases.at(-1) === phase);
const reporter = new GitLabReporter({
  createIssueNote: async () => { throw Error("Unexpected Issue write"); },
  createMergeRequestNote: async () => ({ id: 100 }), updateMergeRequestNote: async () => {},
}, base);
const firstIid = native ? 84000 : 83000;
const secret = randomUUID();
const originalFetch = globalThis.fetch;
const { queue, worker } = await createWorkload(store, root, head, backend, false, async (id, route) => {
  const outcome = outcomes.get(id);
  assert(outcome && route === backend && !guests.some(item => item.taskId === id));
  const guest = await pool.open(id, "review", head);
  const receipt = { taskId: id, uid: guest.uid, rounds: 0, removed: false };
  guests.push(receipt);
  try {
    await until("running cards", () => hasPhase(id, "running"));
    assert.equal((await readStore.getTask(id))?.status, "RUNNING");
    await checkSite(id, "running");
    if (outcome === "cancelled") {
      assert(await cancelTaskIfActive(id, store, "Synthetic cancellation", queue));
      await sleep(150);
    }
    const result = await guest.read(outcome === "cancelled");
    receipt.rounds = result.rounds;
    if (outcome === "failed") throw Error("Synthetic failure after guest execution");
    return result.output;
  } finally {
    await guest.remove();
    receipt.removed = true;
  }
}, questionReaders(firstIid, head), reporter, { name: "personal-" + randomUUID(), redisUrl, privateQuestions: undefined });

const server = (readOnly: boolean) => createEnforceServerApp({
  config: loadConfig({ GITLAB_WEBHOOK_SECRET: secret, GITLAB_URL: "https://gitlab.example.invalid",
    PUBLIC_BASE_URL: base, DEFAULT_AGENT: "codex", WORKSPACE_ROOT: root + "/checkouts", CODEGRAPH_INIT_ENABLED: "0" }),
  store: readOnly ? readStore : store, queue, runner: {} as never,
  gitlabClient: { getMergeRequest: async () => ({}), getProjectMemberAccessLevel: async () => 30 },
  nativeReviewScope: () => native,
  userAuth: { enabled: true, hasProjectAccess: async () => true,
    authenticate: async (request: { headers: Record<string, string> }) => ({
      id: Number(request.headers["x-fixture-viewer"]), username: "fixture-viewer", scopes: ["read_api"],
    }) } as never,
  personalTaskDelivery: readOnly ? undefined : deliver,
}, { seedCredentials: !readOnly });

const app = await server(false);
const site = await server(true);
const note = async (iid: number, id: number) => {
  const response = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: { "x-gitlab-token": secret },
    payload: { object_kind: "note", event_type: "note", user: { id, username: "requester-" + id },
      project: { id: 11, path_with_namespace: "fixture/project-11" },
      object_attributes: { id: iid * 10 + id, note: "/review --agent codex" },
      merge_request: { iid, title: "Check sum", state: "opened", source_branch: "change-" + iid, target_branch: "main",
        last_commit: { id: head } } } });
  assert.equal(response.statusCode, 200);
  return response.json<{ taskId: string; deduped?: boolean }>();
};
async function checkSite(taskId: string, phase: string) {
  for (const user of [7, 8, 9, ENFORCE_FIXTURE_OWNER.id, 6]) {
    const response = await site.inject({ method: "GET", url: "/api/tasks/" + taskId, headers: { "x-fixture-viewer": String(user) } });
    assert.equal(response.statusCode, 200);
    const detail = response.json();
    assert.deepEqual(detail.requesterGitLabUserIds, [7, 8, 9]);
    if (![7, 8, 9].includes(user)) assert(!("personalStatus" in detail));
    else {
      assert.equal(detail.personalStatus.taskId, taskId);
      assert.equal(detail.personalStatus.phase, phase === "action_required" && user !== 7 ? "queued" : phase);
    }
    assert(!response.body.includes("ou_fixture_") && !response.body.includes("om_fixture_"));
  }
}

try {
  await store.upsertRunPreference({ scopeKind: "project", scopeRef: "11" }, { perAgent: { codex: { model: "gpt-5.5" } } });
  for (const outcome of ["succeeded", "failed", "cancelled"]) {
    const iid = firstIid + outcomes.size;
    const { taskId } = await note(iid, 7);
    outcomes.set(taskId, outcome);
    await until("first card", () => mock.lookup(taskId, 7)?.phases[0] === "queued");
    const join = async (user: number) => {
      const joined = await note(iid, user);
      assert(joined.deduped && joined.taskId === taskId);
    };
    await join(8);
    // No more webhooks until the messaging-only retry recovers from the first rejection.
    await until("joined and recovered cards", () => hasPhase(taskId, "queued"));
    await join(9);
    await join(8);
    await checkSite(taskId, "queued");
    if (outcome === "succeeded") {
      // Inject just the persisted waiting marker. No OAuth exchange is made.
      await store.updateTask(taskId, { awaitingActorOauthUserId: 7, awaitingActorOauthSince: new Date().toISOString() });
      await Promise.all([deliver(taskId), replay(taskId)]);
      await checkSite(taskId, "action_required");
      assert.deepEqual(mock.alerts, [7]);
      await store.updateTask(taskId, { awaitingActorOauthUserId: undefined, awaitingActorOauthSince: undefined });
      await deliver(taskId);
    }
  }
  queue.start(async id => { try { await worker.processTask(id); } catch (error) { faults.push(error); throw error; } });
  const paths = [];
  for (const [taskId, outcome] of outcomes) {
    await until(outcome, () => hasPhase(taskId, outcome));
    await checkSite(taskId, outcome);
    const task = (await readStore.getTask(taskId))!;
    assert.equal(isPinnedSubstrateReview(task), native);
    assert.equal(task.triggerActor?.gitlabUserId, 7);
    await Promise.all([deliver(taskId), replay(taskId)]);
    const expected = outcome === "succeeded" ? ["queued", "action_required", "queued", "running", outcome] : ["queued", "running", outcome];
    const first = mock.lookup(taskId, 7)!.phases, joined = mock.lookup(taskId, 8)!.phases;
    assert.deepEqual(first, expected);
    assert.deepEqual(joined, ["queued", "running", outcome]);
    assert(!mock.lookup(taskId, 9));
    paths.push({ outcome, first, joined });
  }
  await queue.close();
  assert.equal(guests.length, 3);
  assert.equal(new Set(guests.map(row => row.uid)).size, 3);
  assert(guests.every(row => row.removed && row.rounds > 0));
  assert.deepEqual([...lookupIds].sort(), [7, 8, 9]);
  assert.equal(mock.cards.size, 6);
  assert.equal(mock.attempts.length, 2);
  assert.deepEqual(mock.alerts, [7]);
  assert.deepEqual([...faults, ...mock.mistakes], []);
  const results = { requesters: [...lookupIds].sort(), cards: mock.cards.size, unbound: 9, actionReminders: mock.alerts,
    siteOnlyReader: true, rejectedCreateRecovered: true, paths };
  const evidence = { source: process.env.GITHUB_SHA, backend, image, guests, results,
    simulated: ["GitLab", "Feishu", "action marker", "failure after sandbox work", "model output"] };
  await writeFile(root + "/capacity/personal-" + backend + ".json", JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  await queue.close();
  await Promise.all([app.close(), site.close()]);
  await pool.close();
  redis.disconnect();
  secondRedis.disconnect();
  await Promise.all([db.$disconnect(), reader.$disconnect()]);
  globalThis.fetch = originalFetch;
}
