import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const runnerImage = process.env.INTEGRATED_RUNNER_IMAGE;
assert(runnerImage && /^sha256:[a-f0-9]{64}$/.test(runnerImage));
const docker = (...args: string[]) => execFileSync("docker", args, { timeout: 15_000, encoding: "utf8" }).trim();
const runner = new DockerAgentRunner();

for (const retained of [false, true]) {
  const taskId = `docker-webtty-${randomUUID()}`;
  const containerName = retained ? taskId : undefined;
  if (retained) {
    docker("run", "--detach", "--name", taskId, "--network", "none",
      "--entrypoint", "sleep", runnerImage, "120");
  }
  const terminal = runner.startInteractive({
    taskId, containerName, nativeTerminal: true, runnerImage, agent: "claude", projectPath: "synthetic/project",
    workspaceContainerPath: "/work", dockerNetwork: "none", executables: { claude: "/fixture-native" },
    env: { CODEGRAPH_INSTALL_ENABLED: "0", CODEGRAPH_INIT_ENABLED: "0", RTK_INIT_ENABLED: "0", TERM: "xterm-256color" },
  });
  const signal = AbortSignal.timeout(30_000);
  let output = "";
  terminal.on("data", chunk => { output += chunk; });
  const observe = async (pattern: RegExp) => {
    for (;;) {
      signal.throwIfAborted();
      const result = pattern.exec(output);
      if (result) return result;
      await delay(25, undefined, { signal });
    }
  };

  try {
    assert.equal(await terminal.prepareTerminalResize(signal), true);
    const [, pid] = await observe(/READY (\d+) 120 40 xterm-256color\r?\n/);
    for (const [cols, rows] of [[96, 28], [132, 42]] as const) {
      const label = `size-${cols}-${rows}`;
      assert.deepEqual(await terminal.resize(cols, rows), { cols, rows });
      terminal.write(`${label}\n`);
      await observe(new RegExp(`${label} ${pid} ${cols} ${rows} xterm-256color\\r?\\n`));
    }
    await terminal.terminate();
    if (retained) {
      assert.equal(docker("inspect", "--format", "{{.State.Running}}", taskId), "true");
      assert.equal(spawnSync("docker", ["exec", taskId, "test", "!", "-e", `/proc/${pid}`]).status, 0);
    } else {
      assert.equal(spawnSync("docker", ["inspect", taskId], { stdio: "ignore" }).status, 1);
    }
    console.log(`DockerAgentRunner ${retained ? "retained" : "fresh"} WebTTY confirmed both sizes, original PID, and terminal cleanup`);
  } finally {
    await terminal.terminate();
    if (retained) docker("rm", "-f", taskId);
  }
}
