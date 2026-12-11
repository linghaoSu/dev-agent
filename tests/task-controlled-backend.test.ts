import { createHash } from "node:crypto";
import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { ensureTaskAxControlledBackend, prepareTaskAxControlledRuntime, hasTaskAxControlledBackend } from "../apps/server/src/runtime/ax/task/task-controlled-backend.ts";
import { AxDeterministicRefusalError } from "../apps/server/src/runtime/ax/task/refusal.ts";
import type { AxClient, AxTask, AxTaskRef } from "../packages/runner/src/ax/client.ts";
import type { SubstrateActor, SubstrateActorTemplate } from "../packages/runner/src/ax/substrate-read.ts";
import { prepareControlledRuntime, ControlledTaskRuntimeFactory, assertControlledRuntimeTransition, type ControlledRuntimePlan,
  type ControlledRuntimeSnapshot, type ControlledRuntimePersistence, type ControlledRuntimeTransport } from "../apps/server/src/task-control-runtime.ts";
import { taskControlHash } from "../apps/server/src/task-control.ts";
import { codexBridgeBindingHash, codexControlledNativeCommand } from "../packages/runner/src/codex-controlled-bridge.ts";
import { reduceControlledQuiescence } from "../docker/codex-controlled-quiescence.mjs";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const image = `registry.test/ax@sha256:${"a".repeat(64)}`;
const nextImage = `registry.test/ax@sha256:${"b".repeat(64)}`;
const owner = "backend-owner";
const native = "/pnpm/global/5/.pnpm/@openai+codex-linux-x64@1/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex/codex";
const manifestPath = "/opt/ci-agent/codex-controlled-image-pins.json";
async function fixture(nativePath = native, arch = "amd64", workerOptIn?: string, mergeRequest = false) {
  const store = new InMemoryStore();
  const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "synthetic/backend" },
    ...(mergeRequest ? { mergeRequest: { iid: 1, sourceBranch: "source", targetBranch: "main" } } : {}), payload: { retained: "business" } });
  await store.claimProcessTask({ taskId: task.id, runOwner: owner, now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
  const ref = { name: `ci-agent-${hash(task.id).slice(0, 40)}`, atespace: "controlled-test" };
  const template: SubstrateActorTemplate = { metadata: { name: `${ref.name}-tmpl-1234abcd`, atespace: ref.atespace, uid: "22222222-2222-4222-8222-222222222222", version: "1" },
    containers: [{ name: "guest", image, command: ["/usr/local/bin/ax-task-runner"], args: [], volumeMounts: [{ name: "workspace", mountPath: "/workspace" }] }],
    sandboxConfig: { sandboxClass: 1, configName: "gvisor-default" },
    ...(workerOptIn ? { workerSelector: { matchLabels: { "ate.dev/worker-opt-in": workerOptIn } } } : {}) };
  const actor: SubstrateActor = { metadata: { ...ref, uid: "11111111-1111-4111-8111-111111111111", version: "1" },
    actorTemplate: { name: template.metadata.name, atespace: ref.atespace }, status: { state: 2, currentActorTemplateUid: template.metadata.uid } };
  const files = new Map<string, Buffer>([[nativePath, Buffer.from("synthetic-native-elf")], ["/usr/local/bin/node", Buffer.from("synthetic-node-elf")], ["/usr/local/bin/ax-task-runner", Buffer.from("synthetic-guest-elf")]]);
  const helperNames = { bridgeModuleHash: "codex-controlled-bridge.mjs", censusModuleHash: "codex-controlled-quiescence.mjs", environmentModuleHash: "codex-controlled-environment.mjs", executeModuleHash: "ax-execute.mjs" };
  const helpers = Object.fromEntries(Object.entries(helperNames).map(([key, name]) => { files.set(`/opt/ci-agent/${name}`, Buffer.from(name)); return [key, hash(name)]; }));
  files.set(manifestPath, Buffer.from(JSON.stringify({ version: 1, backend: "ax", platform: "linux", arch, executables: {
    codex: { path: nativePath, sha256: hash(files.get(nativePath)!) }, node: { path: "/usr/local/bin/node", sha256: hash(files.get("/usr/local/bin/node")!) }, guest: { path: "/usr/local/bin/ax-task-runner", sha256: hash(files.get("/usr/local/bin/ax-task-runner")!) },
  }, helpers }) + "\n"));
  let sandbox: AxTask | undefined;
  const getTask = vi.fn(async (_ref: AxTaskRef) => sandbox);
  const ensureTask = vi.fn(async (launch: AxTask, _options?: Parameters<AxClient["ensureTask"]>[1]): Promise<AxTask> => {
    const before = await store.getTask(task.id);
    expect(hasTaskAxControlledBackend(before!)).toBe(true);
    expect(before?.workspacePath).toBeUndefined();
    // GetTask supplies creation_timestamp in ObjectMeta, beyond the public
    // route type. It cannot change or invalidate the name/atespace identity.
    expect((before!.payload as any).runnerControlledBackend.workerOptIn).toBe(launch.spec.workerOptIn);
    sandbox = structuredClone({ ...launch, metadata: { ...launch.metadata, creationTimestamp: { seconds: "1", nanos: 0 } }, status: { phase: "Running", actor: ref.name,
      ...(launch.spec.workerOptIn ? { workerOptIn: launch.spec.workerOptIn } : {}) } });
    return sandbox;
  });
  const client = { getTask, ensureTask, resumeTask: vi.fn(async () => sandbox!), waitForReady: vi.fn(async () => sandbox!) };
  const substrate = { getActor: vi.fn(async () => sandbox ? actor : undefined), getActorTemplate: vi.fn(async () => template) };
  const guest = { readFile: vi.fn(async function* (_ref: AxTaskRef, filename: string, _signal?: AbortSignal, _timeoutMs?: number) {
    const data = files.get(filename); if (!data) throw new Error("synthetic private error with hidden credential");
    yield data.subarray(0, 5); yield data.subarray(5);
  }) };
  // Task claims are judged against the database clock (databaseClock), here the test's own clock.
  const db = { $queryRaw: vi.fn(async () => [{ now: new Date() }]) } as any;
  const input = { store, db, client, guest, substrate, taskId: task.id, runOwner: owner, image, atespace: ref.atespace, timeoutMs: 1000, workerOptIn };
  const saved = async () => (await store.getTask(task.id))!.payload as any;
  return { task, ref, input, store, client, substrate, guest, files, actor, template, saved, setSandbox(value: AxTask | undefined) { sandbox = value; } };
}

function runtimeInput(f: Awaited<ReturnType<typeof fixture>>, runtime: Awaited<ReturnType<typeof prepareTaskAxControlledRuntime>>) {
  return { backend: "ax" as const, route: f.ref,
    binding: { taskId: f.task.id, userId: 1, credentialId: "synthetic-credential", provider: "default" as const, model: "synthetic-model", modelProvider: "synthetic-provider", cwd: "/repository" },
    executionRoot: "/workspace", executionId: "synthetic-initial", executable: runtime.executable, executableHash: runtime.executableHash,
    sandbox: "read-only" as const, pins: runtime.pins, isolationPolicy: runtime.isolationPolicy };
}

function streamNative(f: Awaited<ReturnType<typeof fixture>>, bytes: number): string {
  const chunk = Buffer.alloc(4 * 1024 * 1024, 0x5a), digest = createHash("sha256");
  for (let remaining = bytes; remaining > 0; remaining -= chunk.length) digest.update(chunk.subarray(0, Math.min(remaining, chunk.length)));
  const sha256 = digest.digest("hex"), manifest = JSON.parse(f.files.get(manifestPath)!.toString());
  manifest.executables.codex.sha256 = sha256;
  f.files.set(manifestPath, Buffer.from(JSON.stringify(manifest) + "\n"));
  const original = f.guest.readFile.getMockImplementation()!;
  f.guest.readFile.mockImplementation(async function* (ref, filename) {
    if (filename !== native) { yield* original(ref, filename); return; }
    for (let remaining = bytes; remaining > 0; remaining -= chunk.length) yield chunk.subarray(0, Math.min(remaining, chunk.length));
  });
  return sha256;
}

describe("AX controlled backend creation authority", () => {
  it.each(["confirmed", "control or credential state", "unavailable state", "lease replaced after proof", "missing marker"] as const)(
    "recognizes a failed startup without treating an existing controlled execution as unstarted (%s)", async mode => {
      const f = await fixture(native, "amd64", undefined, true);
      const incarnation = { id: "original-controlled-task", created: { seconds: "1796688000", nanos: 0 } };
      let failed: AxTask;
      f.client.ensureTask.mockImplementationOnce(async (launch, options) => {
        expect(launch.spec.command).toEqual(["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"]);
        expect((await f.saved()).runnerControlledBackend.state).toBe("create-intent");
        const created = { ...launch, metadata: { ...launch.metadata, creationTimestamp: incarnation.created }, status: { id: incarnation.id, phase: "Suspended" } };
        failed = { ...created, status: { id: incarnation.id, phase: "Failed", conditions: mode === "missing marker" ? []
          : [{ type: "ResumeFailureConfirmed", status: "True", reason: "OriginalActorReleased" }] } };
        options?.onCreated?.(created);
        return created;
      });
      f.client.resumeTask.mockImplementationOnce(async () => {
        f.setSandbox(failed);
        throw new Error("opaque AX Resume error");
      });
      const confirmNoControlledStartupState = vi.fn(async () => {
        if (mode === "unavailable state") throw new Error("synthetic state read unavailable");
        if (mode === "lease replaced after proof") await f.store.updateTask(f.task.id, { runOwner: "new-owner" });
        return mode !== "control or credential state";
      });
      const result = ensureTaskAxControlledBackend({ ...f.input, confirmNoControlledStartupState });
      if (mode === "confirmed") await expect(result).rejects.toBeInstanceOf(AxDeterministicRefusalError);
      else if (mode === "lease replaced after proof") await expect(result).rejects.toThrow("AX sandbox requires a live Task claim");
      else await expect(result).rejects.toThrow("opaque AX Resume error");
      expect((await f.saved()).runnerSandbox.incarnation).toEqual(incarnation);
      expect((await f.saved()).runnerControlledBackend.state).toBe("create-intent");
      expect(confirmNoControlledStartupState).toHaveBeenCalledTimes(mode === "missing marker" ? 0 : 1);
      expect(f.guest.readFile).not.toHaveBeenCalled();
      expect(f.client.resumeTask).toHaveBeenCalledOnce();
    },
  );

  it.each([undefined, "strict-business-1"])("retains the saved worker opt-in %s across uncertain creation and configuration upgrades", async workerOptIn => {
    const f = await fixture(native, "amd64", workerOptIn), original = f.client.ensureTask.getMockImplementation()!;
    f.client.ensureTask.mockImplementationOnce(async launch => { await original(launch); throw new Error("uncertain CreateTask"); });
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow("uncertain CreateTask");
    const initial = structuredClone(await f.saved());
    expect(initial.runnerControlledBackend.workerOptIn).toBe(workerOptIn);
    if (!workerOptIn) expect(initial.runnerControlledBackend).not.toHaveProperty("workerOptIn");
    const upgraded = { ...f.input, workerOptIn: "new-default" };
    await ensureTaskAxControlledBackend(upgraded);
    const ready = structuredClone(await f.saved());
    expect(ready.runnerSandbox.workerOptIn).toBe(workerOptIn);
    expect(ready.runnerControlledBackend.creationNonce).toBe(initial.runnerControlledBackend.creationNonce);
    expect(ready.runnerControlledBackend.receipt.creation.workerOptIn).toBe(workerOptIn);
    const { hash: receiptHash, ...body } = ready.runnerControlledBackend.receipt;
    const intent = ready.runnerControlledBackend;
    expect(receiptHash).toBe(taskControlHash({ version: 1, taskId: f.task.id, ref: intent.ref, image: intent.image, anchorCommand: intent.anchorCommand,
      creationNonce: intent.creationNonce, ...body, ...(workerOptIn ? { workerOptIn } : {}) }));
    f.client.ensureTask.mockClear(); f.client.resumeTask.mockClear();
    await ensureTaskAxControlledBackend(upgraded);
    await prepareTaskAxControlledRuntime(upgraded);
    expect(await f.saved()).toEqual(ready);
    expect(f.client.ensureTask).not.toHaveBeenCalled(); expect(f.client.resumeTask).not.toHaveBeenCalled();
  });

  it.each(["task", "ack", "missing-selector", "wrong-selector", "extra-label", "extra-selector-field", "saved-binding"])("rejects changed worker placement %s without replacing the retained Actor", async change => {
    const f = await fixture(native, "amd64", "strict-business-1");
    await ensureTaskAxControlledBackend(f.input);
    const before = structuredClone(await f.saved()), task = (await f.client.getTask(f.ref))!;
    if (change === "task") task.spec.workerOptIn = "foreign-pool";
    if (change === "ack") delete task.status!.workerOptIn;
    if (change === "missing-selector") delete f.template.workerSelector;
    if (change === "wrong-selector") f.template.workerSelector!.matchLabels["ate.dev/worker-opt-in"] = "foreign-pool";
    if (change === "extra-label") f.template.workerSelector!.matchLabels.foreign = "extra";
    if (change === "extra-selector-field") (f.template.workerSelector as any).foreign = true;
    if (change === "saved-binding") await f.store.updateTask(f.task.id, { payload: { ...before, runnerSandbox: { ...before.runnerSandbox, workerOptIn: "foreign-pool" } } });
    f.client.ensureTask.mockClear(); f.client.resumeTask.mockClear(); f.guest.readFile.mockClear();
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow(/worker_opt_in/);
    expect(f.client.ensureTask).not.toHaveBeenCalled(); expect(f.client.resumeTask).not.toHaveBeenCalled(); expect(f.guest.readFile).not.toHaveBeenCalled();
  });

  it("rejects an intent/sandbox placement mismatch before recovery can resume", async () => {
    const f = await fixture(native, "amd64", "strict-business-1");
    f.client.ensureTask.mockRejectedValueOnce(new Error("uncertain CreateTask"));
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow("uncertain CreateTask");
    const saved = await f.saved();
    await f.store.updateTask(f.task.id, { payload: { ...saved, runnerSandbox: { ...saved.runnerSandbox, workerOptIn: "foreign-pool" } } });
    f.client.ensureTask.mockClear();
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow("saved_sandbox_worker_opt_in_changed");
    expect(f.client.ensureTask).not.toHaveBeenCalled(); expect(f.client.resumeTask).not.toHaveBeenCalled();
  });

  it.each(["task", "saved-binding"])("preserves the frozen absence of worker opt-in in an old ready intent (%s)", async change => {
    const f = await fixture(); await ensureTaskAxControlledBackend(f.input);
    const before = structuredClone(await f.saved());
    if (change === "task") (await f.client.getTask(f.ref))!.spec.workerOptIn = "injected-pool";
    else await f.store.updateTask(f.task.id, { payload: { ...before, runnerSandbox: { ...before.runnerSandbox, workerOptIn: "injected-pool" } } });
    f.client.ensureTask.mockClear(); f.client.resumeTask.mockClear(); f.guest.readFile.mockClear();
    await expect(ensureTaskAxControlledBackend({ ...f.input, workerOptIn: "new-default" })).rejects.toThrow(/worker_opt_in/);
    expect(f.client.ensureTask).not.toHaveBeenCalled(); expect(f.client.resumeTask).not.toHaveBeenCalled(); expect(f.guest.readFile).not.toHaveBeenCalled();
    expect((await f.saved()).runnerControlledBackend).toEqual(before.runnerControlledBackend);
  });

  it.each(["stable", "workspace-changed", "git-changed"])("freezes build-time Git proof before launch and refuses %s late content", async fault => {
    const f = await fixture(), manifest = JSON.parse(f.files.get(manifestPath)!.toString());
    f.files.set("/opt/ci-agent/ax-workspace.mjs", Buffer.from("trusted-workspace-helper"));
    f.files.set("/usr/bin/git", Buffer.from("trusted-git-executable"));
    manifest.gitProof = { workspaceModuleHash: hash(f.files.get("/opt/ci-agent/ax-workspace.mjs")!), gitExecutableHash: hash(f.files.get("/usr/bin/git")!) };
    f.files.set(manifestPath, Buffer.from(JSON.stringify(manifest)));
    await ensureTaskAxControlledBackend(f.input);
    const runtime = await prepareTaskAxControlledRuntime(f.input), plan = prepareControlledRuntime(runtimeInput(f, runtime)).plan;
    expect(plan.pins.gitProof).toEqual(manifest.gitProof);
    expect((await f.saved()).runnerControlledBackend.receipt.manifest.gitProof).toEqual(manifest.gitProof);
    if (fault === "workspace-changed") f.files.set("/opt/ci-agent/ax-workspace.mjs", Buffer.from("late-script"));
    if (fault === "git-changed") f.files.set("/usr/bin/git", Buffer.from("late-git"));
    if (fault === "stable") await expect(runtime.assertPrepared(plan)).resolves.toBeUndefined();
    else await expect(prepareTaskAxControlledRuntime(f.input)).rejects.toThrow("image_git_proof_changed");
  });
  it.each([
    ["amd64", native],
    ["amd64", native.replace("/codex/codex", "/bin/codex")],
    ["arm64", native.replaceAll("linux-x64", "linux-arm64").replace("x86_64", "aarch64")],
    ["arm64", native.replaceAll("linux-x64", "linux-arm64").replace("x86_64", "aarch64").replace("/codex/codex", "/bin/codex")],
  ])("attests the fixed %s native package layout at %s", async (arch, nativePath) => {
    const f = await fixture(nativePath, arch);
    await ensureTaskAxControlledBackend(f.input);
    const runtime = await prepareTaskAxControlledRuntime(f.input);
    expect(runtime.executable).toBe(nativePath);
    expect(runtime.executableHash).toBe(hash(f.files.get(nativePath)!));
    expect(prepareControlledRuntime(runtimeInput(f, runtime)).plan.bridgeLaunch.executable).toBe(nativePath);
  });

  it.each([
    native.replace("/codex/codex", "/bin/other"),
    native.replace("/codex/codex", "/bin/subdir/codex"),
    native.replace("linux-musl", "linux-gnu").replace("/codex/codex", "/bin/codex"),
    native.replace("x86_64", "aarch64").replace("/codex/codex", "/bin/codex"),
    native.replace("/pnpm/global/5/", "/pnpm/global/50/"),
    "/workspace/vendor/x86_64-unknown-linux-musl/bin/codex",
    native.replace("/vendor/", "/../vendor/").replace("/codex/codex", "/bin/codex"),
  ])("refuses unapproved native package path %s before accepting a creation receipt", async nativePath => {
    const f = await fixture(nativePath);
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow(/invalid_image_(executable_path|manifest)/);
    expect((await f.saved()).runnerControlledBackend.state).toBe("create-intent");
    expect(f.guest.readFile.mock.calls.map(call => call[1])).toEqual([manifestPath]);
  });

  it.each(["pinned", "wrong-directory", "changed"] as const)("binds an optional code-mode host pin from the image manifest: %s", async variant => {
    const f = await fixture(), manifest = JSON.parse(f.files.get(manifestPath)!.toString());
    const hostPath = variant === "wrong-directory" ? "/usr/local/bin/codex-code-mode-host" : `${native.slice(0, native.lastIndexOf("/"))}/codex-code-mode-host`;
    f.files.set(hostPath, Buffer.from("synthetic-code-mode-host-elf"));
    manifest.executables.codeModeHost = { path: hostPath, sha256: hash(variant === "changed" ? "other-bytes" : f.files.get(hostPath)!) };
    f.files.set(manifestPath, Buffer.from(JSON.stringify(manifest) + "\n"));
    if (variant !== "pinned") {
      await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow(variant === "changed" ? "image_executable_hash_changed" : "invalid_image_executable_path");
      return;
    }
    await ensureTaskAxControlledBackend(f.input);
    const runtime = await prepareTaskAxControlledRuntime(f.input);
    expect(runtime.isolationPolicy.codeModeHostExecutableHash).toBe(hash(f.files.get(hostPath)!));
    expect(prepareControlledRuntime(runtimeInput(f, runtime)).plan.isolationPolicy).toEqual(runtime.isolationPolicy);
  });

  it("binds an exclusive Task Actor and actual image content before the first workspace execution", async () => {
    const f = await fixture();
    expect(await ensureTaskAxControlledBackend(f.input)).toEqual(f.ref);
    const payload = await f.saved();
    expect(payload.retained).toBe("business");
    expect(payload.runnerSandbox.command).toEqual(["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"]);
    expect(payload.runnerControlledBackend.state).toBe("ready");
    expect(payload.runnerControlledBackend.receipt.creation).toMatchObject({ actorUid: f.actor.metadata.uid, templateUid: f.template.metadata.uid, image, sandboxClass: 1 });
    const runtime = await prepareTaskAxControlledRuntime(f.input);
    expect(runtime.executable).toBe(native);
    expect(runtime.executableHash).toBe(hash(f.files.get(native)!));
    expect(runtime.isolationPolicy.pid1).toEqual({ role: "guest", command: ["/usr/local/bin/ax-task-runner"], executableHash: hash(f.files.get("/usr/local/bin/ax-task-runner")!) });
    expect(runtime.isolationPolicy.receiptHash).toBe(payload.runnerControlledBackend.receipt.hash);
    expect(runtime.isolationPolicy).not.toHaveProperty("codeModeHostExecutableHash");
    const prepared = prepareControlledRuntime(runtimeInput(f, runtime));
    expect(prepared.plan.isolationPolicy).toEqual(runtime.isolationPolicy);
    expect(prepared.plan.launch.route).toEqual(f.ref);
    expect(f.client.ensureTask).toHaveBeenCalledOnce();
    expect(f.client.resumeTask).not.toHaveBeenCalled();
  });

  it.each(["command", "executable-hash", "docker"])("refuses a backend Node anchor with changed %s at the real runtime boundary", async change => {
    const f = await fixture(); await ensureTaskAxControlledBackend(f.input);
    const runtime = await prepareTaskAxControlledRuntime(f.input), input = runtimeInput(f, runtime);
    if (change === "command") input.isolationPolicy.anchor!.command = ["/usr/local/bin/node", "-e", "setInterval(()=>{},1)"];
    if (change === "executable-hash") input.isolationPolicy.anchor!.executableHash = "b".repeat(64);
    const candidate = change === "docker" ? { ...input, backend: "docker" as const,
      route: { containerId: "c".repeat(64), imageId: `sha256:${"d".repeat(64)}`, labels: { "ci-agent.controlled": "synthetic" }, isolationReceiptHash: input.isolationPolicy.receiptHash },
      isolationPolicy: { ...input.isolationPolicy, pid1: { ...input.isolationPolicy.pid1, role: "anchor" as const, command: ["sleep", "infinity"] } } } : input;
    expect(() => prepareControlledRuntime(candidate)).toThrow("isolation_policy_required");
    expect(f.client.ensureTask).toHaveBeenCalledOnce();
  });

  it("passes the actual backend Node policy through preparation, early role freezing and the production quiet reducer", async () => {
    const f = await fixture(), censusBytes = fs.readFileSync(new URL("../docker/codex-controlled-quiescence.mjs", import.meta.url)), censusHash = hash(censusBytes);
    f.files.set("/opt/ci-agent/codex-controlled-quiescence.mjs", censusBytes);
    const manifest = JSON.parse(f.files.get(manifestPath)!.toString()); manifest.helpers.censusModuleHash = censusHash;
    f.files.set(manifestPath, Buffer.from(JSON.stringify(manifest) + "\n"));
    await ensureTaskAxControlledBackend(f.input);
    const runtime = await prepareTaskAxControlledRuntime(f.input), prepared = prepareControlledRuntime(runtimeInput(f, runtime)), plan = prepared.plan;
    const birth = (pid: number) => ({ platform: "linux" as const, pid, bootId: "a27e2ca4-836c-4ce9-902b-0d4e1903a7d4", startTicks: String(100 + pid) });
    const row = (pid: number, command: readonly string[], executableHash: string, executableBasename: string) => ({ pid, birth: birth(pid), ppid: pid === 1 ? 0 : 1,
      pgrp: pid, session: 1, state: "S", numThreads: 1, fdCount: 3, tidsHash: taskControlHash([String(pid)]), commandHash: taskControlHash(command),
      cmdlineHash: hash(Buffer.from(command.join("\0") + "\0")), executableHash, executableBasename });
    const censusCommand = ["node", "/opt/ci-agent/codex-controlled-quiescence.mjs", "census-pair"];
    const processes = [row(1, runtime.isolationPolicy.pid1.command, runtime.isolationPolicy.pid1.executableHash, "ax-task-runner"),
      row(2, ["node", "/opt/ci-agent/ax-execute.mjs", plan.execution.requestPath, plan.execution.directory, plan.execution.requestHash], runtime.isolationPolicy.nodeExecutableHash, "node"),
      row(3, codexControlledNativeCommand(runtime.executable, plan.pins.bridgeModuleHash), runtime.executableHash, "codex"),
      row(4, ["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "daemon", "--root", plan.root], runtime.isolationPolicy.nodeExecutableHash, "node"),
      row(5, censusCommand, runtime.isolationPolicy.nodeExecutableHash, "node"),
      row(6, runtime.isolationPolicy.anchor!.command, runtime.isolationPolicy.anchor!.executableHash, "node")];
    const sample = { platform: "linux", startedAtNs: "1000000000", finishedAtNs: "1001000000", pidNamespace: "pid:[12345]", bootId: birth(1).bootId,
      collectorPid: 5, collectorModuleHash: censusHash, processes };
    const pair = { version: 1, kind: "census-pair", moduleHash: censusHash, samples: [sample, { ...structuredClone(sample), startedAtNs: "2001000000", finishedAtNs: "2002000000" }] };
    let snapshot: ControlledRuntimeSnapshot | undefined, starts = 0;
    const persistence: ControlledRuntimePersistence = { read: async () => snapshot && structuredClone(snapshot), registerLaunch: async launch => {
      expect(launch).toEqual(snapshot!.record.plan.launch);
    }, compareAndSet: async (revision, record) => {
      expect(revision).toBe(snapshot?.revision); assertControlledRuntimeTransition(snapshot?.record, record);
      snapshot = { revision: (revision ?? -1) + 1, record: structuredClone(record) }; return structuredClone(snapshot);
    } };
    const bindingHash = codexBridgeBindingHash(plan.bridgeLaunch.binding), operations: any[] = [];
    const journal: any[] = [{ version: 1, bindingHash, sequence: 1, kind: "native-started", pid: 3, birth: birth(3), argvHash: taskControlHash(codexControlledNativeCommand(runtime.executable, plan.pins.bridgeModuleHash)) },
      { version: 1, bindingHash, sequence: 2, kind: "bridge-ready", daemon: birth(4) }];
    const status: any = { version: 1, bindingHash, kind: "status", runtime: "LIVE", native: { pid: 3, birth: birth(3) }, initialized: true,
      threadId: "synthetic-owned-thread", journalOffset: "2", operations, toolsQuiescent: false, capabilities: { watch: true, takeover: false } };
    const transport: ControlledRuntimeTransport = { backend: "ax", assertTarget: async () => {}, upload: async () => {},
      startOwner: async () => { starts++; return { processId: "synthetic-wrapper", pid: 2 }; }, inspectOwner: async () => ({ running: true, pid: 2 }),
      censusPair: async () => ({ processId: "synthetic-census", pid: 5, command: censusCommand, exitCode: 0, stdout: JSON.stringify(pair) }),
      bridge: () => async invocation => {
        const command = JSON.parse(invocation.stdin);
        if (command.kind === "status") return JSON.stringify(status);
        if (command.kind === "observe") {
          const after = Number(command.afterOffset), records = journal.slice(after, after + command.limit), next = after + records.length;
          return JSON.stringify({ version: 1, bindingHash, kind: "observe", nextOffset: String(next), hasMore: next < journal.length, records });
        }
        expect(["initialize", "thread-start"]).toContain(command.kind);
        const operation = { opId: command.opId, kind: command.kind, state: "ACKNOWLEDGED", bodyHash: taskControlHash(command) };
        operations.push(operation);
        journal.push({ version: 1, bindingHash, sequence: journal.length + 1, kind: "operation-receipt", opId: operation.opId, bodyHash: operation.bodyHash,
          state: operation.state, threadId: status.threadId, toolsQuiescent: false });
        status.journalOffset = String(journal.length);
        return JSON.stringify({ version: 1, bindingHash, kind: "operation", operation, toolsQuiescent: false });
      } };
    const factory = new ControlledTaskRuntimeFactory(plan, persistence, transport, { assertHeld: async () => {}, bindExecution: async () => {} });
    const launched = await factory.launch(prepared);
    expect(launched.record.isolationRoles?.anchor).toMatchObject({ pid: 6, commandHash: taskControlHash(runtime.isolationPolicy.anchor!.command), executableHash: runtime.isolationPolicy.nodeExecutableHash });
    status.turnObservation = { turnId: "synthetic-final-turn", turnEnded: true, turnEndReceiptHash: "a".repeat(64), activeToolItems: [], unknownNativeRequests: 0, unsupportedChildThreads: false };
    const collected = await factory.collectCensusPair(), roles = collected.isolationRoles, nativeControl = launched.record.frozen!.native;
    const binding = { nativeHash: taskControlHash(nativeControl), executionId: plan.execution.executionId, requestHash: plan.execution.requestHash,
      threadId: nativeControl.threadId, turnId: status.turnObservation.turnId, epoch: 0, turnEndReceiptHash: status.turnObservation.turnEndReceiptHash, journalCursor: status.journalOffset };
    const request = { version: 1, isolation: roles.isolation, binding, runtime: { guest: roles.pid1.reference, anchor: roles.anchor,
      native: { ...roles.native, control: nativeControl }, daemon: roles.daemon, executionWrapper: roles.executionWrapper, collector: collected.collector } };
    const state = { ...binding, turnEnded: true, turnStatus: "completed", bridgeHealthy: true, activeToolItems: [], unknownNativeRequests: 0, subsequentTurnStarted: false };
    const quiet = reduceControlledQuiescence(request, { census: pair.samples[0], state }, { census: pair.samples[1], state });
    expect(quiet).toMatchObject({ toolsQuiescent: true, receipt: { executionId: plan.execution.executionId, requestHash: plan.execution.requestHash } });
    expect(starts).toBe(1); expect(f.client.ensureTask).toHaveBeenCalledOnce(); expect(f.client.resumeTask).not.toHaveBeenCalled();
  });

  it.each([289_101_384, 512 * 1024 * 1024])("attests a streamed %i-byte native image without buffering the complete executable", async bytes => {
    const f = await fixture(), sha256 = streamNative(f, bytes);
    await ensureTaskAxControlledBackend(f.input);
    const runtime = await prepareTaskAxControlledRuntime(f.input);
    expect(runtime.executableHash).toBe(sha256);
    expect(prepareControlledRuntime(runtimeInput(f, runtime)).plan.launch.executableHash).toBe(sha256);
    expect(f.client.ensureTask).toHaveBeenCalledOnce();
    expect(f.client.resumeTask).not.toHaveBeenCalled();
  });

  it("rejects a streamed native image above the 512 MiB ceiling before accepting its creation receipt", async () => {
    const f = await fixture(); streamNative(f, 512 * 1024 * 1024 + 1);
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow("image_file_limit");
    expect((await f.saved()).runnerControlledBackend.state).toBe("create-intent");
    await expect(prepareTaskAxControlledRuntime(f.input)).rejects.toThrow("early_creation_receipt_required");
  });

  it.each(["workspace", "docker-container", "legacy-route"])("refuses %s without creating or blessing its Actor", async mode => {
    const f = await fixture();
    await f.store.updateTask(f.task.id, mode === "workspace" ? { workspacePath: "/workspace/existing" } : mode === "docker-container" ? { containerId: "existing" } : { payload: { runnerSandbox: { version: 1, backend: "ax", ...f.ref, image } } });
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow("fresh_task_required");
    expect(f.client.ensureTask).not.toHaveBeenCalled(); expect(f.guest.readFile).not.toHaveBeenCalled();
  });

  it("rejects a matching but preexisting API Actor before saving a creation intent", async () => {
    const f = await fixture(); f.substrate.getActor.mockResolvedValue(f.actor);
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow("preexisting_actor_not_owned");
    expect(hasTaskAxControlledBackend((await f.store.getTask(f.task.id))!)).toBe(false);
    expect(f.client.ensureTask).not.toHaveBeenCalled();
  });

  it("reconciles an uncertain create under the original saved route and nonce", async () => {
    const f = await fixture(), original = f.client.ensureTask.getMockImplementation()!;
    f.client.ensureTask.mockImplementationOnce(async value => { await original(value); throw new Error("uncertain CreateTask"); });
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow("uncertain CreateTask");
    const before = (await f.saved()).runnerControlledBackend;
    expect(before.state).toBe("create-intent");
    expect(await ensureTaskAxControlledBackend({ ...f.input, image: nextImage })).toEqual(f.ref);
    expect((await f.saved()).runnerControlledBackend.creationNonce).toBe(before.creationNonce);
    expect((await f.saved()).runnerControlledBackend.image).toBe(image);
    expect(f.client.ensureTask).toHaveBeenCalledTimes(2);
    expect(f.client.ensureTask.mock.calls.every(([launch]) => launch.spec.image === image)).toBe(true);
  });

  it("keeps the ready Actor and immutable receipt when the default image changes", async () => {
    const f = await fixture(); await ensureTaskAxControlledBackend(f.input);
    const before = structuredClone(await f.saved()), upgraded = { ...f.input, image: nextImage };
    f.client.ensureTask.mockClear(); f.client.resumeTask.mockClear();
    expect(await ensureTaskAxControlledBackend(upgraded)).toEqual(f.ref);
    const runtime = await prepareTaskAxControlledRuntime(upgraded);
    await runtime.assertPrepared(prepareControlledRuntime(runtimeInput(f, runtime)).plan);
    expect(runtime.isolationPolicy.receiptHash).toBe(before.runnerControlledBackend.receipt.hash);
    expect(await f.saved()).toEqual(before);
    expect(f.client.ensureTask).not.toHaveBeenCalled(); expect(f.client.resumeTask).not.toHaveBeenCalled();
  });

  it("uses the new default image only for a fresh controlled Task", async () => {
    const f = await fixture(); f.template.containers[0]!.image = nextImage;
    await ensureTaskAxControlledBackend({ ...f.input, image: nextImage });
    const saved = await f.saved();
    expect(saved.runnerControlledBackend.image).toBe(nextImage);
    expect(saved.runnerSandbox.image).toBe(nextImage);
    expect(saved.runnerControlledBackend.receipt.creation.image).toBe(nextImage);
    expect(f.client.ensureTask).toHaveBeenCalledOnce();
    expect(f.client.ensureTask.mock.calls[0]![0].spec.image).toBe(nextImage);
  });

  it.each(["task-image", "template-image", "actor-uid", "helper"])("rejects changed actual %s after the default image changes", async change => {
    const f = await fixture(); await ensureTaskAxControlledBackend(f.input);
    const before = structuredClone(await f.saved()), upgraded = { ...f.input, image: nextImage };
    f.client.ensureTask.mockClear(); f.client.resumeTask.mockClear();
    if (change === "task-image") {
      const actual = await f.client.getTask(f.ref); actual!.spec.image = nextImage;
    }
    if (change === "template-image") f.template.containers[0]!.image = nextImage;
    if (change === "actor-uid") f.actor.metadata.uid = "44444444-4444-4444-8444-444444444444";
    if (change === "helper") {
      f.files.set("/opt/ci-agent/codex-controlled-bridge.mjs", Buffer.from("changed helper"));
      await expect(prepareTaskAxControlledRuntime(upgraded)).rejects.toThrow("image_helper_hash_changed");
    } else await expect(ensureTaskAxControlledBackend(upgraded)).rejects.toThrow(change === "actor-uid"
      ? "actor_creation_identity_changed" : /exclusive_actor_identity_unconfirmed|immutable_dedicated_guest_required/);
    expect(await f.saved()).toEqual(before);
    expect(f.client.ensureTask).not.toHaveBeenCalled(); expect(f.client.resumeTask).not.toHaveBeenCalled();
  });

  it.each(["default-fallback", "multiple-containers", "wrong-image", "wrong-runtime", "wrong-entrypoint", "args", "overlay", "read-only-workspace", "snapshot-seed", "current-template"])("rejects actual backend %s even when Task.spec claims the right image", async change => {
    const f = await fixture();
    if (change === "default-fallback") f.actor.actorTemplate = { name: "default-template", atespace: "ax-system" };
    if (change === "multiple-containers") f.template.containers.push(structuredClone(f.template.containers[0]!));
    if (change === "wrong-image") f.template.containers[0]!.image = `registry.test/wrong@sha256:${"b".repeat(64)}`;
    if (change === "wrong-runtime") f.template.sandboxConfig.sandboxClass = 2;
    if (change === "wrong-entrypoint") f.template.containers[0]!.command = ["/bin/sh"];
    if (change === "args") f.template.containers[0]!.args = ["--task-file", "/workspace/writable.yaml"];
    if (change === "read-only-workspace") f.template.containers[0]!.volumeMounts[0]!.readOnly = true;
    if (change === "overlay") f.template.containers[0]!.volumeMounts.push({ name: "foreign", mountPath: "/opt/ci-agent" });
    if (change === "snapshot-seed") f.actor.sourceTag = { name: "another-task", atespace: f.ref.atespace };
    if (change === "current-template") f.actor.status.currentActorTemplateUid = "33333333-3333-4333-8333-333333333333";
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow();
    expect((await f.saved()).runnerControlledBackend.state).toBe("create-intent");
    expect(f.guest.readFile).not.toHaveBeenCalled();
  });

  it.each(["native", "helper", "manifest", "path"])("rejects changed %s content rather than adopting a new baseline", async change => {
    const f = await fixture(); await ensureTaskAxControlledBackend(f.input);
    if (change === "native") f.files.set(native, Buffer.from("modified executable"));
    if (change === "helper") f.files.set("/opt/ci-agent/codex-controlled-bridge.mjs", Buffer.from("modified helper"));
    if (change === "manifest") f.files.set(manifestPath, Buffer.from("synthetic-invalid-json credential-must-stay-hidden"));
    if (change === "path") { const json = JSON.parse(f.files.get(manifestPath)!.toString()); json.executables.codex.path = "/workspace/vendor/x86_64-unknown-linux-musl/codex/codex"; f.files.set(manifestPath, Buffer.from(JSON.stringify(json))); }
    await expect(prepareTaskAxControlledRuntime(f.input)).rejects.toThrow(/image_/);
    expect((await f.saved()).runnerControlledBackend.state).toBe("ready");
  });

  it("uses the attestation deadline for executables, helpers and manifest rereads", async () => {
    const f = await fixture(), signal = new AbortController().signal;
    const input = { ...f.input, signal };
    await ensureTaskAxControlledBackend(input);
    await prepareTaskAxControlledRuntime(input);
    const executablePaths = [native, "/usr/local/bin/node", "/usr/local/bin/ax-task-runner"];
    for (const filename of executablePaths) {
      expect(f.guest.readFile.mock.calls.filter(call => call[1] === filename)).toEqual([
        [f.ref, filename, signal, 30_000],
        [f.ref, filename, signal, 30_000],
      ]);
    }
    const otherReads = f.guest.readFile.mock.calls.filter(call => !executablePaths.includes(call[1]));
    expect(otherReads.some(call => call[1] === manifestPath)).toBe(true);
    expect(otherReads.some(call => call[1] === "/opt/ci-agent/codex-controlled-bridge.mjs")).toBe(true);
    expect(otherReads.every(call => call[2] === signal && call[3] === 30_000)).toBe(true);
  });

  it("cannot adopt a late receipt after workspace creation when the early attestation failed", async () => {
    const f = await fixture(); f.files.delete(manifestPath);
    // Names the fixed image file only, never the Guest's error text.
    const error = await ensureTaskAxControlledBackend(f.input).catch(value => value);
    expect(error.message).toBe("AX controlled backend: image_file_read_failed (codex-controlled-image-pins.json)");
    await f.store.updateTask(f.task.id, { workspacePath: "/workspace/already-used" });
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow("early_creation_receipt_missing");
    await expect(prepareTaskAxControlledRuntime(f.input)).rejects.toThrow("early_creation_receipt_required");
    expect(f.client.ensureTask).toHaveBeenCalledOnce();
  });

  it("never ensures or resumes a replacement Actor once its early receipt exists", async () => {
    const f = await fixture(); await ensureTaskAxControlledBackend(f.input);
    f.client.ensureTask.mockClear(); f.client.resumeTask.mockClear();
    expect(await ensureTaskAxControlledBackend(f.input)).toEqual(f.ref);
    expect(f.client.ensureTask).not.toHaveBeenCalled(); expect(f.client.resumeTask).not.toHaveBeenCalled();
    f.actor.metadata.uid = "44444444-4444-4444-8444-444444444444";
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow("actor_creation_identity_changed");
    expect(f.client.ensureTask).not.toHaveBeenCalled();
  });

  it("keeps the authority guard active across every prepared operation", async () => {
    const f = await fixture(); await ensureTaskAxControlledBackend(f.input);
    const runtime = await prepareTaskAxControlledRuntime(f.input);
    const plan = { launch: { backend: "ax", taskId: f.task.id, executableHash: runtime.executableHash }, execution: { task: f.ref }, bridgeLaunch: { executable: runtime.executable }, pins: runtime.pins, isolationPolicy: runtime.isolationPolicy } as ControlledRuntimePlan;
    await runtime.assertPrepared(plan);
    await expect(runtime.assertPrepared({ ...plan, execution: { ...plan.execution, task: { ...f.ref, name: "another-task" } } })).rejects.toThrow("prepared_backend_identity_changed");
    f.actor.metadata.uid = "44444444-4444-4444-8444-444444444444";
    await expect(runtime.assertPrepared(plan)).rejects.toThrow("actor_creation_identity_changed");
  });

  it("requires an immutable configured image before backend reads or creation", async () => {
    const f = await fixture();
    await expect(ensureTaskAxControlledBackend({ ...f.input, image: "runner:latest" })).rejects.toThrow("immutable_image_required");
    expect(f.client.getTask).not.toHaveBeenCalled(); expect(f.client.ensureTask).not.toHaveBeenCalled();
  });

  it.each(["runner:latest", "runner@sha256:123"])("rejects the mutable or malformed saved controlled image %s after an upgrade", async savedImage => {
    const f = await fixture(); await ensureTaskAxControlledBackend(f.input);
    const payload = await f.saved();
    await f.store.updateTask(f.task.id, { payload: { ...payload, runnerControlledBackend: { ...payload.runnerControlledBackend, image: savedImage } } });
    f.client.getTask.mockClear(); f.client.ensureTask.mockClear(); f.guest.readFile.mockClear();
    await expect(ensureTaskAxControlledBackend({ ...f.input, image: nextImage })).rejects.toThrow("immutable_image_required");
    expect(f.client.getTask).not.toHaveBeenCalled(); expect(f.client.ensureTask).not.toHaveBeenCalled();
    expect(f.guest.readFile).not.toHaveBeenCalled();
  });

  it("treats a malformed saved intent as a routing fence", async () => {
    const f = await fixture(); await f.store.updateTask(f.task.id, { payload: { runnerControlledBackend: null } });
    expect(hasTaskAxControlledBackend((await f.store.getTask(f.task.id))!)).toBe(true);
    await expect(ensureTaskAxControlledBackend(f.input)).rejects.toThrow("invalid_saved_backend_intent");
    expect(f.client.ensureTask).not.toHaveBeenCalled();
  });
});
