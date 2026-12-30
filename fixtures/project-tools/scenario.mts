import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { serveProjectTools } from "../../docker/substrate-review/project-tool-socket.ts";
import { createProjectToolTask } from "../../apps/server/src/runtime/project-tool-task.ts";
import type { ProjectToolBackend, ProjectToolPullCredential, ProjectToolReference, ProjectToolSession } from "../../packages/runner/src/project-tools.ts";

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
}) {
  const signal = AbortSignal.timeout(720_000);
  const artifacts: ProjectToolReference[] = [];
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
  async function verifyPreparation(first: Awaited<ReturnType<typeof prepare>>, scenario: "cold" | "deadline" | "cancel" | "fallback") {
    const { projectId, environment, image, baseDigest, version, pullCredential } = first.scope;
    const taskId = "MR-" + scenario;
    const holdMs = process.env.GITHUB_EVENT_NAME === "workflow_dispatch" ? 305_000 : 46_000;
    const requests: string[] = [];
    const deadline = new AbortController();
    const cancellation = new AbortController();
    const resources = new Set<string>();
    const leases = new Set<string>();
    const logs: string[] = [];
    const dispatched: string[] = [];
    const resolutions: string[] = [];
    let opening = false, cancelledUid: string | undefined;
    let opens = 0;
    const confirmed = { name: environment, image, pullCredentialId: pullCredential?.id,
      prewarm: first.fullScript, initialize: "test -f main.go" };
    // Confirmed images can be withdrawn from a registry. These missing tags
    // exercise both real registry clients without changing the working tag.
    const environments = [confirmed];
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
      settings: { environments, candidates: [{ image, isDefault: true, jobs: ["go-lint"] }],
        defaultEnvironment: scenario === "fallback" ? "go-main" : environment,
        discovery: "available", maxBytes: 10 * 1024 ** 3, idleDays: 1 },
      async credentials(project, ref, id) {
        assert.ok(pullCredential?.dockerConfigDir);
        assert.deepEqual([project, id], [projectId, pullCredential.id]);
        assert.ok(environments.some(env => env.image === ref));
        return { id, projectId, dockerConfigDir: pullCredential.dockerConfigDir, repositoryPrefix: image.split("/go:")[0] };
      },
      async log(message) { logs.push(message); },
      cache: {
        async list() { return [{ id: version, artifact: first.id, bytes: first.bytes, installs: [] }]; },
        async acquire(partition, id, lease) {
          assert.deepEqual(partition, { projectId, backend: input.kind });
          assert.equal(id, version);
          leases.add(lease.id);
          return true;
        },
        async release(lease, retire) { assert.ok(!retire && leases.delete(lease.id)); },
        async track(_partition, _owner, _version, _name, uid) {
          resources.add(uid);
          // The real backend has created a specific container or Actor. Stop
          // the task here, after cache verification and before command start.
          if (scenario === "cancel" && opening) {
            cancelledUid = uid;
            cancellation.abort();
          }
          return async () => { resources.delete(uid); };
        },
        async publish() { return assert.fail("read-only fixture cache"); },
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
        async prepare() { return assert.fail("must reuse the first artifact"); },
        async open(ref) {
          if (scenario === "cold") await delay(holdMs, undefined, { signal: ref.signal });
          opening = true;
          const session = await backend.open(ref);
          opens++;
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
        return task.run(body, client);
      });
      try {
        const cwd = await mkdtemp(root + "/repo-");
        await exec("git", ["init", "-q"], { cwd, signal });
        await writeFile(cwd + "/main.go", "package demo\n");
        const invoke = (...args: string[]) => exec(input.cli, args, {
          cwd, signal, env: { PATH: process.env.PATH, CI_AGENT_PROJECT_TOOL_SOCKET: socket },
        });
        if (scenario === "cancel") {
          await assert.rejects(invoke("--env", environment, "--", "go", "version"), {
            code: 125, stderr: /未验证 .*环境准备已取消，命令未启动/,
          });
          assert.ok(cancelledUid);
          assert.deepEqual(requests.filter(op => op !== "wait"), ["prepare"]);
          assert.deepEqual(dispatched, []);
          assert.equal(opens, 0);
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
            code: 125, stderr: /未验证 .*helm-main、helm-alt 准备或初始化失败/,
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
          assert.ok(logs.some(line => line.includes("未验证") && line.includes("helm-main、helm-alt")));
          assert.equal(opens, 1);
          return;
        }
        const response = await invoke("--env", environment, "--", "cat", "/etc/fixture-go.conf");
        assert.equal(response.stdout, "retained\n");
        assert.equal(response.stderr, "[project-run] go cat exit=0\n");
        assert.equal(requests[0], "prepare");
        assert.equal(requests.at(-1), "run");
        assert.ok(requests.length >= Math.floor(holdMs / 45_000) + 2);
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
    evidence.push({ taskId, environment, ...(scenario === "cold" && { holdMs }),
      ...(scenario === "deadline" ? { deadline: "after-open" } : { requests }),
      cancelledUid, resolutions, opens, dispatched, logs,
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
    const first = await prepare("go", input.image, "go version; echo retained > /etc/fixture-go.conf; chmod 644 /etc/fixture-go.conf", firstLayer);
    for (const scenario of ["deadline", "cold", "cancel", "fallback"] as const) await verifyPreparation(first, scenario);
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
    return evidence;
  } finally {
    for (const ref of artifacts.reverse()) await backend.remove({ ...ref, signal: AbortSignal.timeout(30_000) });
  }
}
