// Signed synthetic GitLab notes cross the real HTTP handler, PostgreSQL store,
// Redis queue and Worker. The same sandbox workload stands in for a model.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { cancelTaskIfActive, enqueueWithQueuedStatusNote } from "../../apps/server/src/http/task-enqueue.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { isPinnedSubstrateReview, projectCapacityWaitAttempts } from "../../apps/server/src/runner-route.ts";
import type { AgentRunner } from "../../packages/runner/src/agent-runner.ts";
import type { Task } from "../../packages/shared/src/types.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { limits, sandboxes } from "./sandboxes.mts";
import { createWorkload, publishedQuestions, questionReaders } from "./workload.ts";

const { RUNNER_TEMP: root, REDIS_URL: redisUrl, CAPACITY_IMAGE: image } = process.env;
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert(root && redisUrl && image);
assert.equal(process.env.KUBECONFIG, root + "/project-tools.kubeconfig");
assert.match(process.env.DATABASE_URL ?? "", /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:\d+\/capacity_fixture$/);
assert.match(redisUrl, /^redis:\/\/127\.0\.0\.1:\d+$/);
const backend = process.argv[2];
assert(backend === "docker" || backend === "substrate");
const native = backend === "substrate";
const head = "a".repeat(40);
const clients = [new PrismaClient(), new PrismaClient()];
const stores = clients.map(client => new PrismaTaskStore(client as unknown as PrismaTaskStoreClient));
const store = stores[0]!;
const pool = await sandboxes(backend, clients[0]!, image);

async function scenario(mode: "baseline" | "limited" | "interleaved") {
  const capped = mode !== "baseline";
  const interleaved = mode === "interleaved";
  const holdMs = [450, 20] as const;
  const iid = (native ? 40_000 : 30_000) + (interleaved ? 200 : capped ? 100 : 0);
  const name = "paired-" + randomUUID();
  const originalFetch = globalThis.fetch;
  // Both consumers are in this process. Time cancellation, teardown and handoff
  // on its monotonic clock, independently of the persisted task timestamps.
  const origin = performance.now();
  const elapsed = () => Math.round(performance.now() - origin);
  const observers = new Map<string, { uid: string; removed: boolean; rounds: number;
    dispatchMs: number; liveMs: number; removedMs: number }>();
  const active = new Map<string, (cancelled: boolean) => void>();
  const replays = new Set<string>();
  const errors: unknown[] = [];
  const deadline = AbortSignal.timeout(300_000);
  let large = 0, peak = 0, closing = false;
  const notes = new Map<string, { iid: number; body: string }>();
  const reporter = new GitLabReporter({
    createIssueNote: async () => { throw Error("Unexpected Issue write"); },
    createMergeRequestNote: async ({ mergeRequestIid, body }) => {
      const id = String(90_000 + notes.size);
      notes.set(id, { iid: mergeRequestIid, body });
      return { id };
    },
    updateMergeRequestNote: async ({ mergeRequestIid, noteId, body }) => {
      const note = notes.get(String(noteId));
      assert(note && note.iid === mergeRequestIid);
      note.body = body;
    },
  }, "https://example.invalid/tasks");
  const consumers: Awaited<ReturnType<typeof createWorkload>>[] = [];
  const wait = async (id: string, stage: string, predicate: (row: Task) => unknown) => {
    for (;;) {
      if (errors.length) throw errors[0];
      const row = await store.getTask(id);
      assert(row && ["RUNNING", "PENDING", "COMPLETED", "CANCELLED"].includes(row.status) && !deadline.aborted,
        [backend, stage, id, row?.status, row?.workerPhase, row?.reportStatus, row?.errorMessage].join(" "));
      if (predicate(row)) return row;
      await sleep(40);
    }
  };
  const done = (id: string) => wait(id, "reported", row => row.status === "COMPLETED" && row.reportStatus === "REPORTED");
  const deferred = (id: string) => wait(id, "project wait", row =>
    row.status === "PENDING" && !row.startedAt && !row.runOwner && projectCapacityWaitAttempts(row));
  const running = (id: string) => wait(id, "live guest", row => row.status === "RUNNING" && active.has(id));
  let claimReleasedMs: number | undefined;
  const runner = {
    async cancelTask(id: string) {
      // cancelTaskIfActive has committed CANCELLED and cleared the run owner.
      claimReleasedMs = elapsed();
      const stop = active.get(id);
      assert(stop, "expected cancellation of a live guest");
      stop(true);
      await wait(id, "guest removed", row => row.status === "CANCELLED" && observers.get(id)?.removed);
    },
  };

  let app: Awaited<ReturnType<typeof createEnforceServerApp>> | undefined;
  try {
    for (const id of [11, 22]) await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(id) },
      { perAgent: { codex: { model: "gpt-5.5" } } });
    const { question } = await publishedQuestions(store, iid + 2, head, native);
    const readers = questionReaders(iid + 2, head);
    for (const replica of stores) {
      const consumer = await createWorkload(replica, root!, head, backend, capped, async (id, route) => {
        try {
          const dispatchMs = elapsed();
          const task = await replica.getTask(id);
          assert(task?.runOwner && task.status === "RUNNING");
          assert.equal(route, backend);
          assert(!observers.has(id), "duplicate execution " + id);
          const big = task.project.id === 11;
          const hold = !interleaved && big && (task.mergeRequest?.iid === iid || (!capped && task.mergeRequest?.iid === iid + 1));
          const guest = await pool.open(id, task.trigger === "SESSION_ASK" ? "ask" : "review", head);
          const observation = { uid: guest.uid, removed: false, rounds: 0, dispatchMs, liveMs: elapsed(), removedMs: 0 };
          observers.set(id, observation);
          if (big) peak = Math.max(peak, ++large);
          try {
            if (interleaved) await sleep(big ? holdMs[0] : holdMs[1]);
            const cancel = hold && !closing && await new Promise<boolean>(resolve => active.set(id, resolve));
            const result = await guest.read(cancel);
            observation.rounds = result.rounds;
            // Return the buffered result even on cancellation. It must lose
            // the claim check and must never complete a cancelled task.
            return result.output;
          } finally {
            active.delete(id);
            await guest.remove();
            observation.removedMs = elapsed();
            observation.removed = true;
            if (big) large--;
          }
        } catch (error) { errors.push(error); throw error; }
      }, readers, reporter, { name, redisUrl: redisUrl!, privateQuestions: undefined });
      consumers.push(consumer);
      consumer.queue.start(async id => {
        try {
          const status = (await replica.getTask(id))?.status;
          await consumer.worker.processTask(id);
          if (status === "CANCELLED" || status === "COMPLETED") replays.add(id);
        } catch (error) { errors.push(error); throw error; }
      });
    }
    const queue = consumers[0]!.queue;
    const secret = randomUUID();
    app = await createEnforceServerApp({
      store, queue, runner: runner as AgentRunner,
      config: loadConfig({ GITLAB_WEBHOOK_SECRET: secret, GITLAB_URL: "https://gitlab.example.invalid",
        DEFAULT_AGENT: "codex", WORKSPACE_ROOT: root + "/checkouts", CODEGRAPH_INIT_ENABLED: "0" }),
      gitlabClient: { getMergeRequest: async () => ({}), getProjectMemberAccessLevel: async () => 30 },
      nativeReviewScope: () => native,
    });
    const note = async (offset: number, user: number, project = 11, number = iid, revision = head) => {
      const response = await app!.inject({ method: "POST", url: "/gitlab/webhook", headers: { "x-gitlab-token": secret },
        payload: { object_kind: "note", event_type: "note", user: { id: user, username: "requester-" + user },
          project: { id: project, path_with_namespace: "fixture/project-" + project },
          object_attributes: { id: iid + offset, note: "/review --agent codex" },
          merge_request: { iid: number, title: "Check sum", state: "opened",
            source_branch: "change-" + number, target_branch: "main", last_commit: { id: revision } } } });
      const result = response.json<{ taskId: string; deduped?: boolean }>();
      assert(response.statusCode === 200 && result.taskId, response.body);
      return result;
    };
    const metadata = { source: process.env.GITHUB_SHA, backend, image, limits, consumers: 2,
      execution: "synthetic workload in a fresh sandbox", store: "postgresql", queue: "redis", projectLimit: capped ? 1 : null };
    if (interleaved) {
      const ids: string[] = [];
      for (let index = 0; index < 10; index++) {
        const project = index % 2 ? 22 : 11;
        ids.push((await note(10 + index, project === 11 ? 7 : 22, project, iid + 10 + index)).taskId);
      }
      const timings = (await Promise.all(ids.map(done))).map(task => {
        const guest = observers.get(task.id);
        assert(task.startedAt && task.completedAt && guest?.removed && guest.rounds > 0);
        assert.equal(isPinnedSubstrateReview(task), native);
        return { id: task.id, project: task.project.id, guest, queueMs: Date.parse(task.startedAt) - Date.parse(task.createdAt),
          executionMs: Date.parse(task.completedAt) - Date.parse(task.startedAt) };
      });
      assert.equal(observers.size, ids.length);
      assert.equal(peak, 1);
      assert.equal(large, 0);
      assert.equal(errors.length, 0);
      const projects = [11, 22].map(project => {
        const waits = timings.filter(row => row.project === project).map(row => row.queueMs).sort((a, b) => a - b);
        assert.equal(waits.length, 5);
        // Nearest rank, as in queue.mts. On this small sample P95 is the maximum.
        const p = (fraction: number) => waits[Math.ceil(waits.length * fraction) - 1];
        return { project, samples: waits.length, p50Ms: p(.5), p95Ms: p(.95), maxMs: waits.at(-1) };
      });
      return { ...metadata, holdMs, projects, timings, allStartedWithinSample: true };
    }
    const joinReview = async (id: string, offset: number, number: number, status: "RUNNING" | "PENDING") => {
      const joined = await note(offset, 8, 11, number);
      assert.equal(joined.taskId, id);
      assert(joined.deduped);
      const task = await store.getTask(id);
      assert.equal(task?.status, status);
      assert.equal(task?.triggerActor?.gitlabUserId, 7);
      const events = await store.listAuditEvents({ actions: ["gitlab_note"], projectId: 11 });
      const users = events.filter(row => row.taskId === id).map(row => row.actor?.gitlabUserId).sort();
      assert.deepEqual(users, [7, 8]);
      return users;
    };
    const first = (await note(1, 7)).taskId;
    await running(first);
    const reviewers = await joinReview(first, 2, iid, "RUNNING");
    const sibling = (await note(3, 7, 11, iid + 1)).taskId;
    const asks: string[] = [];
    let queued: string | undefined;
    let pendingReviewers: typeof reviewers | undefined;
    if (capped) {
      await deferred(sibling);
      pendingReviewers = await joinReview(sibling, 5, iid + 1, "PENDING");
      assert(!observers.has(sibling));
      // A different signed revision of the same MR must not join or stop the first.
      queued = (await note(4, 9, 11, iid, "c".repeat(40))).taskId;
      assert.notEqual(queued, first);
      await deferred(queued);
      for (let index = 0; index < 3; index++) {
        const input = question(iid + 10 + index);
        const { task, created } = await store.tryCreateTask(input);
        assert(created);
        assert.equal((await store.tryCreateTask(input)).task.id, task.id);
        asks.push(task.id);
        await enqueueWithQueuedStatusNote(task.id, queue, store, reporter);
      }
      await Promise.all(asks.map(deferred));
    } else await running(sibling);

    // Same note ID, MR number and SHA, but in an independent project.
    const other = (await note(1, 22, 22)).taskId;
    assert.notEqual(other, first);
    let queuedCancellation: { requestedMs: number; acknowledgedMs: number } | undefined;
    if (queued) {
      await done(other);
      const requestedMs = elapsed();
      assert(await cancelTaskIfActive(queued, store, "Cancel while waiting", queue, undefined, runner));
      queuedCancellation = { requestedMs, acknowledgedMs: elapsed() };
      assert(!observers.has(queued));
      assert.equal((await store.getTask(sibling))?.status, "PENDING");
    } else {
      // Both consumers are inside the first project until a real cancellation.
      await sleep(300);
      assert.equal((await store.getTask(other))?.status, "PENDING");
      assert.equal(active.size, 2);
    }
    assert.equal((await store.getTask(first))?.status, "RUNNING");
    const requestedMs = elapsed();
    assert(await cancelTaskIfActive(first, store, "Cancel live guest", queue, undefined, runner));
    const acknowledgedMs = elapsed();
    if (!capped) {
      await done(other);
      assert.equal((await store.getTask(sibling))?.status, "RUNNING");
      active.get(sibling)!(false);
    }
    await Promise.all([sibling, ...asks].map(done));
    assert.equal((await note(2, 8, 11, iid, "c".repeat(40))).taskId, first);
    const roles = new Map([[first, "running-cancel"], [sibling, "next-review"], [other, "other-project"]]);
    if (queued) roles.set(queued, "queued-cancel");
    for (const id of asks) roles.set(id, "ask");
    for (const id of roles.keys()) await queue.enqueue(id, { delayMs: 50 });
    const timings = [];
    for (const [id, role] of roles) {
      const task = await wait(id, "terminal redelivery", () => replays.has(id));
      const guest = observers.get(id);
      assert.equal(task.status, id === queued || id === first ? "CANCELLED" : "COMPLETED");
      assert(task.completedAt && !task.runOwner && !task.runClaimUntil);
      if (id === queued) assert(!task.startedAt && !guest);
      else {
        assert(guest?.removed && guest.rounds > 0 && task.startedAt);
        assert.equal(isPinnedSubstrateReview(task), native);
      }
      const completed = Date.parse(task.completedAt);
      const started = task.startedAt && Date.parse(task.startedAt);
      timings.push({ id, role, project: task.project.id, status: task.status, guest, terminalRedelivery: replays.has(id),
        queueMs: (started || completed) - Date.parse(task.createdAt), executionMs: started ? completed - started : null });
    }
    assert.equal(observers.size, roles.size - Number(Boolean(queued)));
    assert.equal(new Set([...observers.values()].map(value => value.uid)).size, observers.size);
    const replies = [...notes.values()].filter(note => note.iid === iid + 2);
    assert.equal(replies.length, asks.length);
    assert(replies.every(note => note.body.includes("The example now adds the arguments.")));
    assert.equal(peak, capped ? 1 : 2);
    assert.equal(large, 0);
    assert.equal(errors.length, 0);
    const removedMs = observers.get(first)!.removedMs;
    assert(claimReleasedMs !== undefined && requestedMs <= claimReleasedMs && claimReleasedMs <= removedMs && removedMs <= acknowledgedMs);
    // Deferred questions and the sibling review can compete for the next slot.
    const nextId = (capped ? [sibling, ...asks] : [other]).sort((a, b) =>
      observers.get(a)!.dispatchMs - observers.get(b)!.dispatchMs)[0]!;
    const next = observers.get(nextId)!;
    assert(next.dispatchMs >= requestedMs && next.liveMs >= next.dispatchMs);
    const handoff = { requestedMs, claimReleasedMs, removedMs, acknowledgedMs, nextId,
      nextDispatchMs: next.dispatchMs, nextLiveMs: next.liveMs, requestToReleaseMs: claimReleasedMs - requestedMs,
      releaseToRemovalMs: removedMs - claimReleasedMs, removalToNextLiveMs: next.liveMs - removedMs };
    return { ...metadata, peakLargeProject: peak, reviewers, pendingReviewers, timings, queuedCancellation, handoff,
      otherCompletedBeforeCancellation: capped };
  } finally {
    closing = true;
    for (const release of active.values()) release(false);
    await Promise.all(consumers.map(({ queue }) => queue.close()));
    await app?.close();
    globalThis.fetch = originalFetch;
  }
}

try {
  for (const mode of ["baseline", "limited", "interleaved"] as const) {
    const result = await scenario(mode);
    await writeFile(root + "/capacity/" + backend + "-" + mode + ".json", JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
  }
} finally {
  try { await pool.close(); }
  finally { await Promise.all(clients.map(client => client.$disconnect())); }
}
