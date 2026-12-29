import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPlanActors } from "../apps/server/src/runtime/substrate/plannotator-runtime.ts";
import { PLAN_STARTUP_MS, planActorKey } from "../apps/server/src/runtime/substrate/plannotator-lease.ts";

const mock = vi.hoisted(() => ({ reserve: vi.fn(), renew: vi.fn(), channel: vi.fn() }));
vi.mock("../apps/server/src/runtime/substrate/plannotator-lease.ts", async source => ({
  ...await source<typeof import("../apps/server/src/runtime/substrate/plannotator-lease.ts")>(),
  reservePlanEditor: mock.reserve, renewPlanEditor: mock.renew,
}));
vi.mock("../apps/server/src/runtime/substrate/plannotator-channel.ts", async source => ({
  ...await source<typeof import("../apps/server/src/runtime/substrate/plannotator-channel.ts")>(),
  plannotatorChannel: mock.channel,
}));

const markdown = "synthetic";
const scope = { projectId: 17, gitlabUserId: 7, artifactId: randomUUID(), planHash: createHash("sha256").update(markdown).digest("hex") };
const input = { ...scope, markdown };
const key = planActorKey("fixture", scope);
beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function fixture() {
  const actorUid = randomUUID();
  const actor = { name: "fixture", atespace: "fixture" };
  const runId = randomUUID();
  const retired = randomUUID();
  const cleanup = vi.fn(async () => undefined);
  const start = vi.fn(async (plan, signal) => {
    signal.throwIfAborted();
    return { ...plan, actor, progress: { state: "starting", actorUid, policyUid: randomUUID() } };
  });
  const getActor = vi.fn(async () => ({ metadata: { ...actor, uid: actorUid },
    actorTemplate: mock.reserve.mock.calls[0]![2], status: { state: 2 } }));
  const channel = { open: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ statusCode: 200, contentType: "text/html", body: Buffer.from("fixture") }), close: vi.fn() };
  mock.renew.mockResolvedValue(true);
  mock.reserve.mockImplementation(async (_db, _scope, actorTemplate, templateVersion) => ({
    plan: { taskId: key, runId, targetSha: scope.planHash, rules: [], actorTemplate, templateVersion }, retired: [retired],
  }));
  mock.channel.mockReturnValue(channel);
  const readEndpoint = vi.fn(async () => ({}));
  const service = createPlanActors({
    db: {} as never, project: { id: 17, pathWithNamespace: "group/project" }, atespace: "fixture",
    workerSelector: { role: "fixture" }, image: "fixture/plan@sha256:" + "a".repeat(64),
    control: { getActorTemplate: async () => undefined, createActorTemplate: async (t: object) => t, getActor } as never,
    actors: { start, cleanup } as never, onCleanupError: vi.fn(), readEndpoint: readEndpoint as never,
  });
  return { service, start, channel, cleanup, getActor, runId, retired, actorUid };
}

it("shares concurrent first opens and large root reads only within an exact live binding", async () => {
  const { service, start, channel, cleanup, runId, retired, actorUid } = fixture();
  expect(await service.get(scope)).toBeUndefined();
  await expect(service.ensure({ ...input, projectId: 99 })).rejects.toThrow();
  await expect(service.ensure({ ...input, markdown: "changed" })).rejects.toThrow();
  expect(mock.reserve).not.toHaveBeenCalled();
  const [a, b] = await Promise.all([service.ensure(input), service.ensure(input)]);
  expect(a).toBe(b);
  expect(a.actorUid).toBe(actorUid);
  expect(start).toHaveBeenCalledTimes(1);
  expect(start.mock.calls[0]![0].rules).toEqual([]);
  expect(cleanup).toHaveBeenCalledWith(retired, expect.anything());
  expect(channel.open).toHaveBeenCalledWith(markdown, expect.anything());
  expect(await service.get({ ...scope, gitlabUserId: 8 })).toBeUndefined();
  expect(await service.get({ ...scope, planHash: "b".repeat(64) })).toBeUndefined();
  const root = { method: "GET", path: "/" } as const;
  await Promise.all([a.request(root), b.request(root)]);
  expect(channel.request).toHaveBeenCalledTimes(1);
  await a.request(root);
  expect(channel.request).toHaveBeenCalledTimes(2);
  await Promise.all([a.stop(), b.stop(), service.close()]);
  expect(cleanup).toHaveBeenLastCalledWith(runId, expect.anything());
  expect(cleanup).toHaveBeenCalledTimes(2);
  expect(channel.close).toHaveBeenCalledTimes(1);
  await expect(a.request(root)).rejects.toThrow();
  await expect(service.ensure(input)).rejects.toThrow();
});

it("cleans the registered run on mismatched control identity without sending a plan", async () => {
  const { service, getActor, cleanup, runId } = fixture();
  getActor.mockResolvedValueOnce({ metadata: { uid: randomUUID() } } as never);
  await expect(service.ensure(input)).rejects.toThrow("identity changed");
  expect(mock.channel).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenLastCalledWith(runId, expect.anything());
  expect(await service.get(scope)).toBeUndefined();
});

it("rejects capacity waits, kills a lost lease, and never returns a stopped handle", async () => {
  const { service, start, cleanup, channel } = fixture();
  start.mockResolvedValueOnce({ capacityWait: true, progress: {} });
  await expect(service.ensure(input)).rejects.toThrow("unavailable");
  expect(cleanup).toHaveBeenCalledTimes(2);
  const current = await service.ensure(input);
  mock.renew.mockResolvedValue(false);
  await expect(service.get(scope)).rejects.toThrow("Expired");
  await expect(current.request({ method: "GET", path: "/" })).rejects.toThrow();
  expect(channel.request).not.toHaveBeenCalled();
  expect(await service.get(scope)).toBeUndefined();
});

it("does not reset activity on renewal and aborts pending startup on shutdown", async () => {
  const { service, channel } = fixture();
  await service.ensure(input);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(channel.close).toHaveBeenCalledTimes(1);
  expect(await service.get(scope)).toBeUndefined();
  const pending = service.ensure(input);
  const closing = service.close();
  await expect(pending).rejects.toThrow();
  await closing;
  expect(channel.open).toHaveBeenCalledTimes(1);
});

// Native AbortSignal.timeout uses an internal clock outside Vitest fake timers.
function useStartupClock() {
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("deadline")), ms);
    return controller.signal;
  });
}

it("continues one three-minute pull only for the original viewer and opening, without queuing API requests", async () => {
  useStartupClock();
  const { service, start, channel } = fixture();
  const resume = start.getMockImplementation()!;
  start.mockImplementationOnce(async (plan, signal) => {
    await new Promise(resolve => setTimeout(resolve, 180_000));
    return resume(plan, signal);
  });
  const onPending = vi.fn<(id: string) => void>();
  const first = service.ensure(input, { onPending });
  const wait = { resumeId: onPending.mock.calls[0]![0], onPending };
  expect(wait.resumeId).toBeTruthy();
  await vi.advanceTimersByTimeAsync(160_000);
  await expect(service.ensure({ ...input, gitlabUserId: 8 }, wait)).rejects.toThrow("Expired");
  const retry = service.ensure(input, wait);
  expect(onPending).toHaveBeenLastCalledWith(wait.resumeId);
  expect(await service.get(scope)).toBeUndefined();
  expect(channel.open).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(20_000);
  const handle = await first;
  expect(await retry).toBe(handle);
  expect(await service.get(scope)).toBe(handle);
  expect(await service.ensure(input, wait)).toBe(handle);
  await handle.stop();
  await expect(service.ensure(input, wait)).rejects.toThrow("Expired");
  expect(start).toHaveBeenCalledTimes(1);
  await service.ensure(input);
  await expect(service.ensure(input, wait)).rejects.toThrow("Expired");
  expect(start).toHaveBeenCalledTimes(2);
  await service.close();
});

it("expires a stalled pull and allows a fresh open only without a continuation", async () => {
  useStartupClock();
  const { service, start, cleanup, runId } = fixture();
  start.mockImplementationOnce((_plan, signal) => new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
  const onPending = vi.fn<(id: string) => void>();
  const failed = expect(service.ensure(input, { onPending })).rejects.toThrow("deadline");
  await vi.advanceTimersByTimeAsync(PLAN_STARTUP_MS);
  await failed;
  expect(cleanup).toHaveBeenLastCalledWith(runId, expect.anything());
  expect(await service.get(scope)).toBeUndefined();
  await expect(service.ensure(input, { resumeId: onPending.mock.calls[0]![0], onPending })).rejects.toThrow("Expired");
  expect(start).toHaveBeenCalledTimes(1);
  await service.ensure(input);
  expect(start).toHaveBeenCalledTimes(2);
  await service.close();
});
