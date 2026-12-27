// Same public MR workload on the two adapters. Keep the real queue, project claim,
// cancellation, approval of the published question context and credential lookup.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { cancelTaskIfActive } from "../../apps/server/src/http/task-enqueue.ts";
import { isPinnedSubstrateReview, projectCapacityWaitAttempts } from "../../apps/server/src/runner-route.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";
import type { Task } from "../../packages/shared/src/types.ts";
import type { harness } from "./queue.mts";
import { mr, project, publishedQuestions, questionReaders, triggerActor } from "./workload.ts";

type Role = "baseline" | "long" | "ask" | "cancel" | "first-review" | "normal";
type Sample = { task: Task; role: Role; queued: number; started?: number; ended?: number };

export async function mixedTraffic(store: TaskStore, createHarness: typeof harness,
  backend: "docker" | "substrate", round: number, headSha: string) {
  const native = backend === "substrate";
  const iid = (native ? 20_000 : 10_000) + round * 10;
  const { common, question } = await publishedQuestions(store, iid, headSha, native);

  const samples = new Map<string, Sample>();
  const executions = new Map<string, number>();
  const hold = Promise.withResolvers<void>();
  const deadline = AbortSignal.timeout(30_000);
  const originalFetch = globalThis.fetch;
  let cancelled: string | undefined, lateDelivery = false;
  const { queue, worker } = await createHarness(backend, true, async (id, route) => {
    const sample = samples.get(id);
    executions.set(id, (executions.get(id) ?? 0) + 1);
    assert(sample && sample.started === undefined && sample.role !== "cancel");
    assert.equal(route, backend);
    sample.started = Date.now();
    if (sample.role === "long") await hold.promise;
    await sleep(20);
    sample.ended = Date.now();
    if (sample.role === "ask") return "ask";
  }, questionReaders(iid, headSha));
  const enqueue = async (task: Task, role: Role) => {
    assert(!samples.has(task.id));
    samples.set(task.id, { task, role, queued: Date.now() });
    await queue.enqueue(task.id);
    return task.id;
  };
  const review = async (role: Role, offset: number) => {
    const { task } = await store.reserveMergeRequestReviewTask({ ...common, mergeRequest: mr(iid + offset),
      triggerActor: role === "long" ? triggerActor : { gitlabUserId: 22, username: "fixture-22" },
      project: project(role === "long" ? 11 : 22), trigger: "SLASH_REVIEW", command: { kind: "review", scope: "diff" },
      payload: { object_kind: "note" } });
    assert(task);
    return enqueue((await store.getTask(task.id))!, role);
  };
  const wait = async (id: string, ready: (row: Task) => boolean) => {
    for (;;) {
      const row = await store.getTask(id);
      assert(row && ["PENDING", "RUNNING", "COMPLETED", "CANCELLED"].includes(row.status),
        `${backend} ${samples.get(id)?.role} failed in ${row?.workerPhase}: ${row?.status}`);
      if (ready(row)) return row;
      await sleep(20, undefined, { signal: deadline });
    }
  };
  const done = (id: string) => wait(id, row => row.status === "COMPLETED");
  const depth = async () => (await store.listTasks()).filter(row => row.status === "PENDING" || row.status === "RUNNING").length;
  try {
    queue.start(async id => {
      const late = id === cancelled;
      await worker.processTask(id);
      if (late) lateDelivery = true;
    });
    await done(await review("baseline", 1));
    const baselineDepth = await depth();
    assert.equal(baselineDepth, 0);
    const long = await review("long", 2);
    await wait(long, () => samples.get(long)?.started !== undefined);
    const asks: string[] = [];
    for (let index = 0; index < 4; index++) {
      const noteId = iid + index;
      const input = question(noteId);
      const { task, created } = await store.tryCreateTask(input);
      assert(created);
      assert.equal((await store.tryCreateTask(input)).task.id, task.id);
      asks.push(await enqueue(task, index === 1 ? "cancel" : "ask"));
    }
    const first = await review("first-review", 3);
    const endOfBurst = Date.now();
    await done(first);
    for (const id of asks) {
      const waiting = await store.getTask(id);
      assert(waiting?.status === "PENDING" && !waiting.startedAt && projectCapacityWaitAttempts(waiting));
    }
    assert.equal((await store.getTask(long))?.status, "RUNNING");
    const busyDepth = await depth();
    assert.equal(busyDepth, 1 + asks.length);
    assert(await cancelTaskIfActive(asks[1]!, store, "Synthetic queue cancellation"));
    cancelled = asks[1]!;
    await queue.enqueue(cancelled);
    hold.resolve();
    await done(await review("normal", 4));
    await Promise.all([long, ...asks.filter(id => id !== cancelled)].map(done));
    // Include late delivery of the scheduled retry. Cancellation must survive an actual dequeue.
    await wait(cancelled, row => lateDelivery && row.status === "CANCELLED" && !row.startedAt);
    const recoveredDepth = await depth();
    assert.equal(recoveredDepth, baselineDepth);
    const idle = Date.now();
    const timings = [];
    for (const [id, sample] of samples) {
      const task = await store.getTask(id);
      assert(task?.completedAt);
      assert.equal(executions.get(id) ?? 0, id === cancelled ? 0 : 1);
      const completed = Date.parse(task.completedAt);
      const started = task.startedAt ? Date.parse(task.startedAt) : undefined;
      if (id === cancelled) assert(!started && !sample.started);
      else {
        assert(task.status === "COMPLETED" && started && sample.started && sample.ended);
        assert.equal(isPinnedSubstrateReview(task), native);
        assert(started >= sample.queued && sample.started >= started && completed >= sample.ended);
      }
      timings.push({ role: sample.role, project: task.project.id, status: task.status, executions: executions.get(id) ?? 0,
        queuedAtMs: sample.queued - endOfBurst, completedAtMs: completed - endOfBurst,
        queueMs: (started ?? completed) - sample.queued, executionMs: started ? completed - started : null,
        adapterMs: sample.ended && sample.started ? sample.ended - sample.started : null });
    }
    return { backend, round, timings, lateDelivery, baselineDepth, busyDepth, recoveredDepth,
      firstReviewCompletedDuringLongRun: true, recoveryMs: idle - endOfBurst };
  } finally {
    hold.resolve();
    await queue.close();
    globalThis.fetch = originalFetch;
  }
}
