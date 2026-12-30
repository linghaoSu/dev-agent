import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { createProjectToolCache } from "../../apps/server/src/runtime/project-tool-cache.ts";
import { createProjectToolTask } from "../../apps/server/src/runtime/project-tool-task.ts";
import { serveProjectTools } from "../../docker/substrate-review/project-tool-socket.ts";
import type { ProjectToolBackend } from "../../packages/runner/src/project-tools.ts";

export async function verifyOnlyVolume(backend: ProjectToolBackend, cli: string, image: string, installLint: string) {
  const url = process.env.DATABASE_URL;
  assert.ok(url && /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:\d+\/project_tools_fixture$/.test(url));
  const db = new PrismaClient({ datasources: { db: { url } } });
  const cache = createProjectToolCache(db, undefined);
  const signal = AbortSignal.timeout(360_000);
  const taskId = "MR-only-volume", runOwner = "fixture-worker", projectId = 101;
  const requests: string[] = [], dispatched: string[] = [], logs: string[] = [], instances: string[] = [];
  const prewarm = [
    "test ! -e /work/main.go; test ! -e /etc/p09; test ! -e /fixture-volume/p09",
    "test ! -e /usr/local/bin/golangci-lint",
    installLint,
    'test "$(golangci-lint version)" = 1.0',
    'printf "%s\\n" "$(cat /run/ci-agent-trust/actor-uid)" > /etc/p09',
    "cp /etc/p09 /fixture-volume/p09",
    "chmod 644 /etc/p09 /fixture-volume/p09",
  ].join("\n");
  const initialize = 'test -f main.go; test ! -e /.dev-agent-rootfs; test "$(golangci-lint version)" = 1.0';
  const root = await mkdtemp("/tmp/p09-");
  const cwd = root + "/repo", socket = root + "/run.sock";
  const exec = promisify(execFile);
  try {
    await mkdir(cwd);
    await exec("git", ["init", "-q"], { cwd, signal });
    await writeFile(cwd + "/main.go", "package demo\nfunc count() int { return 2 }\n");
    await db.task.create({ data: { id: taskId, projectId, runOwner, status: "RUNNING",
      runClaimUntil: new Date(Date.now() + 600_000), projectPath: "team/demo", trigger: "SLASH_REVIEW",
      dedupeKey: taskId, payloadJson: {} } });
    const task = createProjectToolTask({
      task: { id: taskId, project: { id: projectId }, trigger: "SLASH_REVIEW" } as Parameters<typeof createProjectToolTask>[0]["task"],
      kind: "substrate", platform: "linux/amd64", signal, runOwner,
      settings: { environments: [{ name: "go", image, prewarm, initialize }], defaultEnvironment: "go",
        candidates: [], discovery: "skipped", maxBytes: 1024 ** 3, idleDays: 1 },
      async credentials() { throw new Error("unexpected credential request"); },
      async log(line) { logs.push(line); },
      cache: { ...cache, async track(...args) {
        instances.push(args[4]);
        return cache.track(...args);
      } },
      backend: { ...backend, async open(ref) {
        assert.equal(ref.id.split(":")[1], instances[1]);
        const session = await backend.open(ref);
        return { ...session, async run(input) {
          dispatched.push(input.argv[0]);
          return session.run(input);
        } };
      } },
    });
    const close = await serveProjectTools(socket, (body, client) => {
      requests.push((body as { op: string }).op);
      return task.run(body, client);
    });
    let stdout: string, active: { uid: string }[];
    try {
      const reply = await exec(cli, ["--env", "go", "--", "sh", "-ec",
        "mkdir /tmp/p09-once; golangci-lint run; cat /etc/p09 /fixture-volume/p09"],
        { cwd, signal, env: { PATH: process.env.PATH, CI_AGENT_PROJECT_TOOL_SOCKET: socket } });
      assert.equal(reply.stderr, "[project-run] go sh exit=0\n");
      stdout = reply.stdout;
      assert.equal(instances.length, 2);
      assert.notEqual(instances[0], instances[1]);
      assert.equal(stdout, "main.go ok\n" + (instances[1] + "\n").repeat(2));
      active = await db.projectToolResource.findMany({ select: { uid: true } });
      assert.deepEqual(active, [{ uid: instances[1] }]);
      assert.equal(await db.projectToolVersion.count(), 0);
      assert.equal(await db.projectToolLease.count(), 0);
    } finally {
      await close();
      await task.close();
    }
    assert.deepEqual(requests.filter(op => op !== "wait"), ["prepare", "run"]);
    assert.deepEqual(dispatched, ["sh"]);
    assert.equal(logs.length, 2);
    assert.match(logs[0], /^\[project-run\] go sha256:[0-9a-f]{64} 缓存未命中，ROOTFS 快照不可用，已在本次任务重新预热$/);
    assert.equal(logs[1], "[project-run] go sh 退出码 0");
    const remainingResources = await db.projectToolResource.count();
    const remainingLeases = await db.projectToolLease.count();
    const versions = await db.projectToolVersion.count();
    assert.deepEqual([versions, remainingLeases, remainingResources], [0, 0, 0]);
    return [{ taskId, instances, requests, dispatched, logs, stdout, active, versions, remainingLeases, remainingResources }];
  } finally {
    await db.$disconnect();
    await rm(root, { recursive: true, force: true });
  }
}
