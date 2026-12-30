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
import { cancelledProjectSlot } from "../../apps/server/src/project-capacity.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { isPinnedSubstrateReview, projectCapacityWaitAttempts, savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import type { AgentRunner } from "../../packages/runner/src/agent-runner.ts";
import type { Task } from "../../packages/shared/src/types.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { limits, sandboxes } from "./sandboxes.mts";
import { createWorkload, publishedQuestions, questionReaders, triggerActor } from "./workload.ts";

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
const dockerPool = native ? await sandboxes("docker", clients[0]!, image) : pool;

function distribution(waits: number[]) {
  waits.sort((a, b) => a - b);
  // Nearest rank, as in queue.mts. On these small samples P95 is the maximum.
  const p = (fraction: number) => waits[Math.ceil(waits.length * fraction) - 1];
  return { samples: waits.length, p50Ms: p(.5), p95Ms: p(.95), maxMs: waits.at(-1) };
}

async function scenario(mode: "baseline" | "limited" | "interleaved" | "docker-to-substrate" | "substrate-to-docker",
  sample?: { round: number; cancel: boolean; iid: number }) {
  const capped = mode !== "baseline";
  const interleaved = mode === "interleaved";
  const from = mode === "docker-to-substrate" ? "docker" : backend;
  const to = mode === "substrate-to-docker" ? "docker" : backend;
  const switching = from !== to;
  const holdMs = [450, 20] as const;
  const iid = sample?.iid ?? (switching ? (from === "docker" ? 50_000 : 60_000)
    : (native ? 40_000 : 30_000) + (interleaved ? 200 : capped ? 100 : 0));
  const name = "paired-" + randomUUID();
  const originalFetch = globalThis.fetch;
  // Both consumers are in this process. Time cancellation, teardown and handoff
  // on its monotonic clock, independently of the persisted task timestamps.
  const origin = performance.now();
  const elapsed = () => Math.round(performance.now() - origin);
  const observers = new Map<string, { uid: string; route: "docker" | "substrate"; removed: boolean; rounds: number;
    dispatchMs: number; liveMs: number; removedMs: number }>();
  const dispatchOrder: string[] = [];
  const active = new Map<string, (cancelled: boolean) => void>();
  const replays = new Set<string>();
  const liveReplays = new Set<string>();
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
      const outcome = stage === "fairness outcome" && row?.completedAt;
      assert(row && (outcome || ["RUNNING", "PENDING", "COMPLETED", "CANCELLED"].includes(row.status)) && !deadline.aborted,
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
  let duringStop: (() => Promise<void>) | undefined;
  let blockedRetryMs: number | undefined;
  const slotHistory = [];
  const runner = {
    async cancelTask(id: string) {
      // cancelTaskIfActive has committed CANCELLED and cleared the run owner.
      claimReleasedMs = elapsed();
      const stop = active.get(id);
      assert(stop, "expected cancellation of a live guest");
      await duringStop?.();
      stop(true);
      await wait(id, "guest removed", row => row.status === "CANCELLED" && observers.get(id)?.removed);
    },
  };

  let app: Awaited<ReturnType<typeof createEnforceServerApp>> | undefined;
  try {
    for (const id of [11, 22]) await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(id) },
      { perAgent: { codex: { model: "gpt-5.5" } } });
    const { question } = await publishedQuestions(store, iid + 2, head, from === "substrate");
    const readers = questionReaders(iid + 2, head);
    let startNext: (() => void) | undefined;
    for (const [index, replica] of stores.entries()) {
      const expected = index === 0 ? from : to;
      const consumer = await createWorkload(replica, root!, head, expected, capped, async (id, route) => {
        try {
          const dispatchMs = elapsed();
          assert.equal(route, expected);
          assert(!dispatchOrder.includes(id), "duplicate execution " + id);
          dispatchOrder.push(id);
          const task = await replica.getTask(id);
          assert(task?.runOwner && task.status === "RUNNING");
          const big = task.project.id === 11;
          const hold = !interleaved && big && (task.mergeRequest?.iid === iid || (!capped && task.mergeRequest?.iid === iid + 1));
          const selected = route === "docker" ? dockerPool : pool;
          const guest = await selected.open(id, task.trigger === "SESSION_ASK" ? "ask" : "review", head);
          const observation = { uid: guest.uid, route, removed: false, rounds: 0, dispatchMs, liveMs: elapsed(), removedMs: 0 };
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
      const start = () => consumer.queue.start(async id => {
        try {
          const status = (await replica.getTask(id))?.status;
          await consumer.worker.processTask(id);
          if (status === "RUNNING") liveReplays.add(id);
          if (status === "CANCELLED" || status === "COMPLETED") replays.add(id);
        } catch (error) { errors.push(error); throw error; }
      });
      if (switching && index === 1) startNext = start;
      else start();
    }
    const queue = consumers[0]!.queue;
    const secret = randomUUID();
    app = await createEnforceServerApp({
      store, queue, runner: runner as AgentRunner,
      config: loadConfig({ GITLAB_WEBHOOK_SECRET: secret, GITLAB_URL: "https://gitlab.example.invalid",
        DEFAULT_AGENT: "codex", WORKSPACE_ROOT: root + "/checkouts", CODEGRAPH_INIT_ENABLED: "0" }),
      gitlabClient: { getMergeRequest: async () => ({}), getProjectMemberAccessLevel: async () => 30 },
      nativeReviewScope: () => from === "substrate",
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
    const ask = async (offset: number) => {
      const input = question(iid + offset);
      const { task, created } = await store.tryCreateTask(input);
      assert(created);
      assert.equal(task.triggerActor?.gitlabUserId, triggerActor.gitlabUserId);
      assert.equal((await store.tryCreateTask(input)).task.id, task.id);
      await enqueueWithQueuedStatusNote(task.id, queue, store, reporter);
      return task.id;
    };
    if (sample) {
      const submittedMs = elapsed();
      const long = (await note(1, 7)).taskId;
      await running(long);
      const arrivals = [{ id: long, role: "long", atMs: submittedMs }];
      const start = elapsed();
      const order = ["ask", "other-first", "ask", "same-first", "ask", "other-first", "ask"];
      for (const [index, role] of order.entries()) {
        await sleep(Math.max(0, start + index * 100 - elapsed()));
        const atMs = elapsed(), offset = 10 + index;
        const other = role === "other-first";
        const id = role === "ask" ? await ask(offset) : (await note(offset, other ? 22 : 8, other ? 22 : 11, iid + offset)).taskId;
        arrivals.push({ id, role, atMs });
      }
      const releaseRequestedMs = elapsed();
      if (sample.cancel) assert(await cancelTaskIfActive(long, store, "Cancel long review", queue, undefined, runner));
      else active.get(long)!(false);
      const timings = await Promise.all(arrivals.map(async ({ id, role, atMs }) => {
        const task = await wait(id, "fairness outcome", row => row.completedAt &&
          (row.status !== "COMPLETED" || row.reportStatus === "REPORTED"));
        const guest = observers.get(id);
        if (guest) assert.equal(isPinnedSubstrateReview(task), native);
        const started = task.startedAt && Date.parse(task.startedAt);
        return { id, role, atMs, project: task.project.id, user: task.triggerActor?.gitlabUserId, status: task.status, dispatch: dispatchOrder.indexOf(id),
          queueMs: started ? started - Date.parse(task.createdAt) : null,
          executionMs: started ? Date.parse(task.completedAt!) - started : null, guest,
          cleaned: !!guest?.removed && !task.runOwner && !task.runClaimUntil };
      }));
      const groups = ["other-first", "same-first", "ask"].map(role => {
        const rows = timings.filter(row => row.role === role);
        const waits = rows.map(row => row.queueMs).filter(ms => ms !== null);
        const overtakes = role === "ask" ? undefined : rows.map(row => timings.slice(timings.indexOf(row) + 1).filter(later =>
          later.role === "ask" && later.dispatch >= 0 && later.dispatch < row.dispatch).length);
        return { role, waits, ...distribution([...waits]), overtakes };
      });
      if (sample.cancel) assert.equal(timings[0]!.status, "CANCELLED");
      const expected = timings.filter(row => !sample.cancel || row.id !== long);
      const failures = expected.filter(row => row.status !== "COMPLETED").length;
      const clean = !large && !errors.length && timings.every(row => row.cleaned && row.guest?.rounds) &&
        new Set(timings.map(row => row.guest?.uid)).size === arrivals.length;
      const summary = { backend, mode, round: sample.round, cancel: sample.cancel, groups,
        peakLargeProject: peak, failures, failureRate: failures / expected.length, clean };
      const result = { ...metadata, ...summary, start, releaseRequestedMs, timings };
      const file = [backend, "fairness", mode, sample.cancel ? "cancel" : "normal", sample.round].join("-");
      await writeFile(root + "/capacity/" + file + ".json", JSON.stringify(result, null, 2));
      console.log(JSON.stringify(summary));
      assert.equal(failures, 0);
      assert(clean);
      if (capped) assert.equal(peak, 1);
      return result;
    }
    const replay = async (target: typeof queue, roles: Map<string, string>) => {
      for (const id of roles.keys()) await target.enqueue(id, { delayMs: 50 });
      const timings = [];
      for (const [id, role] of roles) {
        const task = await wait(id, "terminal redelivery", () => replays.has(id));
        const guest = observers.get(id);
        assert.equal(task.status, role === "queued-cancel" || role === "running-cancel" ? "CANCELLED" : "COMPLETED");
        assert(task.completedAt && !task.runOwner && !task.runClaimUntil);
        if (role === "queued-cancel") assert(!task.startedAt && !guest);
        else {
          assert(guest?.removed && guest.rounds > 0 && task.startedAt);
          assert.equal(isPinnedSubstrateReview(task), guest.route === "substrate");
        }
        const completed = Date.parse(task.completedAt);
        const started = task.startedAt && Date.parse(task.startedAt);
        timings.push({ id, role, project: task.project.id, status: task.status, guest, terminalRedelivery: replays.has(id),
          queueMs: (started || completed) - Date.parse(task.createdAt), executionMs: started ? completed - started : null });
      }
      assert.equal(observers.size, roles.size - Number([...roles.values()].includes("queued-cancel")));
      assert.equal(new Set([...observers.values()].map(value => value.uid)).size, observers.size);
      assert.equal(errors.length, 0);
      return timings;
    };
    if (startNext) {
      const first = (await note(1, 7)).taskId;
      const live = await running(first);
      const fifo = [(await note(3, 22, 22, iid + 3)).taskId, (await note(4, 22, 22, iid + 4)).taskId];
      const delayed = (await note(5, 7, 11, iid + 5)).taskId;
      const pending = (task: Task) => {
        assert.equal(task.status, "PENDING");
        assert(!task.runOwner && !task.startedAt && !savedRunnerRoute(task) && !isPinnedSubstrateReview(task));
      };
      for (const id of [...fifo, delayed]) pending((await store.getTask(id))!);
      // Stop receiving on the old route while its one in-flight review drains.
      // Both workers share the same Redis queue and observe the same claims.
      const draining = queue.close();
      startNext();
      const next = consumers[1]!.queue;
      await next.enqueue(first, { delayMs: 50 });
      await Promise.all(fifo.map(done));
      const waiting = await deferred(delayed);
      pending(waiting);
      const retained = await wait(first, "live redelivery", () => liveReplays.has(first));
      assert(live.runOwner && retained.runOwner === live.runOwner && retained.startedAt === live.startedAt);
      assert.equal(retained.status, "RUNNING");
      assert.deepEqual(dispatchOrder, [first, ...fifo]);
      active.get(first)!(false);
      await Promise.all([draining, done(first), done(delayed)]);
      // FIFO covers immediately eligible jobs. The capacity retry has its own due time.
      const roles = new Map([[first, "retained"], [fifo[0]!, "fifo-1"], [fifo[1]!, "fifo-2"], [delayed, "capacity-retry"]]);
      const timings = await replay(next, roles);
      assert.deepEqual(dispatchOrder, [...roles.keys()]);
      for (const [id, guest] of observers) assert.equal(guest.route, id === first ? from : to);
      assert.equal(peak, 1);
      return { ...metadata, backend: mode, from, to, fifo, delayed, liveOwnerRetained: true,
        waitAttempts: projectCapacityWaitAttempts(waiting), dispatchOrder, timings };
    }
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
        const waits = timings.filter(row => row.project === project).map(row => row.queueMs);
        assert.equal(waits.length, 5);
        return { project, ...distribution(waits) };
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
      for (let index = 0; index < 3; index++) asks.push(await ask(10 + index));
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
      assert.equal(await cancelledProjectSlot(store, (await store.getTask(queued))!), undefined);
      assert.equal((await store.getTask(sibling))?.status, "PENDING");
    } else {
      // Both consumers are inside the first project until a real cancellation.
      await sleep(300);
      assert.equal((await store.getTask(other))?.status, "PENDING");
      assert.equal(active.size, 2);
    }
    assert.equal((await store.getTask(first))?.status, "RUNNING");
    if (capped) {
      // Force a real retry by the other consumer between revocation and guest
      // exit. A fast teardown must not accidentally make the race pass.
      duringStop = async () => {
        const previous = projectCapacityWaitAttempts(await deferred(sibling));
        await wait(sibling, "retry while stopping", row => {
          assert.equal(row.status, "PENDING");
          assert(!row.startedAt && !row.runOwner);
          return projectCapacityWaitAttempts(row) > previous;
        });
        blockedRetryMs = elapsed();
        assert(!observers.get(first)!.removed);
        const slot = await cancelledProjectSlot(store, (await store.getTask(first))!);
        assert.equal(slot?.state, "held");
        slotHistory.push(slot);
        assert.deepEqual(dispatchOrder, [first, other]);
      };
    }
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
    const timings = await replay(queue, roles);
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
    if (capped) {
      assert(blockedRetryMs !== undefined && claimReleasedMs <= blockedRetryMs && blockedRetryMs <= removedMs);
      assert(next.dispatchMs >= removedMs);
      const slot = await cancelledProjectSlot(store, (await store.getTask(first))!);
      assert.equal(slot?.state, "released");
      slotHistory.push(slot);
    }
    assert(next.dispatchMs >= requestedMs && next.liveMs >= next.dispatchMs);
    const handoff = { requestedMs, claimReleasedMs, blockedRetryMs, removedMs, acknowledgedMs, slotHistory, nextId,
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
  const switches = native ? ["docker-to-substrate", "substrate-to-docker"] as const : [];
  for (const mode of ["baseline", "limited", "interleaved", ...switches] as const) {
    const result = await scenario(mode);
    const file = mode.includes("-to-") ? mode : backend + "-" + mode;
    await writeFile(root + "/capacity/" + file + ".json", JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
  }
  let iid = native ? 80_000 : 70_000;
  for (let round = 1; round <= 5; round++) {
    for (const cancel of [false, true]) {
      for (const mode of round % 2 ? ["baseline", "limited"] as const : ["limited", "baseline"] as const) {
        iid += 100;
        await scenario(mode, { round, cancel, iid });
      }
    }
  }
} finally {
  try { await Promise.all([...new Set([pool, dockerPool])].map(entry => entry.close())); }
  finally { await Promise.all(clients.map(client => client.$disconnect())); }
}
