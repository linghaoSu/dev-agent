import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { serveProjectTools } from "../../docker/substrate-review/project-tool-socket.ts";
import { createProjectToolTask } from "../../apps/server/src/runtime/project-tool-task.ts";
import type { ProjectToolBackend, ProjectToolPullCredential, ProjectToolReference, ProjectToolSession } from "../../packages/runner/src/project-tools.ts";
import { verifyCacheCollection } from "./cache-collection.mts";

type Execution = Parameters<typeof createProjectToolTask>[0];

const file = (path: string, body: string) => ({ path, content: Buffer.from(body).toString("base64"), executable: false });
const go = (n: number) => file("main.go", `package demo\nfunc count() int { return ${n} }\n`);
const chart = (version: string) => file("chart/Chart.yaml", `apiVersion: v2\nname: demo\nversion: ${version}\n`);
const manifest = file("chart/templates/config.yaml", "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: demo\n");
const original = [go(1), chart("invalid"), manifest, file("obsolete", "old")];
const corrected = [go(2), chart("1.0.0"), manifest];
const check = ["/bin/sh", "-ec", "test -f .cache/project-dependent; go tool compile -o /tmp/check.o main.go; golangci-lint run"];
const helmLint = ["helm", "lint", "chart"];
const initialize = "test ! -e .cache/project-dependent; mkdir -p .cache; touch .cache/project-dependent";
const firstLayer = 'test "$(cat /etc/fixture-go.conf)" = retained';
const verify = firstLayer + '\ntest "$(golangci-lint version)" = 1.0; test "$(cat /etc/fixture-lint.conf)" = enabled';
const tools = ["golangci-lint"];

/** Exercise two tool environments on identical, entirely synthetic task snapshots. */
export async function verifyToolScenario(backend: ProjectToolBackend, input: {
  kind: Execution["kind"]; cli: string; image: string; helmImage: string; network?: string; installLint: string;
  pullCredential?: ProjectToolPullCredential; disconnect(): Promise<void>;
  dropNextRootfsTag?(): void;
}) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const signal = AbortSignal.timeout(720_000);
  let artifacts: ProjectToolReference[] = [];
  const evidence: object[] = [];
  async function prepare(environment: string, image: string, script: string, probe: string, tools: string[] = [],
    previous?: ProjectToolReference & { bytes: number; fullScript: string }) {
    const { pullCredential } = input;
    const { baseId, digest } = await backend.resolve({ image, pullCredential, signal });
    const scope = { taskId: "MR-A", projectId: 101, environment, image, baseDigest: digest, dockerNetwork: input.network,
      version: randomBytes(32).toString("hex"), writable: true, pullCredential };
    const clean = "test ! -e /work/main.go; test ! -e /var/run/docker.sock; test -z \"$FIXTURE_SECRET\"";
    const delta = clean + "\n" + script;
    const fullScript = previous ? previous.fullScript + "\n" + delta : delta;
    const parent = previous && { id: previous.id, version: previous.scope.version, bytes: previous.bytes, fullScript };
    const artifact = await backend.prepare({ baseId, scope, signal, script: delta, verify: probe, tools, parent });
    const ref = { id: artifact.id, signal, scope };
    artifacts.push(ref);
    assert.ok(artifact.bytes > 0 && !artifact.temporary);
    if (parent) assert.equal(artifact.missReason, undefined, "expected an incremental installation");
    evidence.push({ environment, digest, bytes: artifact.bytes, installed: artifact.digests, incremental: !!parent });
    return { ...ref, bytes: artifact.bytes, digests: artifact.digests, fullScript };
  }
  // Inject latency before a real open. Manual runs cross the former five-minute
  // transport deadline, PRs exercise the same continuation at the first poll.
  type Layer = Awaited<ReturnType<typeof prepare>>;
  async function verifyPreparation(first: Layer,
    scenario: "cold" | "deadline" | "cancel" | "late-cancel" | "idle-cancel" | "fallback" | "command" | "missing", replacement?: Layer) {
    const { projectId, environment, image, baseDigest, version, pullCredential } = first.scope;
    const taskId = "MR-" + scenario;
    const holdMs = process.env.GITHUB_EVENT_NAME === "workflow_dispatch" ? 305_000 : 46_000;
    const requests: string[] = [];
    const deadline = new AbortController();
    const cancellation = new AbortController();
    const lateClient = scenario === "late-cancel" ? new AbortController() : undefined;
    let released!: () => void;
    const leaseReleased = new Promise<void>(resolve => { released = resolve; });
    let disconnected!: () => void;
    const firstPollClosed = new Promise<void>(resolve => { disconnected = resolve; });
    let deliveredAt: number | undefined;
    let idle: { pollMs: number; deliveredMs: number; releaseMs: number; retained: string } | undefined;
    let beforeTaskClose: { resources: number; leases: number } | undefined;
    const resources = new Set<string>();
    const leases = new Set<string>();
    const logs: string[] = [];
    const dispatched: string[] = [];
    const resolutions: string[] = [];
    const recovery = scenario === "missing" ? {
      removed: first.id, retired: false, rebuilt: "", temporary: false, published: false, instances: [] as string[], stdout: "",
    } : undefined;
    let opening = false, cancelledUid: string | undefined;
    let opens = 0;
    const confirmed = { name: environment, image, pullCredentialId: pullCredential?.id,
      prewarm: first.fullScript, initialize: "test -f main.go" };
    // Confirmed images can be withdrawn from a registry. These missing tags
    // exercise both real registry clients without changing the working tag.
    const environments = [confirmed];
    if (scenario === "command") {
      environments.push({ ...confirmed, name: "go-alt", image: image.replace(/:current$/, ":missing-go-alt") });
    }
    if (scenario === "fallback") {
      for (const [name, base] of [["go-main", image], ["helm-main", input.helmImage], ["helm-alt", input.helmImage]] as const) {
        assert.match(base, /:current$/);
        environments.push({ ...confirmed, name, image: base.replace(/:current$/, ":missing-" + name) });
      }
    }
    const task = createProjectToolTask({
      task: { id: taskId, project: { id: projectId }, trigger: "MR_ASSIGNED_REVIEW" } as Execution["task"],
      kind: input.kind, platform: "linux/amd64", runOwner: taskId, dockerNetwork: "none",
      signal: AbortSignal.any([signal, cancellation.signal]),
      settings: { environments, maxBytes: 10 * 1024 ** 3, idleDays: 1, ...(scenario === "command"
        ? { candidates: [], discovery: "unavailable" as const }
        : { candidates: [{ image, isDefault: true, jobs: ["go-lint"] }], discovery: "available" as const,
          defaultEnvironment: scenario === "fallback" ? "go-main" : environment }) },
      async credentials(project, ref, id) {
        assert.ok(pullCredential?.dockerConfigDir);
        assert.deepEqual([project, id], [projectId, pullCredential.id]);
        assert.ok(environments.some(env => env.image === ref));
        return { id, projectId, dockerConfigDir: pullCredential.dockerConfigDir, repositoryPrefix: image.split("/go:")[0] };
      },
      async log(message) { logs.push(message); },
      cache: {
        async list() {
          if (replacement && opens) return [{ id: replacement.scope.version, artifact: replacement.id, bytes: replacement.bytes,
            installs: [{ tool: "golangci-lint", version: "1.0", digest: replacement.digests!["golangci-lint"],
              source: "fixture", argv: ["sh", "-ec", input.installLint] }] }];
          return recovery?.retired ? [] : [{ id: version, artifact: first.id, bytes: first.bytes, installs: [] }];
        },
        async acquire(partition, id, lease) {
          assert.deepEqual(partition, { projectId, backend: input.kind });
          assert.equal(id, replacement && opens ? replacement.scope.version : version);
          leases.add(lease.id);
          return true;
        },
        async release(lease, retire) {
          assert.ok(leases.delete(lease.id));
          released();
          if (retire) {
            assert.ok(recovery && !recovery.retired);
            recovery.retired = true;
          }
        },
        async track(_partition, _owner, _version, _name, uid) {
          resources.add(uid);
          recovery?.instances.push(uid);
          // The real backend has created a specific container or Actor. Stop
          // the task here, after cache verification and before command start.
          if ((scenario === "cancel" || lateClient) && opening) {
            cancelledUid = uid;
            if (!lateClient) cancellation.abort();
          }
          return async () => { resources.delete(uid); };
        },
        async publish(_partition, _family, observed, lease, value) {
          assert.ok(recovery && !recovery.published && input.kind === "docker");
          assert.deepEqual(observed, []);
          assert.equal(value.artifact, recovery.rebuilt);
          leases.add(lease.id);
          recovery.published = true;
          return true;
        },
        async partitions() { return []; },
        async collect() {},
      },
      backend: {
        ...backend,
        async resolve(request) {
          const name = environments.find(env => env.image === request.image)!.name;
          try {
            const result = await backend.resolve(request);
            resolutions.push(name + " ready");
            return result;
          } catch (error) {
            resolutions.push(name + " unavailable");
            throw error;
          }
        },
        async prepare(request) {
          assert.ok(recovery?.retired && !recovery.rebuilt, "only the missing version should require a rebuild");
          assert.equal(request.parent, undefined);
          assert.equal(request.scope.baseDigest, baseDigest);
          assert.notEqual(request.scope.version, version);
          // A missing cached version should reheat on either backend. Also lose
          // the new native Tag before its cold verification to exercise the
          // task-only Actor, without substituting a fake restore response.
          input.dropNextRootfsTag?.();
          const built = await backend.prepare(request);
          recovery.rebuilt = built.id;
          recovery.temporary = !!built.temporary;
          if (!built.temporary) artifacts.push({ id: built.id, scope: request.scope, signal });
          return built;
        },
        async open(ref) {
          if (scenario === "cold") await delay(holdMs, undefined, { signal: ref.signal });
          opening = true;
          const session = await backend.open(ref);
          opens++;
          if (replacement && ref.id === replacement.id) {
            // Deliver the actual session after the socket client has exited.
            await firstPollClosed;
            if (!ref.signal.aborted) deliveredAt = Date.now();
            cancelledUid = [...resources].at(-1);
          }
          // Cancel just the waiting request after a real open, before the task
          // can adopt the session. Task shutdown must not be needed to clean up.
          lateClient?.abort();
          if (scenario === "deadline") deadline.abort(new DOMException("private fixture detail", "TimeoutError"));
          return { close: () => session.close(), async run(request) {
            dispatched.push(request.argv[0]);
            assert.equal(request.writable, false);
            return session.run(request);
          } };
        },
      },
    });
    async function checkCLI() {
      const root = await mkdtemp("/tmp/tool-cold-");
      const socket = root + "/run.sock";
      const exec = promisify(execFile);
      const close = await serveProjectTools(socket, async (body, client) => {
        const command = body as { op: string; files?: unknown; argv?: unknown; ticket?: string };
        requests.push(command.op);
        if (command.op !== "run") {
          assert.equal(command.argv, undefined);
          assert.equal(command.files, undefined);
          assert.equal(dispatched.length, requests.filter(op => op === "run").length);
        }
        return task.run(body, lateClient ? AbortSignal.any([client, lateClient.signal]) : client);
      });
      try {
        const cwd = await mkdtemp(root + "/repo-");
        await exec("git", ["init", "-q"], { cwd, signal });
        await writeFile(cwd + "/main.go", "package demo\n");
        const invoke = (...args: string[]) => exec(input.cli, args, {
          cwd, signal, env: { PATH: process.env.PATH, CI_AGENT_PROJECT_TOOL_SOCKET: socket },
        });
        if (scenario === "idle-cancel") {
          assert.ok(replacement);
          assert.equal((await invoke("--", "cat", "/etc/fixture-go.conf")).stdout, "retained\n");
          const live = [...resources], active = [...leases];
          assert.deepEqual([live.length, active.length], [1, 1]);
          // Read the first pending response, close the socket and never send wait.
          const start = Date.now();
          const body = { op: "prepare", tool: "golangci-lint", use: { "golangci-lint": "1.0" } };
          const { stdout } = await exec("curl", ["--unix-socket", socket, "-fsS", "-H", "Content-Type: application/json",
            "--data-binary", JSON.stringify(body), "http://localhost/"], { signal }).finally(disconnected);
          const pollMs = Date.now() - start;
          assert.equal(JSON.parse(stdout).ready, false);
          await Promise.race([leaseReleased, delay(65_000, undefined, { ref: false })]);
          const releaseMs = Date.now() - start;
          assert.ok(pollMs >= 44_000 && releaseMs >= 74_000);
          assert.ok(deliveredAt, "the replacement must open before idle cancellation");
          assert.ok(cancelledUid && !live.includes(cancelledUid));
          assert.deepEqual([...resources], live);
          assert.deepEqual([...leases], active);
          assert.deepEqual(dispatched, ["cat"]);
          const retained = await invoke("--", "sh", "-ec", "test ! -e /etc/fixture-lint.conf; cat /etc/fixture-go.conf");
          assert.equal(retained.stdout, "retained\n");
          assert.equal(opens, 2);
          assert.deepEqual(dispatched, ["cat", "sh"]);
          assert.deepEqual(requests.filter(op => op !== "wait"), ["prepare", "run", "prepare", "prepare", "run"]);
          idle = { pollMs, deliveredMs: deliveredAt - start, releaseMs, retained: live[0] };
          beforeTaskClose = { resources: resources.size, leases: leases.size };
          return;
        }
        if (scenario === "cancel" || lateClient) {
          await assert.rejects(invoke("--env", environment, "--", "go", "version"), {
            code: 125, stderr: /未验证 .*环境准备已取消，命令未启动/,
          });
          assert.ok(cancelledUid);
          assert.deepEqual(requests.filter(op => op !== "wait"), ["prepare"]);
          assert.deepEqual(dispatched, []);
          assert.equal(opens, lateClient ? 1 : 0);
          if (lateClient) {
            await Promise.race([leaseReleased, delay(30_000, undefined, { ref: false })]);
            beforeTaskClose = { resources: resources.size, leases: leases.size };
            assert.deepEqual(beforeTaskClose, { resources: 0, leases: 0 });
          }
          return;
        }
        if (scenario === "command") {
          // No project or CI default. An explicit backup must not displace the command match.
          const result = await invoke("--fallback", "go-alt", "--", "go", "version");
          assert.match(result.stdout, /^go version go/);
          assert.equal(result.stderr, "[project-run] go go version exit=0\n");
          assert.deepEqual(resolutions, ["go ready"]);
          assert.deepEqual(requests.filter(op => op !== "wait"), ["prepare", "run"]);
          assert.deepEqual(dispatched, ["go"]);
          return;
        }
        if (scenario === "fallback") {
          // No CI job: try the project default first and reuse the confirmed CI
          // default when that tag is gone. An explicit fallback is pinned too.
          const selected = await invoke("--", "cat", "/etc/fixture-go.conf");
          assert.equal(selected.stdout, "retained\n");
          assert.equal(selected.stderr, "[project-run] go cat exit=0\n");
          const version = await invoke("--env", "go-main", "--fallback", environment, "--", "go", "version");
          assert.match(version.stdout, /^go version go/);
          assert.equal(version.stderr, "[project-run] go go version exit=0\n");
          await assert.rejects(invoke("--env", "helm-main", "--fallback", "helm-alt", "--", "helm", "lint", "chart"), {
            code: 125, stderr: /未验证 helm 在 helm-main、helm-alt 准备或初始化失败/,
          });
          // A real command failure cannot trigger another image or execution.
          await assert.rejects(invoke("--env", environment, "--fallback", "go-main", "--", "sh", "-c", "exit 7"), {
            code: 7, stderr: "[project-run] go sh exit=7\n",
          });
          assert.deepEqual(resolutions, ["go-main unavailable", "go ready", "go-main unavailable",
            "helm-main unavailable", "helm-alt unavailable"]);
          assert.deepEqual(requests.filter(op => op !== "wait"), ["prepare", "run", "prepare", "run", "prepare", "prepare", "run"]);
          assert.deepEqual(dispatched, ["cat", "go", "sh"]);
          assert.equal(logs.filter(line => line.includes("go-main 准备失败，改用 go 复试")).length, 2);
          assert.ok(logs.some(line => line.includes("未验证 helm 在 helm-main、helm-alt 准备或初始化失败")));
          assert.equal(opens, 1);
          return;
        }
        const response = await invoke("--env", environment, "--", "cat", "/etc/fixture-go.conf");
        assert.equal(response.stdout, "retained\n");
        if (recovery) recovery.stdout = response.stdout;
        assert.equal(response.stderr, "[project-run] go cat exit=0\n");
        assert.equal(requests[0], "prepare");
        assert.equal(requests.at(-1), "run");
        if (scenario === "cold") assert.ok(requests.length >= Math.floor(holdMs / 45_000) + 2);
        assert.ok(requests.slice(1, -1).every(op => op === "wait"));
        assert.deepEqual(dispatched, ["cat"]);
        assert.equal(opens, 1);
      } finally {
        await close();
        await rm(root, { recursive: true, force: true });
      }
    }
    async function checkDeadline() {
      const request = { op: "run", env: environment, files: [go(1)] };
      const cancelled = await task.run({ ...request, argv: ["pwd"] }, deadline.signal);
      const reason = "未验证 go pwd 环境准备超时，命令未启动。";
      assert.deepEqual(cancelled, { stdout: "", stderr: reason + "\n", exitCode: 125 });
      assert.deepEqual(logs, [`[project-run] go ${baseDigest} 缓存命中`, "[project-run] " + reason]);
      assert.deepEqual(dispatched, []);
      assert.deepEqual([resources.size, leases.size], [1, 1]);
      const read = await task.run({ ...request, argv: ["cat", "/etc/fixture-go.conf"] }, signal);
      assert.deepEqual(read, { stdout: "retained\n", stderr: "[project-run] go cat exit=0\n", exitCode: 0 });
      assert.equal(logs.at(-1), "[project-run] go cat 退出码 0");
      const exited = await task.run({ ...request, argv: ["sh", "-c", "printf ran; exit 125"] }, signal);
      assert.deepEqual(exited, { stdout: "ran", stderr: "[project-run] go sh exit=125\n", exitCode: 125 });
      assert.equal(logs.at(-1), "[project-run] go sh 退出码 125");
      assert.deepEqual(dispatched, ["cat", "sh"]);
      assert.equal(opens, 1);
    }
    try {
      if (scenario === "deadline") await checkDeadline();
      else await checkCLI();
    } finally {
      await task.close();
    }
    assert.deepEqual([resources.size, leases.size], [0, 0]);
    if (recovery) {
      const native = input.kind === "substrate";
      assert.ok(recovery.retired && recovery.rebuilt && recovery.rebuilt !== recovery.removed);
      assert.equal(recovery.temporary, native);
      assert.equal(recovery.published, !native);
      // Native producer and clean task Actor, or Docker warmup, cold verifier and command host.
      assert.equal(new Set(recovery.instances).size, native ? 2 : 3);
      const reason = native ? "ROOTFS 恢复验证失败，已在本次任务重新预热" : "恢复失败，已重新预热";
      assert.deepEqual(logs, ["[project-run] go " + baseDigest + " 缓存未命中，" + reason, "[project-run] go cat 退出码 0"]);
    }
    evidence.push({ taskId, environment, ...(scenario === "cold" && { holdMs }),
      ...(scenario === "deadline" ? { deadline: "after-open" } : { requests }),
      cancelledUid, beforeTaskClose, idle, resolutions, opens, dispatched, logs, recovery,
      remainingResources: resources.size, remainingLeases: leases.size });
  }
  async function withTool(ref: ProjectToolReference, taskId: string, action: (session: ProjectToolSession) => Promise<void>) {
    const writable = taskId === "MR-A";
    const session = await backend.open({ ...ref, scope: { ...ref.scope, taskId, writable, dockerNetwork: writable ? input.network : "none" } });
    try {
      await action({ ...session, async run(request) {
        const result = await session.run(request);
        evidence.push({ taskId, environment: ref.scope.environment, command: request.argv[0], exitCode: result.exitCode,
          stdout: result.stdout, stderr: result.stderr, changed: result.files?.map(f => f.path), deleted: result.deleted });
        return result;
      } });
    } finally {
      await session.close();
    }
  }
  try {
    // Only remove this invocation's private artifact. Keep its metadata in
    // the fixture cache so the next task encounters a real storage miss.
    const warmGo = "test ! -e /etc/fixture-go.conf; go version; echo retained > /etc/fixture-go.conf; chmod 644 /etc/fixture-go.conf";
    const disposable = await prepare("go", input.image, warmGo, firstLayer);
    await backend.remove(disposable);
    await verifyPreparation(disposable, "missing");
    const first = await prepare("go", input.image, warmGo, firstLayer);
    for (const scenario of ["command", "deadline", "cold", "cancel", "late-cancel", "fallback"] as const) await verifyPreparation(first, scenario);
    const helm = await prepare("helm", input.helmImage, "helm version --short", "helm version --short");
    const initial = { files: original, writable: true, signal };
    await withTool(first, "MR-A", async session => {
      const missing = await session.run({ ...initial, argv: check, initialize });
      assert.equal(missing.exitCode, 127);
      assert.match(missing.stderr, /golangci-lint/);
      assert.notEqual((await session.run({ ...initial, argv: ["sh", "-c", "command -v golangci-lint"] })).exitCode, 0);
    });
    await withTool(helm, "MR-A", async session => {
      assert.notEqual((await session.run({ ...initial, argv: helmLint })).exitCode, 0);
    });
    const installed = await prepare("go", input.image, firstLayer + "\n" + input.installLint, verify, tools, first);
    assert.match(installed.digests?.["golangci-lint"] ?? "", /^[a-f0-9]{64}$/);
    await verifyPreparation(first, "idle-cancel", installed);
    await input.disconnect();
    await withTool(installed, "MR-A", async session => {
      const failed = await session.run({ ...initial, argv: check, initialize });
      assert.equal(failed.exitCode, 1);
      assert.match(failed.stderr, /main.go/);
      const fixed = await session.run({ ...initial, argv: ["sh", "-ec",
        "sed -i 's/return 1/return 2/' main.go; sed -i 's/invalid/1.0.0/' chart/Chart.yaml; rm obsolete"] });
      assert.deepEqual(fixed.files, [chart("1.0.0"), go(2)]);
      assert.deepEqual(fixed.deleted, ["obsolete"]);
      assert.equal((await session.run({ ...initial, files: corrected, argv: check })).exitCode, 0);
    });
    await withTool(helm, "MR-A", async session => {
      assert.equal((await session.run({ ...initial, files: corrected, argv: helmLint })).exitCode, 0);
    });
    const proof = { ...installed, verify, tools };
    assert.equal(await backend.verify({ ...proof, digests: { "golangci-lint": "0".repeat(64) } }), false);
    for (const changed of [{ projectId: 102 }, { environment: "other" }, { baseDigest: "sha256:" + "f".repeat(64) }]) {
      assert.equal(await backend.verify({ ...proof, scope: { ...installed.scope, ...changed } }), false);
    }
    for (const taskId of ["MR-B", "Issue"]) {
      assert.equal(await backend.verify({ ...proof, scope: { ...installed.scope, taskId, writable: false } }), true);
      const request = { files: corrected, writable: true, signal };
      await withTool(installed, taskId, async session => {
        const readOnly = await session.run({ ...request, argv: ["sh", "-ec", "rm main.go; touch unexpected"], initialize });
        assert.equal(readOnly.exitCode, 0);
        assert.ok(!readOnly.files?.length && !readOnly.deleted?.length);
        assert.equal((await session.run({ ...request, argv: check })).exitCode, 0);
      });
      await withTool(helm, taskId, async session => {
        assert.equal((await session.run({ ...request, argv: helmLint })).exitCode, 0);
      });
    }
    const collection = await verifyCacheCollection(backend, input.kind, {
      helm: { ...helm, verify: "helm version --short" }, go: { ...first, verify: firstLayer }, installed: proof,
    });
    // Leave the final daemon / Control check independent of emergency cleanup.
    artifacts = artifacts.filter(ref => !collection.removed.includes(ref.id));
    evidence.push(collection);
    return evidence;
  } finally {
    for (const ref of artifacts.reverse()) await backend.remove({ ...ref, signal: AbortSignal.timeout(30_000) });
  }
}
