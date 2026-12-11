import { describe, expect, it, vi } from "vitest";
import { SubstrateActorService, type ActorRunPlan } from "../apps/server/src/runtime/substrate/actor-service.ts";
import type { ActorRun, ActorRunStore } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import {
  SubstrateControlError, type SubstrateActor, type SubstrateControlClient, type SubstrateEgressPolicy,
} from "../packages/runner/src/substrate/control.ts";

const plan: ActorRunPlan = {
  runId: "run-1", taskId: "task-1", atespace: "team",
  actorTemplate: { atespace: "team", name: "review-v1" }, templateVersion: "v1", targetSha: "abc123",
  rules: [{ http: { hostnames: ["result.example"] } }],
};

function fixture() {
  let row: ActorRun | undefined;
  let actor: SubstrateActor | undefined;
  let policy: SubstrateEgressPolicy | undefined;
  const store: ActorRunStore = {
    reserve: async intent => row ??= { ...intent, revision: 1, progress: { state: "planned" } },
    get: async () => row,
    compareAndSet: async (_, revision, next) => {
      if (!row || row.revision !== revision) return undefined;
      row = { ...row, revision: revision + 1, progress: { ...row.progress, ...next } };
      return row;
    },
  };
  const control = {
    getActor: vi.fn(async () => actor),
    createActor: vi.fn(async (spec: Parameters<SubstrateControlClient["createActor"]>[0]) => {
      expect(row?.progress.state).toBe("creating");
      actor = {
        ...spec, metadata: { ...spec.metadata, uid: "b64fcb64-c12e-4ec6-95c5-be36e33c7902", version: "1" },
        status: { state: 4, assignedNode: "" },
      };
      return actor;
    }),
    getActorEgressPolicy: vi.fn(async () => policy),
    createActorEgressPolicy: vi.fn(async (ref: Parameters<SubstrateControlClient["createActorEgressPolicy"]>[0]) => {
      expect(row?.progress.actorUid).toBe(actor?.metadata.uid);
      policy = {
        metadata: { atespace: ref.atespace, name: "default", uid: "46006ecc-5477-4cce-a563-12061b5653cd", version: "1" },
        // Match the native default port restored into the response.
        rules: [{ http: { hostnames: ["result.example"], ports: { numbers: [80] } } }],
      };
      return policy;
    }),
    resumeActor: vi.fn(async () => {
      expect(row?.progress.policyUid).toBe(policy?.metadata.uid);
      if (!actor) throw new Error("missing fixture Actor");
      actor = { ...actor, metadata: { ...actor.metadata, version: "2" }, status: { ...actor.status, state: 2 } };
      return { actor, resumed: true };
    }),
    deleteActor: vi.fn(async (identity: Parameters<SubstrateControlClient["deleteActor"]>[0]) => {
      if (!actor) throw new Error("missing fixture Actor");
      expect(identity).toEqual(actor.metadata);
      const deleted = actor;
      actor = undefined;
      return deleted;
    }),
  };
  return { store, control, service: new SubstrateActorService(store, control),
    simulateSuspend: () => { if (actor) actor = { ...actor, status: { state: 4, assignedNode: "" } }; },
  };
}

describe("Substrate Actor service", () => {
  it("recovers a persisted Create from a lost reply without replacing the Actor", async () => {
    const { control, service } = fixture();
    const create = control.createActor.getMockImplementation()!;
    control.createActor.mockImplementationOnce(async spec => {
      await create(spec);
      throw new SubstrateControlError("CreateActor", 14);
    });
    await expect(service.start(plan)).rejects.toThrow("UNAVAILABLE");
    const recovered = await service.start(plan);
    expect(recovered.progress.state).toBe("running");
    expect(control.createActor).toHaveBeenCalledTimes(1);
    expect(control.resumeActor).toHaveBeenCalledTimes(1);
    expect((await service.cleanup(plan.runId))?.progress.state).toBe("released");
    expect(control.deleteActor).toHaveBeenCalledTimes(1);
  });

  it("retries the saved name when no Actor was created for an active run", async () => {
    const { control, service } = fixture();
    control.createActor.mockRejectedValueOnce(new SubstrateControlError("CreateActor", 14));
    await expect(service.start(plan)).rejects.toThrow("UNAVAILABLE");
    expect((await service.start(plan)).progress.state).toBe("running");
    expect(control.createActor.mock.calls[0]).toEqual(control.createActor.mock.calls[1]);
  });

  it("retains a canceled unresolved creation and prevents further launch calls", async () => {
    const { control, service } = fixture();
    control.createActor.mockRejectedValueOnce(new SubstrateControlError("CreateActor", 14));
    await expect(service.start(plan)).rejects.toThrow("UNAVAILABLE");
    expect((await service.cleanup(plan.runId))?.progress.state).toBe("cleanup");
    expect((await service.start(plan)).progress.state).toBe("cleanup");
    expect(control.createActor).toHaveBeenCalledTimes(1);
    expect(control.resumeActor).not.toHaveBeenCalled();
    expect(control.deleteActor).not.toHaveBeenCalled();
  });

  it("checks the stored policy before starting and reuses it on a capacity wait", async () => {
    const { control, service } = fixture();
    control.resumeActor.mockRejectedValueOnce(new SubstrateControlError("ResumeActor", 8));
    expect((await service.start(plan)).progress.state).toBe("starting");
    expect((await service.start(plan)).progress.state).toBe("running");
    expect(control.createActorEgressPolicy).toHaveBeenCalledTimes(1);
    expect(control.getActorEgressPolicy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("resumes the opening's exact suspended Actor after checking its saved policy", async () => {
    const { control, service, simulateSuspend } = fixture();
    const sessionPlan = { ...plan, sessionId: "session-1" };
    const assertOpening = vi.fn(async () => {});
    const first = await service.openSessionActor(sessionPlan, assertOpening);
    simulateSuspend();
    await expect(service.openSessionActor(sessionPlan, assertOpening)).resolves.toEqual(first);
    expect(control.createActor).toHaveBeenCalledTimes(1);
    expect(control.resumeActor).toHaveBeenCalledTimes(2);
    expect(control.resumeActor.mock.calls[0]).toEqual(control.resumeActor.mock.calls[1]);
    expect(control.createActorEgressPolicy).toHaveBeenCalledTimes(1);
  });

  it("fails a pending resume when the opening is revoked after identity and policy readback", async () => {
    const { control, service, simulateSuspend } = fixture();
    const sessionPlan = { ...plan, sessionId: "session-1" };
    const assertOpening = vi.fn(async () => {});
    await service.openSessionActor(sessionPlan, assertOpening);
    simulateSuspend();
    assertOpening.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Session opening changed"));
    await expect(service.openSessionActor(sessionPlan, assertOpening)).rejects.toThrow("Session opening changed");
    expect(control.resumeActor).toHaveBeenCalledTimes(1);
  });

  it("rejects a conflicting policy and does not resume the Actor", async () => {
    const { control, service } = fixture();
    control.getActorEgressPolicy.mockResolvedValueOnce({
      metadata: { atespace: "team", name: "default", uid: "other-policy", version: "1" },
      rules: [{ http: { hostnames: ["wrong.example"] } }],
    });
    await expect(service.start(plan)).rejects.toThrow("egress policy conflicts");
    expect(control.resumeActor).not.toHaveBeenCalled();
  });
});
