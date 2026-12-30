import { describe, expect, it, vi } from "vitest";
import { SubstrateActorService, type ActorRunPlan } from "../apps/server/src/runtime/substrate/actor-service.ts";
import type { ActorRun, ActorRunStore } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateReviewDispatcher } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import type { Task } from "../packages/shared/src/index.ts";
import {
  loadSubstrateControlServiceDefinition, SubstrateControlError, type SubstrateActor, type SubstrateControlClient, type SubstrateEgressPolicy,
} from "../packages/runner/src/substrate/control.ts";

const plan: ActorRunPlan = {
  runId: "run-1", taskId: "task-1", atespace: "team",
  actorTemplate: { atespace: "team", name: "review-v1" }, templateVersion: "v1", targetSha: "abc123",
  rules: [{ http: { hostnames: ["result.example"] } }],
};

const sessionPlan = { ...plan, sessionId: "session-1" };
const deadline = () => new SubstrateControlError("ResumeActor", 4);
const workerAssignment = {
  worker: { atespace: "", name: "worker-1" },
  workerNamespace: "workers", workerPool: "pool", workerPod: "pod-1", workerPodUid: "pod-uid-1",
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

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
    simulateAssigned: (worker: SubstrateActor["status"]["workerAssignment"] = workerAssignment) => {
      if (!actor) throw new Error("missing fixture Actor");
      actor = { ...actor, metadata: { ...actor.metadata, version: "2" },
        status: { state: 1, assignedNode: "node-1", lastAssignedGeneration: 1, workerAssignment: worker } };
    },
  };
}

describe("Substrate Actor service", () => {
  it("starts one ordinary review when a selected cache Tag is physically missing before reservation", async () => {
    const { store, control } = fixture();
    const getTag = vi.fn(async () => undefined);
    const actors = new SubstrateActorService(store, { ...control, getTag });
    const project = { id: 42, pathWithNamespace: "sample/visual" };
    const headSha = "a".repeat(40), baseSha = "b".repeat(40);
    const task = { id: plan.taskId, project, agent: "codex", trigger: "SLASH_REVIEW", headSha, generation: 1,
      mergeRequest: { iid: 3, sourceBranch: "topic", targetBranch: "main" }, payload: { substrateVisualVerification: "enabled" } } as Task;
    const sourceCache = { atespace: plan.atespace, name: "lost-tag", uid: "lost-uid", cacheKey: "prepared" };
    const review = new SubstrateReviewDispatcher({
      project, gitlabOrigin: "https://git.example.test", runs: store, actors,
      gitlab: { getProject: vi.fn(), getMergeRequest: async () => ({ iid: 3, state: "opened", project_id: project.id,
        source_project_id: project.id, target_branch: "main", diff_refs: { base_sha: baseSha, head_sha: headSha } }) },
      receipts: {
        stageInput: vi.fn(),
        stagedInput: async () => ({ targetSha: headSha, baseSha, targetBranch: "main", prompt: "Review",
          repositoryUrl: "https://git.example.test/sample/visual.git", browserArtifactsVersion: 1 }),
        result: async () => control.resumeActor.mock.calls.length
          ? { targetSha: headSha, status: "completed", review: { comments: [] } } : undefined,
      },
      plan: async (_task, _prior, _signal, claim) => ({ atespace: plan.atespace, rules: plan.rules,
        actorTemplate: plan.actorTemplate, templateVersion: plan.templateVersion,
        ...(claim && { sourceCache, actorTemplate: { atespace: plan.atespace, name: "prepared" } }) }),
    });
    await expect(review.dispatch(task, "owner", vi.fn(), async () => {}, new AbortController().signal))
      .resolves.toMatchObject({ status: "completed" });
    expect(getTag).toHaveBeenCalledTimes(1);
    expect(control.createActor).toHaveBeenCalledTimes(1);
    expect(control.createActor.mock.calls[0]![0].actorTemplate).toEqual(plan.actorTemplate);
    expect(control.createActor.mock.calls[0]![0].sourceTag).toBeUndefined();
    expect(control.resumeActor).toHaveBeenCalledTimes(1);
  });

  it("rotates the policy before resuming a clean stateless handoff and recovers a lost policy response", async () => {
    const { store, control, service, simulateSuspend } = fixture();
    const running = await service.start({ ...plan, reviewScope: "owner" });
    await store.compareAndSet(running.runId, running.revision, { ...running.progress, state: "parking" });
    const revertStatelessReview = vi.fn(async () => {
      simulateSuspend();
      return (await control.getActor())!;
    });
    const previous = (await control.getActorEgressPolicy())!;
    const rotated: SubstrateEgressPolicy = { metadata: { ...previous.metadata, version: "2" },
      rules: [{ https: { hostnames: ["intake.example"] } }] };
    const replaceSuspendedActorEgressPolicy = vi.fn(async () => {
      control.getActorEgressPolicy.mockResolvedValue(rotated);
      throw new SubstrateControlError("UpdateActorEgressPolicy", 14);
    });
    const next = new SubstrateActorService(store, { ...control, revertStatelessReview, replaceSuspendedActorEgressPolicy });
    const signal = new AbortController().signal;
    await next.parkReview(running.runId, signal);
    const parked = (await store.get(running.runId))!;
    expect(parked.progress.state).toBe("parked");
    await store.compareAndSet(parked.runId, parked.revision, { ...parked.progress, state: "rotating" });
    const launch = () => next.start({ ...plan, reviewScope: "owner", rules: rotated.rules }, signal, async () => {});
    await expect(launch()).rejects.toThrow("UNAVAILABLE");
    expect(control.resumeActor).toHaveBeenCalledTimes(1);
    expect((await launch()).progress).toEqual(running.progress);
    expect(control.resumeActor).toHaveBeenCalledTimes(2);
    expect(replaceSuspendedActorEgressPolicy).toHaveBeenCalledTimes(1);
    expect(control.createActor).toHaveBeenCalledTimes(1);
  });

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
    control.resumeActor.mockRejectedValueOnce(new SubstrateControlError("ResumeActor", 8))
      .mockRejectedValueOnce(new SubstrateControlError("ResumeActor", 8));
    const first = await service.start(plan);
    const second = await service.start(plan);
    expect(first).toMatchObject({ capacityWait: true, progress: { state: "starting" } });
    expect(second).toEqual(first);
    const ready = await service.start(plan);
    expect(ready.progress).toMatchObject({ state: "running", actorUid: first.progress.actorUid });
    expect(ready.capacityWait).toBeUndefined();
    expect(control.createActor).toHaveBeenCalledOnce();
    expect(control.resumeActor.mock.calls).toEqual(Array(3).fill(control.resumeActor.mock.calls[0]));
    expect(control.createActorEgressPolicy).toHaveBeenCalledTimes(1);
    expect(control.getActorEgressPolicy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("defers new Worker allocation but reconciles an assigned prewarm when another review is waiting", async () => {
    const { control, service, simulateAssigned } = fixture();
    const waiting = vi.fn().mockResolvedValue(true);
    const start = () => service.start(plan, undefined, undefined, waiting);
    await expect(start()).resolves.toMatchObject({ capacityWait: true, progress: { state: "starting" } });
    expect(control.resumeActor).not.toHaveBeenCalled();
    waiting.mockResolvedValueOnce(false);
    control.resumeActor.mockImplementationOnce(async () => {
      simulateAssigned();
      return { actor: (await control.getActor())!, resumed: true };
    });
    await expect(start()).resolves.toMatchObject({ progress: { state: "starting" } });
    await expect(start()).resolves.toMatchObject({ progress: { state: "starting" } });
    const assigned = (await control.getActor())!;
    control.getActor.mockResolvedValue({ ...assigned, status: { ...assigned.status, state: 2 } });
    await expect(start()).resolves.toMatchObject({ progress: { state: "running" } });
    expect(waiting).toHaveBeenCalledTimes(2);
    expect(control.resumeActor).toHaveBeenCalledOnce();
    expect(control.createActor).toHaveBeenCalledOnce();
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

  it("re-enters a timed-out resume once without a concurrent attachment dispatching again", async () => {
    const { control, service, simulateAssigned } = fixture();
    const assigned = deferred();
    const release = deferred();
    const owner = vi.fn(async () => {});
    control.resumeActor.mockImplementationOnce(async () => {
      simulateAssigned();
      assigned.resolve();
      await release.promise;
      throw deadline();
    });

    const first = service.openSessionActor(sessionPlan, owner);
    await assigned.promise;
    try {
      await expect(service.openSessionActor(sessionPlan, owner)).resolves.toBeUndefined();
      expect(control.resumeActor).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
    }
    await expect(first).resolves.toMatchObject({ status: { state: 2, workerAssignment } });
    expect(control.resumeActor).toHaveBeenCalledTimes(2);
    expect(control.resumeActor.mock.calls[0]).toEqual(control.resumeActor.mock.calls[1]);
    expect(control.createActor).toHaveBeenCalledTimes(1);
    expect(control.createActorEgressPolicy).toHaveBeenCalledTimes(1);
  });

  it("does not retry on a late deadline after the Actor became running", async () => {
    const { control, service } = fixture();
    const complete = control.resumeActor.getMockImplementation()!;
    control.resumeActor.mockImplementationOnce(async () => {
      await complete();
      throw deadline();
    });
    await expect(service.openSessionActor(sessionPlan, async () => {})).resolves.toMatchObject({ status: { state: 2 } });
    expect(control.resumeActor).toHaveBeenCalledTimes(1);
  });

  it("fails closed without a known worker pod UID", async () => {
    const { control, service, simulateAssigned } = fixture();
    control.resumeActor.mockImplementationOnce(async () => {
      simulateAssigned({ ...workerAssignment, workerPodUid: "" });
      throw deadline();
    });
    await expect(service.openSessionActor(sessionPlan, async () => {})).rejects.toThrow("DEADLINE_EXCEEDED");
    expect(control.resumeActor).toHaveBeenCalledTimes(1);
  });

  it("does not retry after the Worker pod or assignment changes during readback", async () => {
    const { control, service, simulateAssigned } = fixture();
    const readPolicy = control.getActorEgressPolicy.getMockImplementation()!;
    control.resumeActor.mockImplementationOnce(async () => {
      simulateAssigned();
      control.getActorEgressPolicy.mockImplementationOnce(async () => {
        simulateAssigned({ ...workerAssignment, workerPodUid: "other-worker-pod" });
        return readPolicy();
      });
      throw deadline();
    });
    await expect(service.openSessionActor(sessionPlan, async () => {})).rejects.toThrow("DEADLINE_EXCEEDED");
    expect(control.resumeActor).toHaveBeenCalledTimes(1);
  });

  it("refuses to publish a recovered Actor with a different assignment", async () => {
    const { control, service, simulateAssigned, store } = fixture();
    const complete = control.resumeActor.getMockImplementation()!;
    control.resumeActor.mockImplementationOnce(async () => {
      simulateAssigned();
      throw deadline();
    }).mockImplementationOnce(async () => {
      simulateAssigned({ ...workerAssignment, workerPodUid: "other-worker-pod" });
      return complete();
    });
    await expect(service.openSessionActor(sessionPlan, async () => {})).rejects.toThrow("DEADLINE_EXCEEDED");
    expect((await store.get(sessionPlan.runId))?.progress.state).toBe("starting");
  });

  it("limits recovery to a single additional Resume after a repeated deadline", async () => {
    const { control, service, simulateAssigned } = fixture();
    control.resumeActor.mockImplementationOnce(async () => {
      simulateAssigned();
      throw deadline();
    }).mockRejectedValueOnce(deadline());
    const owner = async () => {};
    await expect(service.openSessionActor(sessionPlan, owner)).rejects.toThrow("after one recovery attempt");
    await expect(service.openSessionActor(sessionPlan, owner)).resolves.toBeUndefined();
    expect(control.resumeActor).toHaveBeenCalledTimes(2);
  });

  it("does not retry once the caller's opening is revoked", async () => {
    const { control, service, simulateAssigned } = fixture();
    let revoked = false;
    control.resumeActor.mockImplementationOnce(async () => {
      simulateAssigned();
      revoked = true;
      throw deadline();
    });
    await expect(service.openSessionActor(sessionPlan, async () => {
      if (revoked) throw new Error("Session opening changed");
    })).rejects.toThrow("Session opening changed");
    expect(control.resumeActor).toHaveBeenCalledTimes(1);
  });

  it("does not retry after the enclosing launch is canceled", async () => {
    const { control, service, simulateAssigned } = fixture();
    const abort = new AbortController();
    control.resumeActor.mockImplementationOnce(async () => {
      simulateAssigned();
      abort.abort(new Error("launch canceled"));
      throw deadline();
    });
    await expect(service.openSessionActor(sessionPlan, async () => {}, abort.signal)).rejects.toThrow("launch canceled");
    expect(control.resumeActor).toHaveBeenCalledTimes(1);
  });

  it("keeps a terminal cleanup authoritative if it starts after the recovery read", async () => {
    const { control, service, simulateAssigned, store } = fixture();
    const readPolicy = control.getActorEgressPolicy.getMockImplementation()!;
    control.resumeActor.mockImplementationOnce(async () => {
      simulateAssigned();
      control.getActorEgressPolicy.mockImplementationOnce(async () => {
        const current = (await store.get(sessionPlan.runId))!;
        await store.compareAndSet(current.runId, current.revision, { ...current.progress, state: "cleanup" });
        return readPolicy();
      });
      throw deadline();
    });
    await expect(service.openSessionActor(sessionPlan, async () => {})).rejects.toThrow("Session Actor opening changed");
    expect(control.resumeActor).toHaveBeenCalledTimes(1);
  });

  it("rejects a saved HTTPS rule with an unexpected v1.1 client certificate", async () => {
    const { control, service } = fixture();
    const rpc = loadSubstrateControlServiceDefinition().GetActorEgressPolicy!;
    const https = { hostnames: ["result.example"] };
    const policy = rpc.responseDeserialize(rpc.responseSerialize({
      metadata: { atespace: "team", name: "default", uid: "other-policy", version: "1" },
      rules: [{ https: { ...https, tlsEffects: {} } }],
    })) as SubstrateEgressPolicy;
    control.getActorEgressPolicy.mockResolvedValueOnce(policy);
    await expect(service.start({ ...plan, rules: [{ https }] })).rejects.toThrow("unexpected TLS credentials");
    expect(control.resumeActor).not.toHaveBeenCalled();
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
