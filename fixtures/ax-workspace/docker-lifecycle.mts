import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";

export async function verifyDockerLifecycle(workspacePath: string, head: string, runnerImage: string) {
  const taskId = "fixed-revision-lifecycle";
  const runner = new DockerAgentRunner();
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
  const output = Promise.withResolvers<{ head: string; pid: number; content: string }>();
  const timeout = setTimeout(() => output.reject(new Error("No Docker child running receipt")), 30_000);
  let text = "";
  const run = runner.executePrompt({
    taskId, agent: "codex", projectPath: "synthetic/project", runnerImage, prompt: "",
    workspaceHostPath: workspacePath, workspaceContainerPath: "/workspace", dockerNetwork: "none",
    env: { CODEGRAPH_INIT_ENABLED: "0" },
    executables: { codex: "/fixture/lifecycle-process.mjs" },
  }, {
    onStdout(chunk) {
      text += chunk;
      const line = /^LIFECYCLE_RUNNING ([^\r\n]+)\r?\n/m.exec(text);
      if (line) {
        try { output.resolve(JSON.parse(line[1]!)); } catch (error) { output.reject(error); }
      }
    },
    onStderr(chunk) { process.stderr.write(chunk); },
  });
  try {
    const child = await Promise.race([
      output.promise,
      run.then(code => { throw new Error(`Docker runner exited before its running receipt: ${code}`); }),
    ]);
    assert.equal(child.head, head);
    assert.equal(child.content, "original\n");
    assert(Number.isSafeInteger(child.pid) && child.pid > 0);
    const [containerId, running] = docker("inspect", "--format", "{{.Id}} {{.State.Running}}", taskId).split(" ");
    assert.match(containerId!, /^[a-f0-9]{64}$/);
    assert.equal(running, "true");
    await runner.cancelTask(taskId);
    const exited = await Promise.race([run, sleep(10_000, undefined, { ref: false }).then(() => { throw new Error("Docker runner did not exit after cancellation"); })]);
    assert.notEqual(exited, 0);
    await runner.cancelTask(taskId);
    for (let retry = 0; retry < 20; retry++) {
      if (!docker("ps", "-aq", "--no-trunc", "--filter", `id=${containerId}`)) {
        return { ...child, containerId, exited, removed: true };
      }
      await sleep(250);
    }
    throw new Error("The cancelled Docker container is still present");
  } finally {
    clearTimeout(timeout);
    await runner.cancelTask(taskId);
  }
}
