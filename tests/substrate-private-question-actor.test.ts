import { afterEach, describe, expect, it, vi } from "vitest";
import type { SubstrateActor, SubstrateActorTemplate } from "../packages/runner/src/substrate/control.ts";
import type { ActorRun } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import type { SubstrateActorService } from "../apps/server/src/runtime/substrate/actor-service.ts";
import { buildPrivateQuestionActorPlan } from "../apps/server/src/runtime/substrate/private-question-template.ts";
import { createPrivateQuestionExecutor } from "../apps/server/src/runtime/substrate/private-question-runtime.ts";

const image = "oci.example.test/dev-agent-substrate-codex@sha256:" + "a".repeat(64);
const atespace = "authorized-project";
const review = {
  workerSelector: { pool: "allowed" }, resources: { cpuMillicores: 1500, memoryBytes: 2_147_483_648 },
  reviewOrigin: "https://callback.example.test:8443", privateQuestion: { codexImage: image },
};
const intent = { taskId: "hidden-task", runId: "run-id", targetSha: "a".repeat(40) };

function fixture(enabled = true) {
  const { template, templateVersion, rules } = buildPrivateQuestionActorPlan(atespace, review, image);
  const actual: SubstrateActorTemplate = { ...template, metadata: { ...template.metadata, uid: "template", version: "1" } };
  const actor: SubstrateActor = {
    metadata: { atespace, name: "exclusive-actor", uid: "actor-uid", version: "1" }, actorTemplate: template.metadata,
    status: { state: 2, assignedNode: "worker-node" },
  };
  const run: ActorRun & { capacityWait?: true } = {
    ...intent, actor: actor.metadata, actorTemplate: template.metadata, templateVersion, planHash: "policy",
    revision: 3, progress: { state: "running", actorUid: actor.metadata.uid, policyUid: "policy-uid" },
  };
  const control = { getActorTemplate: vi.fn(async () => actual), createActorTemplate: vi.fn(), getActor: vi.fn(async () => actor) };
  const runs = { get: vi.fn<() => Promise<ActorRun | undefined>>().mockResolvedValueOnce(undefined).mockResolvedValue(run) };
  const actors = { start: vi.fn<SubstrateActorService["start"]>().mockResolvedValue(run),
    cleanup: vi.fn<SubstrateActorService["cleanup"]>().mockResolvedValue(run) };
  const onCleanupError = vi.fn();
  const execute = createPrivateQuestionExecutor({ atespace, review: { ...review, privateQuestion: enabled ? review.privateQuestion : undefined },
    control, runs, actors, onCleanupError });
  const controller = new AbortController();
  const execution = { ...intent, signal: controller.signal, assertLive: vi.fn(async () => {}), settle: vi.fn(async () => true) };
  return { execute, run, rules, execution, controller, template, actual, actor, actors, runs, control, onCleanupError };
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("native private question Actor", () => {
  it("uses the reviewed launcher with only an empty workspace and trusted callback", () => {
    const f = fixture();
    expect(fixture(false).execute).toBeUndefined();
    expect(() => buildPrivateQuestionActorPlan(atespace, { ...review, reviewOrigin: review.reviewOrigin + "/extra" }, image)).toThrow();
    expect(() => buildPrivateQuestionActorPlan(atespace, review, "codex:latest")).toThrow();
    expect(f.template).toMatchObject({ workerSelector: { matchLabels: review.workerSelector }, snapshotConfig: {
      preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 },
    } });
    expect(f.template.containers).toEqual([{
      name: "coding-agent", image, command: ["/usr/bin/setpriv"],
      args: ["--reuid=65534", "--regid=65534", "--clear-groups", "--no-new-privs", "--", "/opt/ci-agent/private-question/entrypoint.mjs"],
      env: [{ name: "CI_AGENT_REVIEW_ORIGIN", value: review.reviewOrigin },
        { name: "NODE_EXTRA_CA_CERTS", value: "/run/ci-agent-trust/roots.pem" }],
      securityContext: { capabilities: { drop: ["ALL"], add: ["SETGID", "SETUID"] } },
      volumeMounts: [{ name: "workspace", mountPath: "/workspace" }, { name: "trust", mountPath: "/run/ci-agent-trust" }],
    }]);
    expect(f.template.volumes?.map(volume => [volume.name, volume.systemInfo?.dataSources.length])).toEqual([["workspace", 0], ["trust", 1]]);
    expect(f.rules).toEqual([{ https: { hostnames: ["callback.example.test"], ports: { numbers: [8443] }, effects: {
      replaceHeaders: [{ header: "Authorization", prefix: "Bearer ", actorJwt: {
        audiences: ["dev-agent-substrate-private-question-v1"], expirationSeconds: "300",
      } }],
    } } }]);
  });

  it("does not start on a replaced workspace even if its empty volume list would hash identically", async () => {
    const f = fixture();
    f.actual.volumes = [{ name: "workspace" }, f.template.volumes![1]!];
    await expect(f.execute!(f.execution)).rejects.toThrow("requires read-only volumes");
    expect(f.actors.start).not.toHaveBeenCalled();
    expect(f.actors.cleanup).not.toHaveBeenCalled();
  });

  it("waits on a proven capacity response for the same UID then settles and cleans that exact run", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.actors.start.mockResolvedValueOnce({ ...f.run, capacityWait: true, progress: { ...f.run.progress, state: "starting" } });
    const executed = f.execute!(f.execution);
    await vi.advanceTimersByTimeAsync(500);
    await executed;
    expect(f.actors.start).toHaveBeenCalledTimes(2);
    expect(f.actors.start.mock.calls[0]).toEqual(f.actors.start.mock.calls[1]);
    expect(f.actors.start).toHaveBeenCalledWith(expect.objectContaining({ ...intent, actorTemplate: f.template.metadata, rules: f.rules }), expect.anything(), f.execution.assertLive);
    expect(f.execution.settle).toHaveBeenCalledOnce();
    expect(f.actors.cleanup).toHaveBeenCalledOnce();
    expect(f.actors.cleanup).toHaveBeenCalledWith(intent.runId, expect.anything());
  });

  it("does not rerun a stopped Actor and performs one final check before release", async () => {
    const f = fixture();
    f.execution.settle.mockResolvedValueOnce(false);
    f.actor.status.state = 5;
    await f.execute!(f.execution);
    expect(f.execution.settle).toHaveBeenCalledTimes(2);
    expect(f.actors.start).toHaveBeenCalledOnce();
    expect(f.actors.cleanup).toHaveBeenCalledOnce();
  });

  it("does not start again after dispatch and cleans on loss of the live claim", async () => {
    const f = fixture();
    f.execution.settle.mockResolvedValueOnce(false);
    f.execution.assertLive.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("claim expired"));
    await expect(f.execute!(f.execution)).rejects.toThrow("claim expired");
    expect(f.actors.start).toHaveBeenCalledOnce();
    expect(f.actors.cleanup).toHaveBeenCalledOnce();
    expect(f.actors.cleanup).toHaveBeenCalledWith(intent.runId, expect.anything());
  });
});

it.each([56_000, 81_000])("bounds cold start at 80s and cleans only the owned run (%i ms)", async ms => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation(delay => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("expired")), delay);
    return controller.signal;
  });
  const f = fixture();
  f.actors.start.mockImplementationOnce(async (_plan, signal) => {
    await new Promise<void>((resolve, reject) => {
      setTimeout(resolve, ms);
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    });
    return f.run;
  });
  const promise = f.execute!(f.execution);
  const check = ms > 80_000 ? expect(promise).rejects.toThrow("expired") : expect(promise).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(ms);
  await check;
  expect(f.actors.start).toHaveBeenCalledOnce();
  expect(f.actors.cleanup).toHaveBeenCalledWith(intent.runId, expect.anything());
  expect(f.execution.settle).toHaveBeenCalledTimes(ms > 80_000 ? 0 : 1);
});
