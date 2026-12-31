import { request } from "node:http";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { onTestFinished, expect, it, vi } from "vitest";
import { createDockerTaskRuntime } from "../apps/server/src/runtime/docker/task-runtime.ts";
import type { BatchExecutionOptions, PersistentContainerOptions, RunnerVolumeMount } from "../packages/runner/src/agent-runner.ts";
import type { Task } from "../packages/shared/src/types.ts";

it.skipIf(process.platform !== "linux").each([
  { retained: false, blocked: false }, { retained: true, blocked: false }, { retained: false, blocked: true },
])("uses a short task-only socket without blocking ordinary Docker work, retained=$retained blocked=$blocked", async ({ retained, blocked }) => {
  const root = await mkdtemp("/tmp/tools-");
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, "workspace-".repeat(10));
  if (blocked) await writeFile(workspaceRoot, "");
  const addLog = vi.fn();
  const task: Task = { id: "task", status: "RUNNING", trigger: "SLASH_REVIEW", project: { id: 10, pathWithNamespace: "team/demo" },
    agent: "codex", payload: {}, createdAt: new Date().toISOString(), dedupeKey: "socket" };
  const run = vi.fn(async () => ({ stdout: "available", stderr: "", exitCode: 0 }));
  let mount: RunnerVolumeMount | undefined;
  const launch = async (options: BatchExecutionOptions) => {
    if (!retained) mount = options.volumeMounts?.[0];
    if (blocked) {
      expect(options.env?.CI_AGENT_PROJECT_TOOL_SOCKET).toBeUndefined();
      expect(mount).toBeUndefined();
      return 0;
    }
    expect(mount).toMatchObject({ destination: "/run/ci-agent-tools", readOnly: true });
    const socket = options.env!.CI_AGENT_PROJECT_TOOL_SOCKET;
    expect(socket).toMatch(/^\/run\/ci-agent-tools\/[0-9a-f]{32}\.sock$/);
    const short = join(root, "alias");
    await symlink(mount!.source, short);
    const body = JSON.stringify({ op: "list" });
    const result = await new Promise<string>((resolve, reject) => {
      const req = request({ socketPath: join(short, basename(socket)), method: "POST", path: "/",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, res => {
          const chunks: Buffer[] = [];
          res.on("data", chunk => chunks.push(chunk));
          res.on("end", () => resolve(Buffer.concat(chunks).toString()));
        });
      req.on("error", reject);
      req.end(body);
    });
    expect(JSON.parse(result)).toEqual({ stdout: "available", stderr: "", exitCode: 0 });
    return 0;
  };
  const containerName = "review";
  const runtime = createDockerTaskRuntime({
    executePrompt: launch, executePromptInContainer: launch, containerLaunch: vi.fn(), stopPersistentContainer: vi.fn(),
    imageId: vi.fn(), imageLabels: vi.fn(), checkAuth: vi.fn(), cancelTask: vi.fn(),
    async ensurePersistentContainer(input: PersistentContainerOptions) {
      mount = input.volumeMounts?.[0];
      return containerName;
    },
  }, { workspaceRoot, port: 8000 }, { getTask: vi.fn(), addLog, getIssuePlanArtifact: vi.fn() },
  undefined, undefined, { configured: async () => true, enabled: () => true, run,
    prepare: vi.fn(), forReview: vi.fn(), collect: vi.fn(), close: vi.fn(), stop: vi.fn() });
  if (retained) await runtime.prepareRetainedWorkspace({ containerName, runnerImage: "test", workspaceHostPath: root }, undefined, 10);
  const code = await runtime.startTask({ task, runOwner: "owner", events: { onStdout() {}, onStderr() {} },
    options: { taskId: task.id, projectPath: "team/demo", agent: task.agent, prompt: "test", runnerImage: "test", dockerNetwork: "none" },
    ...(retained && { retained: { containerName } }) });
  expect(code).toBe(0);
  if (blocked) {
    expect(addLog).toHaveBeenCalledWith("task", "system", expect.stringContaining("未验证"));
    expect(run).not.toHaveBeenCalled();
    return;
  }
  expect(run).toHaveBeenCalledWith("task", "owner", "docker", { op: "list" }, expect.any(AbortSignal));
  if (retained) expect(await readdir(mount!.source)).toEqual([]);
  else expect(await readdir(workspaceRoot)).toEqual([]);
});
