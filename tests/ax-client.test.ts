import * as grpc from "@grpc/grpc-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AxClient, loadAxServiceDefinition, type AxTask } from "../packages/runner/src/ax/client.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { AxDeterministicRefusalError, AxWorkerCapacityWaitError } from "../apps/server/src/runtime/ax/task/refusal.ts";
import { ensureTaskAxSandbox, taskAxSandboxIncarnation, taskAxSandboxRef } from "../apps/server/src/runtime/ax/task/sandbox.ts";
import { ensureAxWorkerSandbox } from "../apps/server/src/runtime/ax/worker-runtime.ts";

describe("AX control protocol over real gRPC", () => {
  let server: grpc.Server;
  let client: AxClient;
  const tasks = new Map<string, AxTask>();
  const created = vi.fn();
  const deleted = vi.fn();
  const resumed = vi.fn();
  const resumeError = vi.fn<(task: AxTask) => { code: number; details: string } | undefined>();
  const queried = vi.fn();
  const templateUid = "c21d6b1b-cc90-4dc4-aa02-7abfa3d44975";
  const actorUid = "bcb3dfbb-5941-43de-97ba-893257889f89";
  const task = (): AxTask => ({
    apiVersion: "ax.io/v1alpha1",
    kind: "Task",
    metadata: { name: "ci-agent-task-1", atespace: "ci-agent" },
    spec: {
      image: "runner@sha256:123",
      command: ["sleep", "infinity"],
      workspaces: [{ name: "repo", path: "/workspace/repo" }],
      resources: { requests: { cpu: "2", memory: "4Gi" }, limits: { cpu: "4", memory: "4Gi" } },
      debug: true,
    },
  });
  const pinnedTask = (): AxTask => {
    const requested = task();
    delete requested.spec.workspaces;
    requested.spec.pinnedActorTemplateName = "prepared-reference";
    requested.spec.pinnedActorTemplateUid = templateUid;
    return requested;
  };

  beforeEach(async () => {
    tasks.clear();
    created.mockReset();
    deleted.mockReset();
    resumed.mockReset();
    resumeError.mockReset();
    queried.mockReset();
    server = new grpc.Server();
    server.addService(loadAxServiceDefinition(), {
      GetTask: (call: grpc.ServerUnaryCall<{ name: string }, AxTask>, done: grpc.sendUnaryData<AxTask>) => {
        queried(call.request.name);
        const current = tasks.get(call.request.name);
        done(current ? null : { code: grpc.status.NOT_FOUND, details: "missing" }, current);
      },
      CreateTask: (call: grpc.ServerUnaryCall<{ task: AxTask }, AxTask>, done: grpc.sendUnaryData<AxTask>) => {
        if (call.request.task.spec.workerOptIn) call.request.task.status = { ...call.request.task.status, workerOptIn: call.request.task.spec.workerOptIn };
        created(call.request.task);
        if (tasks.has(call.request.task.metadata.name)) {
          done({ code: grpc.status.ALREADY_EXISTS, details: "already created" });
          return;
        }
        tasks.set(call.request.task.metadata.name, call.request.task);
        done(null, call.request.task);
      },
      DeleteTask: (call: grpc.ServerUnaryCall<{ name: string }, unknown>, done: grpc.sendUnaryData<unknown>) => {
        deleted(call.request.name);
        const removed = tasks.delete(call.request.name);
        done(removed ? null : { code: grpc.status.NOT_FOUND, details: "missing" }, {});
      },
      SuspendTask: (call: grpc.ServerUnaryCall<{ name: string }, AxTask>, done: grpc.sendUnaryData<AxTask>) => {
        const current = tasks.get(call.request.name)!;
        current.status = { phase: "Suspended", conditions: [{ type: "Ready", status: "False" }] };
        done(null, current);
      },
      ResumeTask: (call: grpc.ServerUnaryCall<{ name: string }, AxTask>, done: grpc.sendUnaryData<AxTask>) => {
        resumed(call.request.name, call.getDeadline());
        const current = tasks.get(call.request.name)!;
        const failure = resumeError(current);
        if (failure) return done(failure);
        current.status = { ...current.status, phase: "Running", conditions: [{ type: "Ready", status: "True" }] };
        done(null, current);
      },
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, value) => {
        if (error) reject(error);
        else resolve(value);
      });
    });
    client = new AxClient({ address: `127.0.0.1:${port}`, insecure: true, rpcTimeoutMs: 1_000 });
  });

  afterEach(() => {
    client.close();
    server.forceShutdown();
  });

  it.each(["wrapped", "direct", "other-inner-error", "wrong-condition", "wrong-route"] as const)(
    "sorts capacity from a real ResumeTask status and GetTask observation (%s)", async mode => {
      const store = new InMemoryStore();
      const record = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex",
        project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
      await store.claimProcessTask({ taskId: record.id, runOwner: "owner", now: new Date().toISOString(),
        claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
      created.mockImplementation(request => { request.status = { phase: "Suspended" }; });
      resumeError.mockImplementation(sandbox => {
        const ref = sandbox.metadata;
        const detail = `resuming actor ${ref.atespace}/${ref.name}: rpc error: code = ResourceExhausted desc = no free workers available`;
        sandbox.status = { phase: "Failed", conditions: [{ type: "Ready", status: "False",
          reason: mode === "wrong-condition" ? "ActorEnsureFailed" : "ActorResumeFailed", message: detail }] };
        if (mode === "wrong-route") sandbox.metadata = { ...ref, atespace: "other-atespace" };
        return mode === "direct" ? { code: grpc.status.RESOURCE_EXHAUSTED, details: "no free workers available" }
          : { code: grpc.status.INTERNAL, details: mode === "other-inner-error" ? "resuming task on substrate: snapshot restore failed"
            : `resuming task on substrate: resuming actor: ${detail}` };
      });
      const caught = await ensureTaskAxSandbox({ store, taskId: record.id, runOwner: "owner", client,
        atespace: "ci-agent", image: "runner:test", timeoutMs: 1000 }).catch(error => error);
      if (mode === "wrapped" || mode === "direct") {
        expect(caught).toBeInstanceOf(AxWorkerCapacityWaitError);
        expect(caught.cause).toMatchObject({ code: mode === "wrapped" ? 13 : 8,
          details: expect.stringContaining("no free workers available") });
      } else {
        expect(caught).not.toBeInstanceOf(AxWorkerCapacityWaitError);
        expect(caught).toMatchObject({ code: 13 });
      }
      expect(resumed).toHaveBeenCalledOnce();
      expect(queried).toHaveBeenCalledTimes(2);
      expect((await store.getTask(record.id))?.runnerExecution).toBeUndefined();
    });

  it.each(["confirmed", "missing marker", "replacement"] as const)("reads the confirmed startup receipt after a real gRPC deadline (%s)", async mode => {
    const store = new InMemoryStore();
    const record = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" },
      mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, payload: {} });
    await store.claimProcessTask({ taskId: record.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    const incarnation = { id: "startup-incarnation", created: { seconds: "1796688000", nanos: 100 } };
    created.mockImplementation((requested: AxTask) => {
      requested.metadata.creationTimestamp = { ...incarnation.created };
      requested.status = { phase: "Suspended", id: incarnation.id };
    });
    resumeError.mockImplementation(sandbox => {
      if (mode === "replacement") sandbox.metadata.creationTimestamp = { ...incarnation.created, nanos: 101 };
      sandbox.status = { phase: "Failed", id: incarnation.id, conditions: mode === "missing marker" ? []
        : [{ type: "ResumeFailureConfirmed", status: "True", reason: "OriginalActorReleased" }] };
      return { code: grpc.status.DEADLINE_EXCEEDED, details: "synthetic nested startup deadline" };
    });
    const stopped = await ensureAxWorkerSandbox({ client, atespace: "ci-agent", image: "runner:test", timeoutMs: 2_000 }, store,
      { taskId: record.id, runOwner: "owner" }).catch(error => error);
    expect(taskAxSandboxIncarnation((await store.getTask(record.id))!)).toEqual(incarnation);
    if (mode === "confirmed") expect(stopped).toBeInstanceOf(AxDeterministicRefusalError);
    else if (mode === "missing marker") expect(stopped).toMatchObject({ code: grpc.status.DEADLINE_EXCEEDED });
    else expect(stopped.message).toContain("AX sandbox incarnation");
    expect(resumed).toHaveBeenCalledOnce();
    expect(queried).toHaveBeenCalledTimes(2);
    expect(deleted).not.toHaveBeenCalled();
  });

  it("round-trips the pinned schema and reuses an identical launch after restart", async () => {
    const requested = task();
    const result = await client.ensureTask(requested);
    expect(result.metadata).toMatchObject(requested.metadata);
    expect(result.spec).toMatchObject(requested.spec);
    expect(await client.ensureTask(requested)).toEqual(result);
    expect(created).toHaveBeenCalledTimes(1);
  });

  it("requires a server acknowledgment and persisted worker opt-in over real gRPC", async () => {
    const requested = task(); requested.spec.workerOptIn = "strict-business-1";
    const actual = await client.ensureTask(requested);
    expect(actual.spec.workerOptIn).toBe("strict-business-1");
    expect(actual.status?.workerOptIn).toBe("strict-business-1");
    expect(queried).toHaveBeenCalledTimes(2);
    await expect(client.ensureTask({ ...requested, spec: { ...requested.spec, workerOptIn: "different-pool" } })).rejects.toThrow("different launch configuration");
    expect(created).toHaveBeenCalledOnce();
  });

  it("requires the explicit template and original Actor over real gRPC before resuming", async () => {
    const requested = pinnedTask();
    created.mockImplementation((saved: AxTask) => {
      saved.status = { actor: saved.metadata.name, pinnedActorUid: actorUid, phase: "Suspended" };
    });
    const admitted = await client.ensureTask(requested);
    expect(admitted).toMatchObject({ spec: requested.spec, status: { pinnedActorUid: actorUid } });
    expect(queried).toHaveBeenCalledTimes(2);
    await expect(client.resumePinnedTask(requested, actorUid)).resolves.toMatchObject({
      status: { phase: "Running", pinnedActorUid: actorUid },
    });

    const saved = tasks.get(requested.metadata.name)!;
    saved.status!.pinnedActorUid = "2507aafb-f057-4f18-9b63-a849c7b63ceb";
    await expect(client.resumePinnedTask(requested, actorUid)).rejects.toThrow("changed before resume");
    expect(resumed).toHaveBeenCalledOnce();
  });

  it("does not resume a paired Session through the legacy Control RPC", async () => {
    const requested = pinnedTask();
    created.mockImplementation((saved: AxTask) => {
      saved.status = { actor: saved.metadata.name, pinnedActorUid: actorUid, phase: "Suspended" };
    });
    await client.ensureTask(requested);
    await expect(client.resumeBorrowedSessionTask(requested, actorUid)).rejects.toMatchObject({ code: grpc.status.UNIMPLEMENTED });
    expect(resumed).not.toHaveBeenCalled();
  });

  it("rejects a pinned task from a control plane that echoes the spec without acknowledging the Actor", async () => {
    await expect(client.ensureTask(pinnedTask())).rejects.toThrow("pinned Actor is not acknowledged");
    expect(created).toHaveBeenCalledOnce();
    expect(resumed).not.toHaveBeenCalled();
  });

  it("does not recreate a missing Task once the application has saved its pinned Actor", async () => {
    await expect(client.ensureTask(pinnedTask(), { pinnedActorUid: actorUid })).rejects.toThrow("saved pinned Actor is unavailable");
    expect(created).not.toHaveBeenCalled();
  });

  it("saves an MR sandbox incarnation before resume and refuses a replacement under the same name", async () => {
    const store = new InMemoryStore();
    const record = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex",
      project: { id: 1, pathWithNamespace: "test/ax" },
      mergeRequest: { iid: 1, title: "MR", sourceBranch: "feature", targetBranch: "main" }, payload: {} });
    await store.claimProcessTask({ taskId: record.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    const incarnation = { id: "ax-task-id", created: { seconds: "1796000000", nanos: 7 } };
    created.mockImplementation((request: AxTask) => {
      request.metadata.creationTimestamp = { ...incarnation.created };
      request.status = { id: incarnation.id, phase: "Suspended" };
    });
    let atResume: ReturnType<typeof store.getTask> | undefined;
    resumed.mockImplementation(() => { atResume = store.getTask(record.id); });
    const runtime = { client, atespace: "ci-agent", image: "runner:test", timeoutMs: 1_000 };
    const input = { taskId: record.id, runOwner: "owner" };

    const ref = await ensureAxWorkerSandbox(runtime, store, input);
    expect(taskAxSandboxIncarnation((await atResume)!)).toEqual(incarnation);
    expect(await ensureAxWorkerSandbox(runtime, store, input)).toEqual(ref);

    const remote = tasks.get(ref.name)!;
    remote.metadata.creationTimestamp = { ...incarnation.created, nanos: 8 };
    await expect(ensureAxWorkerSandbox(runtime, store, input)).rejects.toMatchObject({ reason: "recovery" });
    tasks.delete(ref.name);
    await expect(ensureAxWorkerSandbox(runtime, store, input)).rejects.toMatchObject({ reason: "recovery" });
    expect(created).toHaveBeenCalledOnce();
    expect(resumed).toHaveBeenCalledOnce();
    expect(taskAxSandboxIncarnation((await store.getTask(record.id))!)).toEqual(incarnation);
  });

  it("rejects an older server that echoes the spec without its own acknowledgment", async () => {
    const store = new InMemoryStore();
    const record = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: record.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    created.mockImplementation(request => { request.status = { phase: "Suspended" }; });
    await expect(ensureTaskAxSandbox({ store, taskId: record.id, runOwner: "owner", client,
      atespace: "ci-agent", image: "runner:test", timeoutMs: 1000, workerOptIn: "strict-business-1" })).rejects.toThrow("not acknowledged");
    expect(created).toHaveBeenCalledOnce();
    expect(resumed).not.toHaveBeenCalled();
    expect((await store.getTask(record.id))!.payload).toMatchObject({ runnerSandbox: { workerOptIn: "strict-business-1" } });
  });

  it.each(["placement", "acknowledgment"])("rejects a matching Create reply when durable Get drops the %s", async change => {
    const requested = task(); requested.spec.workerOptIn = "strict-business-1";
    server.removeService(loadAxServiceDefinition());
    server.addService(loadAxServiceDefinition(), {
      GetTask: (call: grpc.ServerUnaryCall<{ name: string }, AxTask>, done: grpc.sendUnaryData<AxTask>) => {
        const current = tasks.get(call.request.name);
        done(current ? null : { code: grpc.status.NOT_FOUND }, current);
      },
      CreateTask: (call: grpc.ServerUnaryCall<{ task: AxTask }, AxTask>, done: grpc.sendUnaryData<AxTask>) => {
        const reply = { ...call.request.task, status: { workerOptIn: requested.spec.workerOptIn } };
        const persisted = structuredClone(reply);
        if (change === "placement") delete persisted.spec.workerOptIn;
        else delete persisted.status.workerOptIn;
        tasks.set(reply.metadata.name, persisted); created(reply);
        done(null, reply);
      },
    });
    await expect(client.ensureTask(requested)).rejects.toThrow(change === "placement" ? "different launch configuration" : "not acknowledged");
    expect(created).toHaveBeenCalledOnce(); expect(resumed).not.toHaveBeenCalled();
  });

  it.each(["bad/value", "trailing-", " leading", "x".repeat(64), "bad\nvalue", null])("rejects malformed worker opt-in %j before any RPC", async value => {
    const requested = task(); requested.spec.workerOptIn = value as string;
    await expect(client.ensureTask(requested)).rejects.toThrow("Kubernetes label value");
    expect(queried).not.toHaveBeenCalled(); expect(created).not.toHaveBeenCalled();
  });

  it("resumes the pinned server suspended initial state and reuses a running sandbox after a lost resume reply", async () => {
    const store = new InMemoryStore();
    const record = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: record.id, runOwner: "old", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    created.mockImplementation((request: AxTask) => {
      request.status = { phase: "Suspended", conditions: [{ type: "Ready", status: "False" }] };
    });
    const input = { store, taskId: record.id, runOwner: "old", atespace: "ci-agent", image: "runner@sha256:123", timeoutMs: 2_000 };
    const before = Date.now();
    await expect(ensureTaskAxSandbox({ ...input, client: {
      getTask: client.getTask.bind(client), ensureTask: client.ensureTask.bind(client), waitForReady: client.waitForReady.bind(client),
      resumeTask: async (ref, options) => {
        await client.resumeTask(ref, options);
        throw new Error("lost resume reply");
      },
    } })).rejects.toThrow("lost resume reply");
    const ref = taskAxSandboxRef((await store.getTask(record.id))!);
    expect(resumed).toHaveBeenCalledOnce();
    expect(resumed.mock.calls[0]?.[0]).toBe(ref.name);
    const rpcDeadline = new Date(resumed.mock.calls[0]?.[1]).getTime();
    expect(rpcDeadline).toBeGreaterThan(before + 1_000);
    expect(rpcDeadline).toBeLessThan(before + 2_100);
    await store.updateTask(record.id, { runOwner: "new" });
    expect(await ensureTaskAxSandbox({ ...input, runOwner: "new", client })).toEqual(ref);
    expect(created).toHaveBeenCalledOnce();
    expect(resumed).toHaveBeenCalledOnce();
  });

  it("records the sandbox before CreateTask and recovers a lost reply through the same real gRPC resource", async () => {
    const store = new InMemoryStore();
    const record = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" },
      mergeRequest: { iid: 1, title: "MR", sourceBranch: "feature", targetBranch: "main" }, payload: {} });
    await store.claimProcessTask({ taskId: record.id, runOwner: "old", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    let observed: ReturnType<typeof store.getTask> | undefined;
    created.mockImplementation((request: AxTask) => {
      observed = store.getTask(record.id);
      request.metadata.creationTimestamp = { seconds: "1796000000", nanos: 7 };
      request.status = { id: "ax-task-id", phase: "Running", conditions: [{ type: "Ready", status: "True" }] };
    });
    const input = { store, taskId: record.id, runOwner: "old", atespace: "ci-agent", image: `runner@sha256:${"a".repeat(64)}`, resources: { requests: { cpu: "2", memory: "4Gi" }, limits: { cpu: "4", memory: "8Gi" } }, timeoutMs: 1000 };
    await expect(ensureTaskAxSandbox({ ...input, client: { getTask: client.getTask.bind(client), resumeTask: client.resumeTask.bind(client), waitForReady: client.waitForReady.bind(client), ensureTask: async (request) => {
      await client.ensureTask(request);
      throw new Error("lost create reply");
    } } })).rejects.toThrow("lost create reply");
    const saved = (await observed)!;
    const ref = taskAxSandboxRef(saved);
    expect(created.mock.calls[0]?.[0]).toMatchObject({ metadata: ref,
      spec: { image: input.image, command: ["sleep", "infinity"], debug: true, resources: input.resources } });
    expect((saved.payload as { runnerSandbox: unknown }).runnerSandbox).toMatchObject({ resources: input.resources });
    expect(created.mock.calls[0]?.[0].spec.env ?? []).toEqual([]);
    await store.updateTask(record.id, { runOwner: "new" });
    const upgraded = { ...input, runOwner: "new", client, image: `runner@sha256:${"b".repeat(64)}` };
    expect(await ensureAxWorkerSandbox(upgraded, store, { taskId: record.id, runOwner: "new" })).toEqual(ref);
    expect(created).toHaveBeenCalledOnce();
    expect((await client.getTask(ref))!.spec.image).toBe(input.image);
    expect((await store.getTask(record.id))!.payload).toEqual(saved.payload);
    expect(taskAxSandboxIncarnation((await store.getTask(record.id))!)).toBeUndefined();
    await expect(ensureTaskAxSandbox({ ...input, runOwner: "new", client, atespace: "another" })).rejects.toThrow("runtime configuration");
    await expect(ensureTaskAxSandbox({ ...input, runOwner: "new", client, resources: undefined })).rejects.toThrow("runtime configuration");
    await expect(ensureTaskAxSandbox({ ...input, runOwner: "new", client, resources: { limits: { memory: "16Gi" } } })).rejects.toThrow("runtime configuration");
    expect(created).toHaveBeenCalledOnce();
    tasks.get(ref.name)!.spec.image = upgraded.image;
    await expect(ensureTaskAxSandbox(upgraded)).rejects.toThrow("different launch configuration");
    expect(created).toHaveBeenCalledOnce();
    await store.updateTask(record.id, { runClaimUntil: new Date(0).toISOString() });
    await expect(ensureTaskAxSandbox({ ...input, runOwner: "new", client })).rejects.toThrow("live Task claim");
  });

  it.each(["runner:latest", "runner@sha256:123"])("refuses a changed default for the mutable or malformed saved image %s", async image => {
    const store = new InMemoryStore();
    const record = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: record.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    created.mockImplementation((request: AxTask) => { request.status = { phase: "Running", conditions: [{ type: "Ready", status: "True" }] }; });
    const input = { store, taskId: record.id, runOwner: "owner", client, atespace: "ci-agent", image, timeoutMs: 1000 };
    await ensureTaskAxSandbox(input);
    const before = await store.getTask(record.id);
    await expect(ensureTaskAxSandbox({ ...input, image: `runner@sha256:${"b".repeat(64)}` })).rejects.toThrow("runtime configuration");
    expect(await store.getTask(record.id)).toEqual(before);
    expect(created).toHaveBeenCalledOnce();
  });

  it("uses the current image default when a new Task has no saved launch", async () => {
    const store = new InMemoryStore(), image = `runner@sha256:${"b".repeat(64)}`;
    const record = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: record.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    created.mockImplementation((request: AxTask) => { request.status = { phase: "Running", conditions: [{ type: "Ready", status: "True" }] }; });
    const ref = await ensureTaskAxSandbox({ store, taskId: record.id, runOwner: "owner", client, atespace: "ci-agent", image, timeoutMs: 1000 });
    expect(created).toHaveBeenCalledOnce();
    expect(created.mock.calls[0]![0].spec.image).toBe(image);
    expect((await client.getTask(ref))!.spec.image).toBe(image);
    expect((await store.getTask(record.id))!.payload).toMatchObject({ runnerSandbox: { image } });
  });

  it("refuses to adopt an existing task with another command, image, environment or workspace", async () => {
    await client.ensureTask(task());
    for (const patch of [
      { image: "other:latest" },
      { command: ["sh", "-c", "git push"] },
      { env: [{ name: "CREDENTIAL_ID", value: "different" }] },
      { workspaces: [{ name: "other-repo" }] },
      { resources: { limits: { memory: "8Gi" } } },
      { debug: false },
    ]) {
      await expect(client.ensureTask({ ...task(), spec: { ...task().spec, ...patch } }))
        .rejects.toThrow("different launch configuration");
    }
    expect(created).toHaveBeenCalledTimes(1);
  });

  it("creates once when concurrent workers race on the same task name", async () => {
    const results = await Promise.all([client.ensureTask(task()), client.ensureTask(task())]);
    expect(results[0]).toEqual(results[1]);
    expect(tasks.size).toBe(1);
  });

  it("recovers a create whose reply was lost, without creating another task", async () => {
    server.removeService(loadAxServiceDefinition());
    server.addService(loadAxServiceDefinition(), {
      GetTask: (call: grpc.ServerUnaryCall<{ name: string }, AxTask>, done: grpc.sendUnaryData<AxTask>) => {
        const current = tasks.get(call.request.name);
        done(current ? null : { code: grpc.status.NOT_FOUND }, current);
      },
      CreateTask: (call: grpc.ServerUnaryCall<{ task: AxTask }, AxTask>, done: grpc.sendUnaryData<AxTask>) => {
        created(call.request.task);
        tasks.set(call.request.task.metadata.name, call.request.task);
        done({ code: grpc.status.UNAVAILABLE, details: "reply lost" });
      },
    });
    expect((await client.ensureTask(task())).metadata.name).toBe(task().metadata.name);
    expect(created).toHaveBeenCalledTimes(1);
  });

  it("propagates an unavailable control plane instead of treating it as a missing task", async () => {
    server.forceShutdown();
    const onInitialLookupError = vi.fn();
    await expect(client.ensureTask(task(), { onInitialLookupError })).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE });
    expect(onInitialLookupError).toHaveBeenCalledOnce();
    expect(created).not.toHaveBeenCalled();
  });

  it("does not report a lookup-only failure when a create was already dispatched", async () => {
    const onInitialLookupError = vi.fn();
    const lookup = vi.spyOn(client, "getTask").mockResolvedValueOnce(undefined)
      .mockRejectedValue(Object.assign(new Error("placement lookup unavailable"), { code: grpc.status.UNAVAILABLE }));
    await expect(client.ensureTask({ ...task(), spec: { ...task().spec, workerOptIn: "pool" } }, { onInitialLookupError }))
      .rejects.toMatchObject({ code: grpc.status.UNAVAILABLE });
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(created).toHaveBeenCalledOnce();
    expect(onInitialLookupError).not.toHaveBeenCalled();
  });

  it("rejects malformed identities before any RPC", async () => {
    for (const name of ["", "../task", "UPPER", "task/other", "-task", "task-", "x".repeat(64)]) {
      await expect(client.ensureTask({ ...task(), metadata: { ...task().metadata, name } }))
        .rejects.toThrow("RFC 1123");
    }
    expect(created).not.toHaveBeenCalled();
  });

  it("waits for Ready=True and Running rather than WorkspaceReady or stale Ready alone", async () => {
    const requested = task();
    const current = await client.ensureTask(requested);
    current.status = { phase: "Running", conditions: [{ type: "WorkspaceReady", status: "True" }] };
    tasks.set(current.metadata.name, current);
    await expect(client.waitForReady(requested.metadata, { timeoutMs: 50, pollMs: 5 })).rejects.toBeDefined();
    current.status = { phase: "Pending", conditions: [{ type: "Ready", status: "True" }] };
    await expect(client.waitForReady(requested.metadata, { timeoutMs: 50, pollMs: 5 })).rejects.toBeDefined();
    current.status.phase = "Running";
    expect((await client.waitForReady(requested.metadata, { timeoutMs: 1_000 })).status?.phase).toBe("Running");
  });

  it.each(["Failed", "Terminating", "Suspended"])("surfaces %s rather than claiming completion", async (phase) => {
    const current = await client.ensureTask(task());
    current.status = { phase };
    tasks.set(current.metadata.name, current);
    await expect(client.waitForReady(current.metadata, { timeoutMs: 1_000 })).rejects.toThrow(phase);
  });

  it("round-trips suspend/resume on the same Task through a controlled gRPC server without recreating it", async () => {
    const current = await client.ensureTask(task());
    expect((await client.suspendTask(current.metadata)).status?.phase).toBe("Suspended");
    expect((await client.resumeTask(current.metadata)).status?.phase).toBe("Running");
    expect(created).toHaveBeenCalledTimes(1);
  });

  it("gives SuspendTask the caller's deadline instead of the short RPC default", async () => {
    server.removeService(loadAxServiceDefinition());
    const deadlines: number[] = [];
    server.addService(loadAxServiceDefinition(), {
      SuspendTask: (call: grpc.ServerUnaryCall<{ name: string }, AxTask>, done: grpc.sendUnaryData<AxTask>) => {
        deadlines.push(Number(call.getDeadline()) - Date.now());
        done(null, { ...task(), status: { phase: "Suspended" } });
      },
    });
    await client.suspendTask(task().metadata, { timeoutMs: 300_000 });
    await client.suspendTask(task().metadata);
    expect(deadlines[0]).toBeGreaterThan(200_000);
    expect(deadlines[1]).toBeLessThan(60_000);
    await expect(client.suspendTask(task().metadata, { timeoutMs: 0 })).rejects.toThrow("AX suspend timeoutMs must be a positive integer");
  });

  it("accepts an already deleted task but propagates a cleanup failure while it remains", async () => {
    await client.ensureTask(task());
    await client.deleteTask(task().metadata);
    await client.deleteTask(task().metadata);
    expect(tasks.size).toBe(0);
    expect(deleted).toHaveBeenCalledTimes(2);
    server.removeService(loadAxServiceDefinition());
    server.addService(loadAxServiceDefinition(), {
      GetTask: (_call: unknown, done: grpc.sendUnaryData<AxTask>) => done(null, task()),
      DeleteTask: (_call: unknown, done: grpc.sendUnaryData<unknown>) => done({ code: grpc.status.UNAVAILABLE }),
    });
    await expect(client.deleteTask(task().metadata)).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE });
  });

  it("confirms deletion after a lost response", async () => {
    server.removeService(loadAxServiceDefinition());
    server.addService(loadAxServiceDefinition(), {
      GetTask: (_call: unknown, done: grpc.sendUnaryData<AxTask>) => done({ code: grpc.status.NOT_FOUND }),
      DeleteTask: (_call: unknown, done: grpc.sendUnaryData<unknown>) => done({ code: grpc.status.UNAVAILABLE }),
    });
    await expect(client.deleteTask(task().metadata)).resolves.toBeUndefined();
  });

  it.each(["GetTask", "DeleteTask"] as const)("cancels an in-flight retirement %s RPC", async method => {
    let observed!: () => void;
    let cancelled!: () => void;
    const requested = new Promise<void>(resolve => { observed = resolve; });
    const serverCancelled = new Promise<void>(resolve => { cancelled = resolve; });
    server.removeService(loadAxServiceDefinition());
    server.addService(loadAxServiceDefinition(), {
      [method]: (call: grpc.ServerUnaryCall<unknown, unknown>) => {
        call.once("cancelled", cancelled);
        observed();
      },
    });
    const controller = new AbortController();
    const reason = new Error("retirement service stopping");
    const ref = task().metadata;
    const waiting = method === "GetTask" ? client.getTask(ref, controller.signal) : client.deleteTask(ref, controller.signal);
    const rejected = expect(waiting).rejects.toBe(reason);
    await requested;
    controller.abort(reason);
    await rejected;
    await serverCancelled;
  });

  it("cancels an in-flight readiness RPC and observes the caller's deadline", async () => {
    server.removeService(loadAxServiceDefinition());
    const requested = new Promise<void>((resolve) => {
      server.addService(loadAxServiceDefinition(), { GetTask: () => resolve() });
    });
    const controller = new AbortController();
    const reason = new Error("task cancelled");
    const waiting = client.waitForReady(task().metadata, { timeoutMs: 1_000, signal: controller.signal });
    const rejected = expect(waiting).rejects.toBe(reason);
    await requested;
    controller.abort(reason);
    await rejected;
    await expect(client.waitForReady(task().metadata, { timeoutMs: 30 })).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
