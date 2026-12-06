import { spawnSync } from "node:child_process";
import { ScopedAxToolBusyError } from "../apps/server/src/ports/container-exec.ts";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { createScopedAxToolRunner, READ_TOOL_OUTPUT, type ScopedAxToolRuntime } from "../apps/server/src/runtime/ax/tool/ax-tool.ts";
import type { ScopedAxToolRun } from "../apps/server/src/ports/container-exec.ts";
import { toolBridgeCommand } from "../apps/server/src/runtime/ax/tool/ax-tool-bridge.ts";
import type { AxTask } from "../packages/runner/src/ax/client.ts";

const project = { id: 41, pathWithNamespace: "group/tool" };
const request: ScopedAxToolRun = { project, commit: "a".repeat(40), command: ["tool"], timeoutMs: 5_000 };

function fileFrame(bytes: Buffer) {
  const header = Buffer.alloc(36);
  header.writeUInt32BE(bytes.length);
  createHash("sha256").update(bytes).digest().copy(header, 4);
  return Buffer.concat([header, bytes]);
}

function fixture() {
  const sandboxes = new Map<string, AxTask>();
  const activeScopes = new Set<string>();
  let invocation = 0;
  const client = {
    ensureTask: vi.fn<ScopedAxToolRuntime["client"]["ensureTask"]>(async task => {
      const sandbox = { ...task, status: { phase: "Suspended" } };
      sandboxes.set(task.metadata.name, sandbox);
      return sandbox;
    }),
    resumeTask: vi.fn<ScopedAxToolRuntime["client"]["resumeTask"]>(async ref => sandboxes.get(ref.name)!),
    waitForReady: vi.fn<ScopedAxToolRuntime["client"]["waitForReady"]>(async ref => {
      const sandbox = sandboxes.get(ref.name)!;
      return { ...sandbox, status: { phase: "Running", workerOptIn: sandbox.spec.workerOptIn } };
    }),
    getTask: vi.fn<ScopedAxToolRuntime["client"]["getTask"]>(async ref => sandboxes.get(ref.name)),
  } satisfies ScopedAxToolRuntime["client"];
  const guest = {
    startProcess: vi.fn<ScopedAxToolRuntime["guest"]["startProcess"]>(async () => ({
      processId: String(++invocation), state: "PROCESS_STATE_RUNNING", exitCode: 0,
    })),
    followProcess: vi.fn<ScopedAxToolRuntime["guest"]["followProcess"]>(async (_task, processId, options) => {
      if (processId === "2") await options.onOutput?.("stdout", Buffer.from("hello"), { stdout: 5, stderr: 0 });
      if (processId === "3") {
        const frame = fileFrame(Buffer.from([255, 0]));
        await options.onOutput?.("stdout", frame, { stdout: frame.length, stderr: 0 });
      }
      return { process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 } };
    }),
    stopProcess: vi.fn<ScopedAxToolRuntime["guest"]["stopProcess"]>(async (_task, processId) => ({
      processId, state: "PROCESS_STATE_EXITED", exitCode: 0,
    })),
    getProcess: vi.fn<ScopedAxToolRuntime["guest"]["getProcess"]>(),
    writeFile: vi.fn<ScopedAxToolRuntime["guest"]["writeFile"]>(async () => undefined),
    async *readFile() {},
  } satisfies ScopedAxToolRuntime["guest"];
  const config = { runnerBackend: "docker" as const, axProjects: ["41", "group/other"], gitlabUrl: "https://gitlab.example" };
  const occupancy = {
    tryAcquire: vi.fn<ScopedAxToolRuntime["occupancy"]["tryAcquire"]>(async scope => {
      if (activeScopes.has(scope.scopeKey)) return undefined;
      activeScopes.add(scope.scopeKey);
      return { ...scope, name: `ci-agent-tool-${scope.scopeKey.slice(0, 32)}`, owner: randomUUID() };
    }),
    release: vi.fn<ScopedAxToolRuntime["occupancy"]["release"]>(async use => activeScopes.delete(use.scopeKey)),
  };
  const journal = {
    beginCheckout: vi.fn<ScopedAxToolRuntime["invocation"]["beginCheckout"]>().mockResolvedValue(undefined),
    start: vi.fn<ScopedAxToolRuntime["invocation"]["start"]>(async (_use, { execution }, launcher, timeoutMs, signal) =>
      (await launcher.startProcess(execution.task, { command: toolBridgeCommand(execution), cwd: execution.directory, timeoutMs }, signal)).processId),
    recover: vi.fn<ScopedAxToolRuntime["invocation"]["recover"]>(async () => ({ status: "exited", exitCode: 0 })),
    retireUnconfirmed: vi.fn<ScopedAxToolRuntime["invocation"]["retireUnconfirmed"]>().mockResolvedValue(false),
    retireBeforeStart: vi.fn<ScopedAxToolRuntime["invocation"]["retireBeforeStart"]>().mockResolvedValue(false),
    retireAfterExit: vi.fn<ScopedAxToolRuntime["invocation"]["retireAfterExit"]>().mockResolvedValue(true),
  };
  const prepareCheckout = vi.fn<NonNullable<ScopedAxToolRuntime["prepareCheckout"]>>(async (_ref, project, source) => ({
    headSha: source.kind === "project" ? source.headSha : source.shas[0]!,
    workspacePath: `/workspace/.ci-agent-runtime/repositories/${project.id}-${source.kind === "project"
      ? `project-${source.ownerId}-${source.headSha}` : `commits-${source.ownerId}`}`,
  }));
  const runtime = { client, guest, occupancy, invocation: journal, atespace: "test", image: "runner:test", timeoutMs: 200, prepareCheckout };
  const run = createScopedAxToolRunner(config, runtime);
  return { client, guest, run, config, runtime, occupancy, journal };
}

describe("scoped AX tool execution", () => {
  it("provisions by project and commit, uses generated guest directories and returns bounded binary files", async () => {
    const { client, guest, journal, occupancy, run } = fixture();
    const result = await run({ ...request, inputFiles: { "request.json": Buffer.from("{}") }, outputFiles: ["result.bin"] });
    expect(result).toEqual({ exitCode: 0, stdout: "hello", stderr: "", timedOut: false, files: new Map([["result.bin", Buffer.from([255, 0])]]) });
    const firstTask = client.ensureTask.mock.calls[0]![0];
    const wrapped = guest.startProcess.mock.calls[1]![1];
    const command = JSON.parse(String(guest.writeFile.mock.calls[1]![2]));
    expect(wrapped.command.slice(0, 3)).toEqual(["node", "--input-type=commonjs", "-e"]);
    expect(command.command).toEqual(["tool"]);
    expect(firstTask.spec).toEqual({ image: "runner:test", debug: true, command: ["sleep", "infinity"] });
    expect(client.resumeTask).toHaveBeenCalledWith(firstTask.metadata, { timeoutMs: 200 });
    expect(command.cwd).toMatch(/^\/workspace\/.+\/tool-[a-z0-9-]+\/inputs$/);
    expect(guest.writeFile).toHaveBeenCalledWith(firstTask.metadata, `${command.cwd}/request.json`, Buffer.from("{}"), undefined);
    expect(guest.startProcess.mock.calls[2]![1]).toMatchObject({ cwd: command.cwd, command: ["node", "-e", expect.any(String), command.cwd, "result.bin", String(10 * 1024 * 1024 - 36)] });

    const [use, plan] = journal.start.mock.calls[0]!;
    expect(journal.retireAfterExit).toHaveBeenCalledWith(use, plan.execution);
    expect(journal.retireAfterExit.mock.invocationCallOrder[0]).toBeGreaterThan(guest.followProcess.mock.invocationCallOrder[2]!);
    expect(guest.startProcess).toHaveBeenCalledTimes(3); // initializer, tool, output reader
    expect(occupancy.release).not.toHaveBeenCalled();
    await expect(run(request)).rejects.toThrow("scope already has");
    await run({ ...request, commit: "b".repeat(40) });
    await run({ ...request, project: { id: 42, pathWithNamespace: "group/other" } });
    const names = client.ensureTask.mock.calls.map(([task]) => task.metadata.name);
    expect(new Set(names).size).toBe(3);
    expect(guest.startProcess.mock.calls[4]![1].cwd).not.toBe(command.cwd);
  });

  const checkout = { mergeRequest: { iid: 23, sourceBranch: "topic", targetBranch: "main", targetProject: request.project },
    additionalCommits: ["b".repeat(40)] };

  it("pins a private MR checkout to the owned sandbox and passes its path as an argv value", async () => {
    const { client, runtime, journal, guest, run } = fixture();
    const result = await run({ ...request, checkout, outputFiles: ["result.bin"] });
    expect(result.files.get("result.bin")).toEqual(Buffer.from([255, 0]));
    const [use, plan] = journal.start.mock.calls[0]!;
    const ownerId = plan.execution.executionId;
    expect(runtime.prepareCheckout).toHaveBeenCalledWith(client.ensureTask.mock.calls[0]![0].metadata, request.project, {
      kind: "commits", mergeRequest: checkout.mergeRequest, ownerId, shas: [request.commit, ...checkout.additionalCommits],
    }, expect.any(AbortSignal));
    expect(journal.beginCheckout).toHaveBeenCalledWith(use, runtime.timeoutMs);
    expect(journal.beginCheckout.mock.invocationCallOrder[0]).toBeLessThan(runtime.prepareCheckout.mock.invocationCallOrder[0]!);
    expect(runtime.prepareCheckout.mock.invocationCallOrder[0]).toBeLessThan(journal.start.mock.invocationCallOrder[0]!);
    const uploaded = JSON.parse(String(guest.writeFile.mock.calls[0]![2]));
    expect(uploaded.command).toEqual(["tool", `/workspace/.ci-agent-runtime/repositories/${request.project.id}-commits-${ownerId}`]);
    expect(uploaded.cwd).toBe(`${plan.execution.directory}/inputs`);
    expect(journal.retireAfterExit).toHaveBeenCalledWith(use, plan.execution);
  });

  it("checks out the pinned project commit under the invocation owner without MR metadata", async () => {
    const { client, runtime, guest, journal, run } = fixture();
    await expect(run({ ...request, checkout: { kind: "project" } })).resolves.toMatchObject({ exitCode: 0 });
    const [use, plan] = journal.start.mock.calls[0]!;
    const ownerId = plan.execution.executionId;
    expect(runtime.prepareCheckout).toHaveBeenCalledWith(client.ensureTask.mock.calls[0]![0].metadata, request.project,
      { kind: "project", ownerId, headSha: request.commit }, expect.any(AbortSignal));
    const uploaded = JSON.parse(String(guest.writeFile.mock.calls[0]![2]));
    expect(uploaded.command).toEqual(["tool",
      `/workspace/.ci-agent-runtime/repositories/${request.project.id}-project-${ownerId}-${request.commit}`]);
    expect(journal.retireAfterExit).toHaveBeenCalledWith(use, plan.execution);
  });

  it("subtracts checkout time before passing the remaining tool deadline to the guest", async () => {
    const { runtime, journal, guest, run } = fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      runtime.prepareCheckout.mockImplementationOnce(async (_ref, project, source) => {
        clock.mockReturnValue(now + 1_200);
        return { headSha: request.commit, workspacePath: `/workspace/.ci-agent-runtime/repositories/${project.id}-commits-${source.ownerId}` };
      });
      await expect(run({ ...request, checkout, deadlineAt: now + request.timeoutMs })).resolves.toMatchObject({ exitCode: 0 });
      const uploaded = JSON.parse(String(guest.writeFile.mock.calls[0]![2]));
      expect(uploaded.command.at(-1)).toBe("3800");
      expect(journal.start.mock.calls[0]?.[3]).toBe(3_800);
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses an unpinned commit or unrelated MR target before allocating a sandbox", async () => {
    const { client, runtime, occupancy, run } = fixture();
    await expect(run({ ...request, checkout: { ...checkout, additionalCommits: ["main"] } })).rejects.toThrow("Invalid AX commits");
    await expect(run({ ...request, checkout: { ...checkout,
      mergeRequest: { ...checkout.mergeRequest, targetProject: { id: 42, pathWithNamespace: "group/other" } },
    } })).rejects.toThrow("differs from the project");
    expect(occupancy.tryAcquire).not.toHaveBeenCalled();
    expect(client.ensureTask).not.toHaveBeenCalled();
    expect(runtime.prepareCheckout).not.toHaveBeenCalled();
  });

  it.each(["head", "path", "lost reply"])("fences checkout with invalid %s before tool dispatch", async invalid => {
    const { guest, runtime, occupancy, journal, run } = fixture();
    journal.retireBeforeStart.mockResolvedValueOnce(true);
    if (invalid === "lost reply") runtime.prepareCheckout.mockRejectedValueOnce(new Error("lost checkout reply"));
    else {
      const prepare = runtime.prepareCheckout.getMockImplementation()!;
      runtime.prepareCheckout.mockImplementationOnce(async (...args) => {
        const actual = await prepare(...args);
        return invalid === "head" ? { ...actual, headSha: "d".repeat(40) } : { ...actual, workspacePath: "/workspace/wrong" };
      });
    }
    await expect(run({ ...request, checkout })).rejects.toThrow("retiring after unconfirmed workspace checkout");
    expect(journal.retireBeforeStart).toHaveBeenCalledOnce();
    expect(guest.startProcess).not.toHaveBeenCalled();
    expect(journal.start).not.toHaveBeenCalled();
    expect(occupancy.release).not.toHaveBeenCalled();
    await expect(run({ ...request, checkout })).rejects.toThrow("scope already has");
  });

  it("retires the checkout after local cancellation with a proven unsent tool Start", async () => {
    const { occupancy, journal, run } = fixture();
    const controller = new AbortController();
    const reason = new Error("cancelled before tool start");
    journal.start.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw reason;
    });
    journal.recover.mockResolvedValueOnce({ status: "preparing" });
    journal.retireBeforeStart.mockResolvedValueOnce(true);
    await expect(run({ ...request, checkout, signal: controller.signal })).rejects.toBe(reason);
    expect(journal.retireBeforeStart).toHaveBeenCalledOnce();
    expect(occupancy.release).not.toHaveBeenCalled();
  });

  it("claims the scope before provisioning and blocks only its concurrent peers", async () => {
    const { client, occupancy, journal, run } = fixture();
    const baseEnsure = client.ensureTask.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let observed!: () => void;
    const provisioning = new Promise<void>(resolve => { observed = resolve; });
    client.ensureTask.mockImplementationOnce(async task => {
      observed();
      await gate;
      return baseEnsure(task);
    });
    const first = run(request);
    await provisioning;
    try {
      await expect(run(request)).rejects.toThrow("scope already has");
      await expect(run({ ...request, commit: "b".repeat(40) })).resolves.toMatchObject({ exitCode: 0 });
      expect(journal.retireAfterExit).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await first;
    }
    expect(journal.retireAfterExit).toHaveBeenCalledTimes(2);
    expect(occupancy.release).not.toHaveBeenCalled();
  });

  it("cleans and releases on a cancellation whose unsent journal was cleared", async () => {
    const { guest, occupancy, journal, run } = fixture();
    const controller = new AbortController();
    const cancelled = new Error("cancelled before dispatch");
    journal.start.mockImplementationOnce(async () => {
      controller.abort(cancelled);
      throw cancelled;
    });
    journal.recover.mockResolvedValueOnce({ status: "preparing" });
    await expect(run({ ...request, signal: controller.signal })).rejects.toBe(cancelled);
    expect(guest.startProcess).toHaveBeenCalledTimes(2); // initializer and cleanup
    expect(occupancy.release).toHaveBeenCalledOnce();
  });

  it.each(["initialization", "upload"])("fences ambiguous %s before dispatching the tool or its scratch cleanup", async stage => {
    const { guest, occupancy, journal, run } = fixture();
    const unavailable = new Error("lost Guest reply");
    if (stage === "initialization") guest.startProcess.mockRejectedValueOnce(unavailable);
    else guest.writeFile.mockRejectedValueOnce(unavailable);
    journal.retireBeforeStart.mockResolvedValueOnce(true);
    await expect(run({ ...request, inputFiles: { "request.json": Buffer.from("{}") } }))
      .rejects.toMatchObject({ message: /retiring after unconfirmed tool preparation/, cause: unavailable });
    expect(journal.retireBeforeStart).toHaveBeenCalledOnce();
    expect(journal.start).not.toHaveBeenCalled();
    expect(guest.startProcess).toHaveBeenCalledOnce(); // initializer only
    expect(occupancy.release).not.toHaveBeenCalled();
    await expect(run(request)).rejects.toThrow(/scope already has/);
  });

  it("retries only one temporary terminal receipt read and preserves a recovered result", async () => {
    const { journal, run, occupancy } = fixture();
    journal.recover.mockRejectedValueOnce(Object.assign(new Error("Guest unavailable"), { code: 14 }));
    await expect(run(request)).resolves.toMatchObject({ exitCode: 0 });
    expect(journal.recover).toHaveBeenCalledTimes(2);
    expect(journal.retireUnconfirmed).not.toHaveBeenCalled();
    expect(journal.retireAfterExit).toHaveBeenCalledOnce();
    expect(occupancy.release).not.toHaveBeenCalled();
  });

  it("retires the exact terminal tool after the bounded receipt read still fails", async () => {
    const { guest, journal, run, occupancy } = fixture();
    const unavailable = Object.assign(new Error("Guest unavailable"), { code: 14 });
    journal.recover.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
    journal.retireUnconfirmed.mockResolvedValueOnce(true);
    await expect(run(request)).rejects.toMatchObject({ message: /retiring after exit/, cause: unavailable });
    expect(journal.recover).toHaveBeenCalledTimes(2);
    expect(journal.retireUnconfirmed).toHaveBeenCalledWith(journal.start.mock.calls[0]![0], guest,
      { processId: "2", state: "PROCESS_STATE_EXITED", exitCode: 0 });
    expect(guest.getProcess).not.toHaveBeenCalled();
    expect(occupancy.release).not.toHaveBeenCalled();
  });

  it("retains and does not retry a malformed receipt", async () => {
    const { journal, run, occupancy } = fixture();
    journal.recover.mockRejectedValueOnce(new Error("Invalid AX execution result"));
    await expect(run(request)).rejects.toMatchObject({ message: /retained: tool exit/, cause: { message: /Invalid AX execution result/ } });
    expect(journal.recover).toHaveBeenCalledOnce();
    expect(journal.retireUnconfirmed).not.toHaveBeenCalled();
    expect(occupancy.release).not.toHaveBeenCalled();
  });

  it("retires rather than reusing a completed tool after an unconfirmed output reader start", async () => {
    const { guest, occupancy, journal, run } = fixture();
    guest.startProcess.mockImplementationOnce(async () => ({ processId: "1", state: "PROCESS_STATE_RUNNING", exitCode: 0 }))
      .mockImplementationOnce(async () => ({ processId: "2", state: "PROCESS_STATE_RUNNING", exitCode: 0 }))
      .mockRejectedValueOnce(new Error("lost Guest Start reply"));
    await expect(run({ ...request, outputFiles: ["result.json"] })).rejects.toThrow("lost Guest Start reply");
    const [use, plan] = journal.start.mock.calls[0]!;
    expect(journal.retireAfterExit).toHaveBeenCalledOnce();
    expect(journal.retireAfterExit).toHaveBeenCalledWith(use, plan.execution);
    expect(guest.startProcess).toHaveBeenCalledTimes(3);
    expect(occupancy.release).not.toHaveBeenCalled();
  });

  it("holds ownership on a missing durable exit or an unconfirmed retirement", async () => {
    const { guest, occupancy, journal, run } = fixture();
    journal.recover.mockResolvedValueOnce({ status: "unconfirmed" });
    await expect(run(request)).rejects.toThrow(/retained: tool exit/);
    expect(guest.startProcess).toHaveBeenCalledTimes(2);
    await expect(run(request)).rejects.toThrow("scope already has");

    journal.retireAfterExit.mockResolvedValueOnce(false);
    const differentCommit = { ...request, commit: "b".repeat(40) };
    await expect(run(differentCommit)).rejects.toThrow(/retained: physical retirement/);
    await expect(run(differentCommit)).rejects.toThrow("scope already has");
    expect(guest.startProcess).toHaveBeenCalledTimes(4);
    expect(occupancy.release).not.toHaveBeenCalled();
  });

  it("selects a new sandbox after an image, resource, or worker placement change", async () => {
    const { client, run, config, runtime } = fixture();
    await run(request);
    await expect(createScopedAxToolRunner(config, { ...runtime, resources: { requests: {}, limits: {} } })(request))
      .rejects.toThrow("scope already has");
    await createScopedAxToolRunner(config, { ...runtime, image: "runner:next" })(request);
    await createScopedAxToolRunner(config, { ...runtime, resources: { requests: { cpu: "1" } } })(request);
    await createScopedAxToolRunner(config, { ...runtime, workerOptIn: "tools" })(request);
    const names = client.ensureTask.mock.calls.map(([task]) => task.metadata.name);
    expect(names).toHaveLength(4);
    expect(new Set(names).size).toBe(4);
  });

  const capacityDetail = (ref: AxTask["metadata"]) =>
    `resuming actor ${ref.atespace}/${ref.name}: rpc error: code = ResourceExhausted desc = no free workers available`;
  const capacityFailure = (task: AxTask): AxTask => ({
    ...task, status: { phase: "Failed", conditions: [
      { type: "Ready", status: "False", reason: "ActorResumeFailed", message: capacityDetail(task.metadata) },
    ] },
  });
  const wrappedCapacityDetails = (ref: AxTask["metadata"]) => `resuming task on substrate: resuming actor: ${capacityDetail(ref)}`;

  it.each([[8, false], [13, false], [8, true], [13, true]] as const)(
    "releases the scope after confirmed gRPC %d capacity rejection (request canceled: %s)", async (code, canceled) => {
      const { client, guest, journal, occupancy, run } = fixture();
      let failedTask: AxTask | undefined;
      client.ensureTask.mockImplementationOnce(async task => (failedTask = capacityFailure(task)))
        .mockImplementationOnce(async () => failedTask!);
      const controller = new AbortController();
      client.getTask.mockImplementationOnce(async (_ref, signal) => {
        if (canceled) controller.abort();
        signal?.throwIfAborted();
        return failedTask;
      });
      client.resumeTask.mockImplementationOnce(async ref => {
        const details = code === 13 ? wrappedCapacityDetails(ref) : "no free workers available";
        throw Object.assign(new Error(details), { code, details });
      }).mockImplementationOnce(async () => failedTask!);
      client.waitForReady.mockImplementationOnce(async () => ({ ...failedTask!, status: { phase: "Running" } }));
      await expect(run({ ...request, signal: controller.signal })).rejects.toBeInstanceOf(ScopedAxToolBusyError);
      expect(guest.startProcess).not.toHaveBeenCalled();
      expect(journal.start).not.toHaveBeenCalled();
      expect(occupancy.release).toHaveBeenCalledOnce();
      expect(occupancy.release.mock.calls[0]?.[0].name).toBe(failedTask!.metadata.name);

      await expect(run(request)).resolves.toMatchObject({ exitCode: 0 });
      expect(client.resumeTask.mock.calls.map(([ref]) => ref)).toEqual([failedTask!.metadata, failedTask!.metadata]);
  });

  it.each(["wrong route", "different error", "no readback", "strict stop"] as const)(
    "retains the existing tool scope when resume capacity is unconfirmed (%s)", async evidence => {
      const { client, guest, journal, occupancy, run } = fixture();
      let failedTask: AxTask | undefined;
      client.ensureTask.mockImplementationOnce(async task => (failedTask = capacityFailure(task)));
      client.resumeTask.mockImplementationOnce(async ref => {
        const details = evidence === "different error" ? "updating task status: unavailable" : wrappedCapacityDetails(ref);
        throw Object.assign(new Error(details), { code: 13, details });
      });
      client.getTask.mockImplementationOnce(async () => {
        if (evidence === "no readback") throw new Error("AX status unavailable");
        if (evidence === "wrong route") return { ...failedTask!, metadata: { ...failedTask!.metadata, atespace: "different" } };
        if (evidence === "strict stop") return { ...failedTask!, status: { ...failedTask!.status, strictStop: {} } };
        return failedTask;
      });
      await expect(run(request)).rejects.toThrow("retained");
      expect(occupancy.release).not.toHaveBeenCalled();
      expect(journal.start).not.toHaveBeenCalled();
      expect(guest.startProcess).not.toHaveBeenCalled();
      await expect(run(request)).rejects.toThrow("active or retiring sandbox");
    },
  );

  it("rejects successful Guest file output with truncated bytes", async () => {
    const { guest, run } = fixture();
    const original = guest.followProcess.getMockImplementation()!;
    guest.followProcess.mockImplementation(async (task, processId, options) => {
      if (processId !== "3") return original(task, processId, options);
      const frame = fileFrame(Buffer.from([255, 0])).subarray(0, 37);
      await options.onOutput?.("stdout", frame, { stdout: frame.length, stderr: 0 });
      return { process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: frame.length, stderr: 0 } };
    });
    await expect(run({ ...request, outputFiles: ["result.bin"] })).rejects.toThrow("AX tool output file is truncated or invalid");
  });

  it("gives output-reader startup and transfer their own deadlines", async () => {
    const { guest, run } = fixture();
    const originalStart = guest.startProcess.getMockImplementation()!;
    const originalFollow = guest.followProcess.getMockImplementation()!;
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timers: Array<{ controller: AbortController; expiresAt: number }> = [];
    let elapsed = 0;
    const advance = (ms: number) => {
      elapsed += ms;
      for (const timer of timers) if (elapsed >= timer.expiresAt) timer.controller.abort();
    };
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      if (ms !== 10_000) return nativeTimeout(ms);
      const controller = new AbortController();
      timers.push({ controller, expiresAt: elapsed + ms });
      return controller.signal;
    });
    guest.startProcess.mockImplementation(async (...args) => {
      const started = await originalStart(...args);
      if (started.processId === "3") {
        advance(4_000);
        args[2]?.throwIfAborted();
      }
      return started;
    });
    guest.followProcess.mockImplementation(async (task, processId, options) => {
      if (processId === "3") {
        advance(7_000);
        options.signal?.throwIfAborted();
      }
      return originalFollow(task, processId, options);
    });
    try {
      const result = await run({ ...request, outputFiles: ["result.bin"] });
      expect(result.files.get("result.bin")).toEqual(Buffer.from([255, 0]));
      expect(timers.map(({ expiresAt }) => expiresAt)).toEqual([10_000, 14_000]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("passes only the combined output budget remaining after Follow to the file reader", async () => {
    const { guest, run } = fixture();
    const original = guest.followProcess.getMockImplementation()!;
    guest.followProcess.mockImplementation(async (task, processId, options) => {
      if (processId !== "2") return original(task, processId, options);
      const size = 8 * 1024 * 1024;
      await options.onOutput?.("stdout", Buffer.alloc(size), { stdout: size, stderr: 0 });
      await options.onOutput?.("stderr", Buffer.alloc(size - 1), { stdout: size, stderr: size - 1 });
      return { process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: size, stderr: size - 1 } };
    });
    await expect(run({ ...request, outputFiles: ["result.bin"] })).rejects.toThrow("AX tool output exceeds its limit");
    expect(guest.startProcess.mock.calls[2]?.[1].command.at(-1)).toBe("1");
  });

  it("rejects a file that grows during the actual Guest reader without emitting a partial frame", async () => {
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "ci-agent-file-reader-")));
    try {
      await writeFile(path.join(cwd, "result.bin"), "abc");
      const start = (source: string, limit = "3") => spawnSync(process.execPath, ["-e", source, cwd, "result.bin", limit], { cwd, timeout: 5_000 });
      const complete = start(READ_TOOL_OUTPUT);
      expect(complete.status).toBe(0);
      expect(complete.stdout).toEqual(fileFrame(Buffer.from("abc")));
      expect(start(READ_TOOL_OUTPUT, "2")).toMatchObject({ status: 2, stdout: Buffer.alloc(0) });
      const growing = start(`{
        const fs = require("node:fs");
        const read = fs.readSync;
        fs.readSync = (...args) => {
          const count = read(...args);
          fs.appendFileSync("result.bin", "d");
          return count;
        };
      }
      ${READ_TOOL_OUTPUT}`);
      expect(growing.status).toBe(2);
      expect(growing.stdout).toHaveLength(0);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("retires the exact stopped bridge when its exit code conflicts with the tool receipt", async () => {
    const { guest, journal, occupancy, run } = fixture();
    const terminal = { processId: "2", state: "PROCESS_STATE_EXITED" as const, exitCode: 137 };
    const original = guest.followProcess.getMockImplementation()!;
    guest.followProcess.mockImplementation(async (task, processId, options) =>
      processId === terminal.processId ? { process: terminal, offsets: { stdout: 0, stderr: 0 } } : original(task, processId, options));
    journal.retireAfterExit.mockResolvedValueOnce(true);
    await expect(run(request)).rejects.toThrow("retiring after conflicting exit receipts");
    const [use, plan] = journal.start.mock.calls[0]!;
    expect(journal.retireAfterExit).toHaveBeenCalledWith(use, plan.execution, terminal);
    expect(occupancy.release).not.toHaveBeenCalled();
    expect(guest.startProcess).toHaveBeenCalledTimes(2);
  });

  it("rejects single-stream overflow from the durable receipt even below the Follow limit", async () => {
    const { guest, journal, occupancy, run } = fixture();
    guest.followProcess.mockImplementationOnce(async (_task, processId) => ({
      process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 },
    })).mockImplementationOnce(async (_task, processId, options) => {
      const size = 10 * 1024 * 1024;
      await options.onOutput?.("stdout", Buffer.alloc(size), { stdout: size, stderr: 0 });
      return { process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: size, stderr: 0 } };
    });
    journal.recover.mockResolvedValueOnce({ status: "exited", exitCode: 0, outputLimitExceeded: true });
    await expect(run({ ...request, outputFiles: ["result.bin"] })).rejects.toThrow("AX tool output exceeds its limit");
    expect(guest.stopProcess).not.toHaveBeenCalled();
    expect(guest.startProcess).toHaveBeenCalledTimes(2);
    expect(journal.retireAfterExit).toHaveBeenCalledOnce();
    expect(occupancy.release).not.toHaveBeenCalled();
  });

  it("keeps output overflow separate from a deadline that expires during stop", async () => {
    const { guest, run } = fixture();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      guest.followProcess.mockImplementationOnce(async (_task, processId) => ({
        process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 },
      })).mockImplementationOnce(async (_task, _processId, options) => {
        await options.onOutput?.("stdout", Buffer.alloc(16 * 1024 * 1024 + 1), { stdout: 16 * 1024 * 1024 + 1, stderr: 0 });
        throw new Error("expected to reject the chunk");
      });
      guest.stopProcess.mockImplementationOnce(async (_task, processId) => {
        deadline.abort(new DOMException("Deadline expired", "TimeoutError"));
        return { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 };
      });
      await expect(run(request)).rejects.toThrow("AX tool output exceeds its limit");
    } finally {
      timeout.mockRestore();
    }
  });

  it("records physical retirement before returning a nonzero tool result", async () => {
    const { guest, journal, occupancy, run } = fixture();
    guest.followProcess.mockImplementation(async (_task, processId) => ({
      process: { processId, state: "PROCESS_STATE_EXITED", exitCode: processId === "2" ? 17 : 0 },
      offsets: { stdout: 0, stderr: 0 },
    }));
    journal.recover.mockResolvedValueOnce({ status: "exited", exitCode: 17 });
    await expect(run(request)).resolves.toMatchObject({ exitCode: 17 });
    expect(journal.retireAfterExit).toHaveBeenCalledOnce();
    expect(occupancy.release).not.toHaveBeenCalled();
  });

  it("returns a tool timeout only after confirmed termination", async () => {
    const { guest, run } = fixture();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      guest.followProcess.mockImplementationOnce(async (_task, processId) => ({
        process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 },
      })).mockImplementationOnce(async (_task, _processId, options) => {
        deadline.abort(new DOMException("Deadline expired", "TimeoutError"));
        throw options.signal?.reason;
      });
      await expect(run(request)).resolves.toMatchObject({ exitCode: null, timedOut: true });
      expect(guest.stopProcess).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
    }
  });

  it("fences the generation when a Guest deadline kills the bridge before its receipt", async () => {
    const { guest, run, journal, occupancy } = fixture();
    guest.followProcess.mockImplementationOnce(async (_task, processId) => ({
      process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 },
    })).mockImplementationOnce(async (_task, processId) => ({
      process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 137 }, offsets: { stdout: 0, stderr: 0 },
    }));
    journal.recover.mockResolvedValueOnce({ status: "unconfirmed" });
    journal.retireUnconfirmed.mockResolvedValueOnce(true);
    await expect(run(request)).rejects.toThrow(/retiring after exit without a durable result/);
    expect(journal.retireUnconfirmed).toHaveBeenCalledWith(journal.start.mock.calls[0]![0], guest,
      { processId: "2", state: "PROCESS_STATE_EXITED", exitCode: 137 });
    expect(guest.startProcess).toHaveBeenCalledTimes(2);
    expect(occupancy.release).not.toHaveBeenCalled();
    await expect(run(request)).rejects.toThrow(/active or retiring sandbox/);
  });

  it("releases occupancy when cancelled after exact sandbox provisioning and before Resume", async () => {
    const { client, guest, run, occupancy } = fixture();
    const controller = new AbortController();
    const reason = new Error("cancelled during provisioning");
    client.ensureTask.mockImplementationOnce(async task => {
      controller.abort(reason);
      return { ...task, status: { phase: "Suspended" } };
    });
    await expect(run({ ...request, signal: controller.signal })).rejects.toBe(reason);
    expect(occupancy.release).toHaveBeenCalledOnce();
    expect(client.resumeTask).not.toHaveBeenCalled();
    expect(guest.startProcess).not.toHaveBeenCalled();
    await expect(run(request)).resolves.toMatchObject({ exitCode: 0 });
  });

  it("allows the same scope to retry when read-only readiness fails before any Resume or Guest call", async () => {
    const { client, guest, run, occupancy } = fixture();
    const unavailable = Object.assign(new Error("AX GetTask unavailable"), { code: 14 });
    const ensure = client.ensureTask.getMockImplementation()!;
    client.ensureTask.mockImplementationOnce(async (...args) => ({ ...await ensure(...args), status: { phase: "Running" } }));
    client.waitForReady.mockRejectedValueOnce(unavailable);
    await expect(run(request)).rejects.toBe(unavailable);
    expect(occupancy.release).toHaveBeenCalledOnce();
    expect(client.resumeTask).not.toHaveBeenCalled();
    expect(guest.startProcess).not.toHaveBeenCalled();
    await expect(run(request)).resolves.toMatchObject({ exitCode: 0 });
  });

  it("lets the same scope retry after exact Resume and a transient readiness read failure", async () => {
    const { client, guest, run, occupancy } = fixture();
    const unavailable = Object.assign(new Error("AX GetTask unavailable after Resume"), { code: 14 });
    client.waitForReady.mockRejectedValueOnce(unavailable);
    await expect(run(request)).rejects.toBe(unavailable);
    expect(client.resumeTask).toHaveBeenCalledOnce();
    expect(guest.startProcess).not.toHaveBeenCalled();
    expect(occupancy.release).toHaveBeenCalledOnce();
    await expect(run(request)).resolves.toMatchObject({ exitCode: 0 });
  });

  it("retains occupancy when Resume returns a different sandbox", async () => {
    const { client, guest, run, occupancy } = fixture();
    const resume = client.resumeTask.getMockImplementation()!;
    client.resumeTask.mockImplementationOnce(async (...args) => ({
      ...await resume(...args), metadata: { name: "wrong-tool-sandbox", atespace: "test" },
    }));
    await expect(run(request)).rejects.toMatchObject({ message: /retained: provisioning/, cause: { message: /resume returned a different sandbox/ } });
    expect(guest.startProcess).not.toHaveBeenCalled();
    expect(client.waitForReady).not.toHaveBeenCalled();
    expect(occupancy.release).not.toHaveBeenCalled();
  });

  it("allows a retry only when ensure identifies an initial read failure", async () => {
    const { client, guest, run, occupancy } = fixture();
    const unavailable = Object.assign(new Error("AX initial lookup unavailable"), { code: 14 });
    client.ensureTask.mockImplementationOnce(async (_task, options) => {
      expect(options?.onInitialLookupError).toBeTypeOf("function");
      options?.onInitialLookupError?.();
      throw unavailable;
    });
    await expect(run(request)).rejects.toBe(unavailable);
    expect(occupancy.release).toHaveBeenCalledOnce();
    expect(guest.startProcess).not.toHaveBeenCalled();
    await expect(run(request)).resolves.toMatchObject({ exitCode: 0 });
  });

  it("rejects non-scoped requests before platform calls", async () => {
    const { client, guest, run } = fixture();
    await expect(run({ ...request, project: { id: 99, pathWithNamespace: "elsewhere/repo" } })).rejects.toThrow(/unavailable/);
    await expect(run({ ...request, commit: "HEAD" })).rejects.toThrow(/full commit/);
    await expect(run({ ...request, outputFiles: ["../outside"] })).rejects.toThrow(/files/);
    await expect(run({ ...request, inputFiles: { input: Buffer.alloc(16 * 1024 * 1024 + 1) } })).rejects.toThrow(/files/);
    expect(client.ensureTask).not.toHaveBeenCalled();
    expect(guest.startProcess).not.toHaveBeenCalled();
  });

  it("does not touch guest processes for a mismatched ready sandbox", async () => {
    const { client, guest, run } = fixture();
    client.waitForReady.mockImplementationOnce(async () => ({
      ...client.ensureTask.mock.calls[0]![0],
      metadata: { name: "another-tool-task", atespace: "test" },
      status: { phase: "Running" },
    }));
    await expect(run(request)).rejects.toMatchObject({ message: /retained: provisioning/, cause: { message: /different sandbox/ } });
    expect(guest.startProcess).not.toHaveBeenCalled();
  });

  it("retains invocation files when stopping the tool is unconfirmed", async () => {
    const { guest, run } = fixture();
    guest.followProcess.mockImplementationOnce(async (_task, processId) => ({
      process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 },
    })).mockRejectedValueOnce(new Error("lost follow"));
    guest.stopProcess.mockResolvedValueOnce({ processId: "another-process", state: "PROCESS_STATE_EXITED", exitCode: 0 });
    await expect(run(request)).rejects.toMatchObject({ message: /retained: tool exit/, cause: { message: /stop did not confirm/ } });
    expect(guest.startProcess).toHaveBeenCalledTimes(2);
  });

  it("stops the known process on a lost follow and never retries a lost start", async () => {
    const { client, guest, run } = fixture();
    guest.followProcess.mockImplementationOnce(async (_task, processId) => ({
      process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 },
    })).mockRejectedValueOnce(new Error("lost follow"));
    await expect(run(request)).rejects.toThrow("lost follow");
    expect(guest.stopProcess).toHaveBeenCalledWith(client.ensureTask.mock.calls[0]![0].metadata, "2");
    expect(guest.startProcess).toHaveBeenCalledTimes(2); // initializer and tool

    guest.startProcess.mockClear();
    guest.startProcess.mockImplementationOnce(async () => ({ processId: "4", state: "PROCESS_STATE_RUNNING", exitCode: 0 }))
      .mockRejectedValueOnce(new Error("lost start"));
    await expect(run({ ...request, commit: "b".repeat(40) })).rejects.toMatchObject({ message: /retained: tool start/, cause: { message: "lost start" } });
    expect(guest.startProcess).toHaveBeenCalledTimes(2); // initializer and one uncertain launch
    expect(guest.stopProcess).toHaveBeenCalledTimes(1);
  });
});
