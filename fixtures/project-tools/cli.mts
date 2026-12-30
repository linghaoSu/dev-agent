// Exercise the production CLI, socket, task orchestration and each real backend together.
// Only persistence and the project binding are in memory. No GitLab account is involved.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { ProjectToolCache, ToolInstall } from "../../apps/server/src/runtime/project-tool-cache.ts";
import { createProjectToolTask } from "../../apps/server/src/runtime/project-tool-task.ts";
import { serveProjectTools } from "../../docker/substrate-review/project-tool-socket.ts";
import type { ProjectToolBackend, ProjectToolPullCredential } from "../../packages/runner/src/project-tools.ts";

const exec = promisify(execFile);
type Execution = Parameters<typeof createProjectToolTask>[0];

export async function verifyProjectRun(backend: ProjectToolBackend, input: {
  kind: Execution["kind"]; cli: string; image: string; installLint: string; network?: string; signal: AbortSignal;
  pullCredential?: ProjectToolPullCredential; disconnect(): Promise<void>;
}) {
  const rows: Parameters<ProjectToolCache["publish"]>[4][] = [];
  const leases = new Set<string>();
  const evidence: string[] = [];
  let family: string | undefined;
  const cache: ProjectToolCache = {
    async list(key) {
      family ??= key;
      assert.equal(key, family);
      return rows.slice();
    },
    async publish(_partition, key, observed, lease, value) {
      assert.equal(key, family);
      assert.deepEqual(observed, rows.map(row => row.id));
      rows.unshift(value);
      leases.add(lease.id);
      return true;
    },
    async acquire(_partition, id, lease) {
      assert.equal(id, rows[0].id);
      leases.add(lease.id);
      return true;
    },
    async release(lease, retire) {
      assert.ok(!retire && leases.delete(lease.id));
    },
    async partitions() { return []; },
    async track() { return async () => {}; },
    async collect() { assert.equal(leases.size, 0); },
  };
  const { image, pullCredential, signal } = input;
  const projectId = 102;
  const root = await mkdtemp("/tmp/tool-cli-");
  const checkout = await mkdtemp(root + "/checkout-");
  const path = checkout + "/main.go";
  const staged = "package demo\nfunc count()int{return 1}\n";
  const modified = staged.replace("return 1", "return 2");
  const formatted = "package demo\n\nfunc count() int { return 2 }\n";
  const git = (...args: string[]) => exec("git", args, { cwd: checkout, signal });
  try {
    await git("init", "-q");
    await writeFile(path, staged);
    await git("add", "main.go");
    await writeFile(path, modified);

    for (const writable of [true, false]) {
      const id = writable ? "MR-A" : "MR-B";
      const task = createProjectToolTask({
        task: { id, project: { id: projectId }, trigger: writable ? "MR_AUTO_FIX" : "MR_ASSIGNED_REVIEW" } as Execution["task"],
        platform: "linux/amd64", kind: input.kind, runOwner: id, backend, cache, signal,
        dockerNetwork: writable ? input.network : "none",
        settings: {
          environments: [{ name: "go", image, pullCredentialId: pullCredential?.id,
            prewarm: "test ! -e /work/main.go", initialize: "test -f main.go" }],
          candidates: [{ image, isDefault: true, jobs: ["lint"] }],
          defaultEnvironment: "go", discovery: "available", maxBytes: 10 * 1024 ** 3, idleDays: 1,
        },
        async credentials(project, ref, name) {
          assert.ok(pullCredential?.dockerConfigDir);
          assert.deepEqual([project, ref, name], [projectId, image, pullCredential.id]);
          return { id: name, dockerConfigDir: pullCredential.dockerConfigDir, projectId, repositoryPrefix: image.split("/go:")[0] };
        },
        async log(message) { evidence.push(id + " " + message); },
      });
      const socket = root + "/" + id + ".sock";
      const close = await serveProjectTools(socket, task.run);
      const invoke = async (...args: string[]) => (await exec(input.cli, args, {
        cwd: checkout, env: { PATH: process.env.PATH, CI_AGENT_PROJECT_TOOL_SOCKET: socket }, signal,
      })).stdout;
      try {
        const list = JSON.parse(await invoke("list"));
        assert.equal(list.writable, writable);
        assert.equal(list.defaultEnvironment, "go");
        assert.deepEqual(list.environments, [{ name: "go", image, jobs: ["lint"] }]);
        if (writable) {
          assert.equal(rows.length, 0);
          assert.equal(await invoke("--", "cat", "main.go"), modified);
          await assert.rejects(invoke("--", "sh", "-ec", "golangci-lint run"), { code: 127 });
          const report = await invoke("install", "--env", "go", "--tool", "golangci-lint",
            "--version", "1.0", "--source", "fixture", "--", "/bin/sh", "-ec", input.installLint);
          assert.match(report, /golangci-lint 1\.0 fixture sha256:[0-9a-f]{64}/);
          evidence.push(id + " [project-run install] " + report.trim());
          await input.disconnect();
          assert.equal(await invoke("--", "golangci-lint", "run"), "main.go ok\n");
          await assert.rejects(invoke("--", "sh", "-ec", "touch /tmp/task-marker; fixture-fmt -l main.go"), { code: 127 });
          const second = await invoke("install", "--env", "go", "--tool", "fixture-fmt",
            "--version", "1.27", "--source", "base-image", "--", "/bin/sh", "-ec", [
              "test ! -e /work/main.go; test ! -e /tmp/task-marker",
              'test "$(golangci-lint version)" = 1.0',
              'install -m 0755 "$(command -v gofmt)" /usr/local/bin/fixture-fmt',
            ].join("\n"));
          assert.match(second, /fixture-fmt 1\.27 base-image sha256:[0-9a-f]{64}/);
          evidence.push(id + " [project-run install] " + second.trim());
          await invoke("--env", "go", "--", "fixture-fmt", "-w", "main.go");
        } else {
          assert.equal(await invoke("--", "fixture-fmt", "-l", "main.go"), "");
          assert.equal(await invoke("--", "golangci-lint", "run"), "main.go ok\n");
          await invoke("--", "sh", "-ec", "rm main.go; touch generated");
          await assert.rejects(readFile(checkout + "/generated"), { code: "ENOENT" });
          assert.equal(await invoke("--", "cat", "main.go"), formatted);
          assert.ok(evidence.some(line => line.startsWith(id) && line.includes("缓存命中")));
        }
        const inventory: Omit<ToolInstall, "argv">[] = JSON.parse(await invoke("list")).environments[0].installed;
        assert.equal(rows.length, 3);
        assert.deepEqual(inventory, [
          { tool: "golangci-lint", version: "1.0", source: "fixture", digest: rows[1].installs[0].digest },
          { tool: "fixture-fmt", version: "1.27", source: "base-image", digest: rows[0].installs[1].digest },
        ]);
        // Compare both the installing and the offline reader's inventory with the files they actually run.
        const hashes = await invoke("--", "sha256sum", "/usr/local/bin/golangci-lint", "/usr/local/bin/fixture-fmt");
        assert.equal(hashes, inventory.map(({ tool, digest }) => digest + "  /usr/local/bin/" + tool + "\n").join(""));
        for (const { tool, version, source, digest } of inventory) {
          const receipt = [tool, version, source, "sha256:" + digest].join(" ");
          assert.ok(evidence.includes(id + " [project-run] go " + receipt));
          if (writable) assert.ok(evidence.includes(id + " [project-run install] " + receipt));
        }
        evidence.push(id + " [project-run list] " + JSON.stringify(inventory), id + " [sha256sum] " + hashes.trim());
        assert.equal(await readFile(path, "utf8"), formatted);
        assert.equal((await git("show", ":main.go")).stdout, staged);
      } finally {
        await close();
        await task.close();
      }
      assert.equal(leases.size, 0);
    }
    return evidence;
  } finally {
    await rm(root, { recursive: true, force: true });
    for (const row of rows) {
      await backend.remove({ id: row.artifact, signal: AbortSignal.timeout(30_000),
        scope: { projectId, environment: row.environment, image, baseDigest: row.baseDigest,
          version: row.id, writable: false, taskId: "cleanup" } });
    }
  }
}
