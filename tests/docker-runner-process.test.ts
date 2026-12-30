import { EventEmitter } from "node:events";

import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async () => {
  const { readFileSync } = await import("node:fs");
  return {
    // fd 3 is an open, already-unlinked env FILE (a pipe cannot be reopened by
    // path, see tests/docker-env-fd.test.ts). Hand its content to the fake's
    // secretInput.end() as it is spawned, so assertions read the env file the same
    // way whichever transport carries it.
    spawn: (...args: unknown[]) => {
      const child = spawnMock(...args);
      const fd = (args[2] as { stdio?: unknown[] } | undefined)?.stdio?.[3];
      if (typeof fd === "number") child?.secretInput?.end(readFileSync(fd, "utf8"));
      return child;
    },
  };
});

import { DockerAgentRunner, InteractiveExecutableUnavailableError, removeAuthCheckContainerResult } from "../packages/runner/src/index.ts";

describe("DockerAgentRunner process commands", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it.each([false, true])("mounts the task checkout at its target cwd (read-only: %s)", async workspaceReadOnly => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const runner = new DockerAgentRunner();

    const result = runner.executePrompt({
      taskId: "task-1",
      agent: "codex",
      prompt: "review",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
      workspaceContainerPath: "/work-123-issue-7",
      workspaceReadOnly,
      dockerNetwork: "fe-agent_default",
      volumeMounts: [
        { source: "/opt/fe-agent/secrets/codex-home", destination: "/run/secrets/codex-home", readOnly: false },
        {
          source: "/opt/fe-agent/secrets/codex-home",
          destination: "/opt/fe-agent/secrets/codex-home",
          readOnly: false,
        },
      ],
    }, {
      onStdout: vi.fn(),
      onStderr: vi.fn(),
    });
    child.emit("close", 0);

    await expect(result).resolves.toBe(0);
    expect(spawnMock).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining([
        "run",
        "-v",
        workspaceReadOnly ? "/tmp/workspace:/work-123-issue-7:ro" : "/tmp/workspace:/work-123-issue-7",
        "-v",
        "/opt/fe-agent/secrets/codex-home:/run/secrets/codex-home",
        "-v",
        "/opt/fe-agent/secrets/codex-home:/opt/fe-agent/secrets/codex-home",
        "--network",
        "fe-agent_default",
        "runner:latest",
      ]),
      expect.any(Object),
    );
    expect(spawnArgs()).toContain("-C /work-123-issue-7");
    expect(spawnArgs()).toContain("codegraph_workspace=/work-123-issue-7");
    expect(spawnArgs()).toContain("--network fe-agent_default");
    expect(child.stdin.end).toHaveBeenCalledWith("review");
  });

  it.each([
    [{ codexResumeSessionId: "session-123", codexForkSessionId: "ignored-parent" }, "resume session-123"],
    [{ continuation: { kind: "resume", id: "session-123" }, codexResumeSessionId: "ignored-parent" }, "resume session-123"],
    [{ codexForkSessionId: "parent-session" }, "fork parent-session"],
    [{ continuation: { kind: "fork", id: "parent-session" }, codexForkSessionId: "ignored-parent" }, "fork parent-session"],
  ] as const)("uses the Codex continuation for ephemeral prompts (%j)", async (continuation, expected) => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const runner = new DockerAgentRunner();

    const result = runner.executePrompt({
      taskId: "task-1",
      agent: "codex",
      prompt: "review",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
      workspaceContainerPath: "/work-123-issue-7",
      ...continuation,
    }, {
      onStdout: vi.fn(),
      onStderr: vi.fn(),
    });
    child.emit("close", 0);

    await expect(result).resolves.toBe(0);
    expect(spawnArgs()).toContain(`codex --yolo exec -C /work-123-issue-7 ${expected} --json -`);
    expect(spawnArgs()).toContain("codegraph_workspace=/work-123-issue-7");
    expect(spawnArgs()).not.toContain("ignored-parent");
    expect(child.stdin.end).toHaveBeenCalledWith("review");
  });

  it.each([true, false])("starts a writable disposable container only after its credential bind (%s)", async permitted => {
    const runner = new DockerAgentRunner();
    const containerId = "a".repeat(64);
    const imageId = "sha256:" + "b".repeat(64);
    const commands: string[] = [];
    const bind = vi.fn(async () => {
      commands.push("bind");
      return permitted;
    });
    const releaseUnbound = vi.fn(async () => true);
    const retire = vi.fn(async () => true);
    spawnMock.mockImplementation((_program: string, args: string[]) => {
      const child = createChildProcess();
      commands.push(args[0]!);
      const output = args[0] === "info" ? "test-engine" : args[0] === "create" ? containerId :
        args[0] === "container" ? imageId : "";
      queueMicrotask(() => {
        if (output) child.stdout.emit("data", output + "\n");
        child.emit("close", 0);
      });
      return child;
    });
    const result = runner.executePrompt({
      taskId: "task-writer", agent: "codex", prompt: "review", projectPath: "group/project", runnerImage: "runner:latest",
      reserveDisposableCredential: async (_attemptId, engine) => {
        expect(engine).toBe("test-engine");
        commands.push("reserve");
        return { bind, releaseUnbound, retire };
      },
    }, { onStdout: vi.fn(), onStderr: vi.fn() });

    if (permitted) {
      await expect(result).resolves.toBe(0);
      expect(commands).toEqual(["info", "reserve", "create", "container", "bind", "start"]);
      expect(spawnMock).toHaveBeenLastCalledWith("docker", ["start", "--attach", "--interactive", containerId], expect.anything());
      expect(retire).toHaveBeenCalledWith({ imageId, containerId }, expect.any(Function));
    } else {
      await expect(result).rejects.toThrow("credential ownership changed before start");
      expect(commands).not.toContain("start");
      expect(releaseUnbound).toHaveBeenCalledOnce();
      expect(retire).not.toHaveBeenCalled();
    }
    expect(bind).toHaveBeenCalledWith({ imageId, containerId });
  });

  it("executes retained container prompts with the target-specific Codex cwd", async () => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const runner = new DockerAgentRunner();

    const result = runner.executePromptInContainer({
      taskId: "task-1",
      agent: "codex",
      prompt: "review",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      containerName: "ci-agent-mr-123-45",
      workspaceHostPath: "/tmp/workspace",
      workspaceContainerPath: "/work-123-mr-45",
      env: {
        BROWSER_TASK_ARTIFACT_DIR: "/artifacts/task-1",
        API_TEST_BASE_URL: "https://api.example.test",
      },
    }, {
      onStdout: vi.fn(),
      onStderr: vi.fn(),
    });
    child.emit("close", 0);

    await expect(result).resolves.toBe(0);
    expect(spawnMock).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["exec", "-i", "ci-agent-mr-123-45"]),
      expect.any(Object),
    );
    // The env reaches the container through the env file on fd 3, not argv.
    expect(spawnArgs()).toContain("exec -i --env-file /dev/fd/3 ci-agent-mr-123-45");
    expect(child.secretInput.end).toHaveBeenCalledWith(
      "BROWSER_TASK_ARTIFACT_DIR=/artifacts/task-1\nAPI_TEST_BASE_URL=https://api.example.test\n",
    );
    expect(spawnArgs()).toContain("-C /work-123-mr-45");
    expect(spawnArgs()).toContain("codegraph_workspace=/work-123-mr-45");
  });

  it.each([
    [{ codexResumeSessionId: "session-123", codexForkSessionId: "ignored-parent" }, "resume session-123"],
    [{ continuation: { kind: "resume", id: "session-123" }, codexResumeSessionId: "ignored-parent" }, "resume session-123"],
    [{ codexForkSessionId: "parent-session" }, "fork parent-session"],
    [{ continuation: { kind: "fork", id: "parent-session" }, codexForkSessionId: "ignored-parent" }, "fork parent-session"],
  ] as const)("uses the Codex continuation for retained prompts (%j)", async (continuation, expected) => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const runner = new DockerAgentRunner();

    const result = runner.executePromptInContainer({
      taskId: "task-1",
      agent: "codex",
      prompt: "review",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      containerName: "ci-agent-mr-123-45",
      workspaceHostPath: "/tmp/workspace",
      workspaceContainerPath: "/work-123-mr-45",
      ...continuation,
    }, {
      onStdout: vi.fn(),
      onStderr: vi.fn(),
    });
    child.emit("close", 0);

    await expect(result).resolves.toBe(0);
    expect(spawnMock).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["exec", "-i", "ci-agent-mr-123-45"]),
      expect.any(Object),
    );
    expect(spawnArgs()).toContain(`codex --yolo exec -C /work-123-mr-45 ${expected} --json -`);
    expect(spawnArgs()).toContain("codegraph_workspace=/work-123-mr-45");
    expect(spawnArgs()).not.toContain("ignored-parent");
    expect(child.stdin.end).toHaveBeenCalledWith("review");
  });

  it("cancels ephemeral prompt containers when the abort signal fires", async () => {
    const child = createChildProcess();
    const cleanup = createChildProcess();
    spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(cleanup);
    const controller = new AbortController();
    const runner = new DockerAgentRunner();

    const result = runner.executePrompt({
      taskId: "task-1",
      agent: "codex",
      prompt: "review",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      abortSignal: controller.signal,
    }, {
      onStdout: vi.fn(),
      onStderr: vi.fn(),
    });
    controller.abort();
    child.emit("close", 143);

    await expect(result).resolves.toBe(143);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(spawnMock).toHaveBeenNthCalledWith(2, "docker", ["rm", "-f", "task-1"], { stdio: "ignore" });
  });

  it.each([
    [true, "exec node -e '\"use strict\";"],
    [false, "exec /usr/local/bin/codex login status"],
  ])("runs the live Codex check only when asked (live: %s)", async (live, expected) => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const runner = new DockerAgentRunner();

    const result = runner.checkAuth({
      taskId: "task-1",
      agent: "codex",
      runnerImage: "runner:latest",
      executables: { codex: "/usr/local/bin/codex" },
      live,
    }, { onStdout: vi.fn(), onStderr: vi.fn() });
    child.emit("close", 0);

    await expect(result).resolves.toBe(0);
    const script = (spawnMock.mock.calls[0]?.[1] as string[]).at(-1)!;
    expect(script).toContain(expected);
    expect(script.includes("account/rateLimits/read")).toBe(live);
  });

  it("cancels ephemeral auth containers when the abort signal fires", async () => {
    const child = createChildProcess();
    const cleanup = createChildProcess();
    spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(cleanup);
    const controller = new AbortController();
    const runner = new DockerAgentRunner();

    const result = runner.checkAuth({
      taskId: "task-1",
      agent: "codex",
      runnerImage: "runner:latest",
      abortSignal: controller.signal,
    }, {
      onStdout: vi.fn(),
      onStderr: vi.fn(),
    });
    controller.abort();
    child.emit("close", 143);

    await expect(result).resolves.toBe(143);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(spawnMock).toHaveBeenNthCalledWith(2, "docker", ["rm", "-f", "task-1-auth"], { stdio: "ignore" });
  });

  it.each([
    { socket: { codexResponsesSocket: "/tmp/provider.sock" }, target: "responses", oauthConnect: false },
    { socket: { codexOAuthProxySocket: "/tmp/provider.sock" }, target: "oauth", oauthConnect: true },
  ])("accepts the legacy Codex $target socket on the Docker launch edge", async ({ socket, target, oauthConnect }) => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const result = new DockerAgentRunner().executePrompt({
      taskId: "playwright-task", agent: "codex", prompt: "review", projectPath: "group/project", runnerImage: "runner:latest",
      dockerNetwork: "none",
      env: { BROWSER_TASK_ARTIFACT_DIR: "/artifacts/task" },
      volumeMounts: [{ source: "/artifacts/task", destination: "/artifacts/task", readOnly: false }],
      playwrightBrowser: { origins: ["http://browser.example"], proxyUrl: "http://127.0.0.1:1234", chromiumSandbox: false },
      ...socket,
    }, { onStdout: vi.fn(), onStderr: vi.fn() });
    child.emit("close", 0);

    await expect(result).resolves.toBe(0);
    const args = spawnArgs();
    expect(args).toContain(`type=bind,source=/tmp/provider.sock,target=/run/ci-agent-codex-${target}.sock,readonly`);
    expect(args).toContain("/opt/ci-agent/codex-responses-loopback.mjs");
    expect(args.includes("--oauth-connect")).toBe(oauthConnect);
  });

  it("retries a Playwright stop that arrives before the container starts", async () => {
    vi.useFakeTimers();
    try {
      const child = createChildProcess();
      const missedStop = createChildProcess();
      const gracefulStop = createChildProcess();
      spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(missedStop).mockReturnValueOnce(gracefulStop);
      const controller = new AbortController();
      const result = new DockerAgentRunner().executePrompt({
        taskId: "playwright-task",
        agent: "codex",
        prompt: "review",
        projectPath: "group/project",
        runnerImage: "runner:latest",
        dockerNetwork: "none",
        env: { BROWSER_TASK_ARTIFACT_DIR: "/artifacts/task" },
        volumeMounts: [{ source: "/artifacts/task", destination: "/artifacts/task", readOnly: false }],
        playwrightBrowser: { origins: ["http://browser.example"], proxyUrl: "http://127.0.0.1:1234", chromiumSandbox: false },
        abortSignal: controller.signal,
      }, { onStdout: vi.fn(), onStderr: vi.fn() });

      controller.abort();
      const firstStop = spawnMock.mock.calls[1]?.[1];
      expect(firstStop).toEqual(["stop", "--time", "50", expect.stringContaining("playwright-")]);
      missedStop.emit("close", 1);
      await vi.advanceTimersByTimeAsync(250);
      expect(spawnMock).toHaveBeenNthCalledWith(3, "docker", firstStop, { stdio: "ignore" });
      gracefulStop.emit("close", 0);
      child.emit("close", 143);
      await expect(result).resolves.toBe(143);
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels retained container prompts with a container pid-file fallback", async () => {
    const child = createChildProcess();
    const cleanup = createChildProcess();
    spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(cleanup);
    const runner = new DockerAgentRunner();

    const result = runner.executePromptInContainer({
      taskId: "task-1",
      agent: "codex",
      prompt: "review",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      containerName: "ci-agent-mr-123-45",
      workspaceHostPath: "/tmp/workspace",
      workspaceContainerPath: "/work-123-mr-45",
    }, {
      onStdout: vi.fn(),
      onStderr: vi.fn(),
    });
    await runner.cancelTask("task-1", "superseded");
    child.emit("close", 143);

    await expect(result).resolves.toBe(143);
    const runArgs = (spawnMock.mock.calls[0]?.[1] as string[]).join(" ");
    const cleanupArgs = (spawnMock.mock.calls[1]?.[1] as string[]).join(" ");
    expect(runArgs).toContain("task_pid_file=/tmp/ci-agent-task-task-1.pid");
    expect(runArgs).toContain('runner_pid="$!"');
    expect(runArgs).toContain("run_task &");
    expect(runArgs).toContain('wait "$runner_pid"');
    expect(runArgs).toContain('exit "$exit_code"');
    expect(cleanupArgs).toContain("exec -i ci-agent-mr-123-45");
    expect(cleanupArgs).toContain("/tmp/ci-agent-task-task-1.pid");
    expect(cleanupArgs).toContain("kill -TERM");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("cancels retained container auth checks with a container pid-file fallback", async () => {
    const child = createChildProcess();
    const cleanup = createChildProcess();
    spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(cleanup);
    const runner = new DockerAgentRunner();

    const result = runner.checkAuth({
      taskId: "task-1",
      agent: "codex",
      runnerImage: "runner:latest",
      containerName: "ci-agent-mr-123-45",
      workspaceHostPath: "/tmp/workspace",
      workspaceContainerPath: "/work-123-mr-45",
    }, {
      onStdout: vi.fn(),
      onStderr: vi.fn(),
    });
    await runner.cancelTask("task-1", "superseded");
    child.emit("close", 143);

    await expect(result).resolves.toBe(143);
    const runArgs = (spawnMock.mock.calls[0]?.[1] as string[]).join(" ");
    const cleanupArgs = (spawnMock.mock.calls[1]?.[1] as string[]).join(" ");
    expect(runArgs).toContain("exec -i ci-agent-mr-123-45");
    expect(runArgs).toContain("task_pid_file=/tmp/ci-agent-task-task-1.pid");
    expect(runArgs).toContain('runner_pid="$!"');
    expect(runArgs).toContain("run_task &");
    expect(runArgs).toContain('wait "$runner_pid"');
    expect(runArgs).toContain('exit "$exit_code"');
    expect(cleanupArgs).toContain("exec -i ci-agent-mr-123-45");
    expect(cleanupArgs).toContain("/tmp/ci-agent-task-task-1.pid");
    expect(cleanupArgs).toContain("kill -TERM");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("starts retained interactive Codex resume with the target-specific cwd", () => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const runner = new DockerAgentRunner();

    runner.startInteractive({
      taskId: "task-1",
      agent: "codex",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      containerName: "ci-agent-mr-123-45",
      workspaceHostPath: "/tmp/workspace",
      workspaceContainerPath: "/work-123-mr-45",
    });

    expect(spawnMock).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["exec", "-i", "ci-agent-mr-123-45"]),
      expect.any(Object),
    );
    expect(spawnArgs()).toContain("resume");
    expect(spawnArgs()).toContain("-C /work-123-mr-45");
    expect(spawnArgs()).toContain("codegraph_workspace=/work-123-mr-45");
    expect(spawnArgs()).toContain('columns="${COLUMNS:-120}"');
    expect(spawnArgs()).toContain('lines="${LINES:-40}"');
    expect(spawnArgs()).toContain('stty cols "$columns" rows "$lines"');
  });

  it.each([undefined, "retained-runner"])("checks the actual container's executable before advertising the session (%s)", async (containerName) => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const process = new DockerAgentRunner().startInteractive({
      taskId: "session-proof", agent: "claude", projectPath: "sample/project",
      runnerImage: "runner:optional", workspaceContainerPath: "/work",
      containerName, command: ["/opt/custom/claude", "--model", "fixture-model"],
    });
    expect(spawnArgs()).toContain("command -v /opt/custom/claude");
    expect(spawnArgs()).toContain("--model fixture-model");
    const marker = spawnArgs().match(/(CI_AGENT_EXEC_[a-f0-9]+)_found/)?.[1];
    expect(marker).toBeDefined();
    const output = vi.fn();
    process.on("data", output);
    const verified = process.waitForExecutable();
    child.stdout.emit("data", marker!.slice(0, 17));
    expect(output).not.toHaveBeenCalled();
    child.stdout.emit("data", marker!.slice(17) + "_found\r\nfirst prompt");
    await expect(verified).resolves.toBeUndefined();
    expect(output.mock.calls).toEqual([["first prompt"]]);
  });

  it("negotiates Docker PTY framing and confirms the kernel readback before accepting input", async () => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const process = new DockerAgentRunner().startInteractive({
      taskId: "session-resize", agent: "claude", projectPath: "sample/project",
      runnerImage: "runner:optional", workspaceContainerPath: "/work", containerName: "retained-runner", nativeTerminal: true,
    });
    const marker = spawnArgs().match(/(CI_AGENT_EXEC_[a-f0-9]+)_pty/)?.[1];
    expect(marker).toBeDefined();
    const verified = process.prepareTerminalResize();
    child.stdout.emit("data", marker + "_pty\n" + marker + "_found\r\n");
    await expect(verified).resolves.toBe(true);
    const authorize = vi.fn().mockResolvedValue(undefined);
    const resized = process.resize(96, 28, authorize);
    await Promise.resolve();
    expect(authorize).toHaveBeenCalledOnce();
    expect(child.stdin.write).toHaveBeenLastCalledWith('{"type":"resize","id":1,"cols":96,"rows":28}\n');
    expect(() => process.write("early")).toThrow("resize is pending");
    child.stderr.emit("data", '{"type":"resized","id":1,"cols":96,');
    child.stderr.emit("data", '"rows":28}\n');
    await expect(resized).resolves.toEqual({ cols: 96, rows: 28 });
    process.write(Buffer.from([255]));
    expect(child.stdin.write).toHaveBeenLastCalledWith('{"type":"input","data":"/w=="}\n');
    const closed = process.terminate();
    expect(child.stdin.end).toHaveBeenCalledOnce();
    child.emit("close", 0);
    await closed;
  });

  it("distinguishes a missing executable from Docker failing before it can check", async () => {
    for (const missing of [true, false]) {
      const child = createChildProcess();
      spawnMock.mockReturnValueOnce(child);
      const process = new DockerAgentRunner().startInteractive({
        taskId: "session-proof", agent: "claude", projectPath: "sample/project",
        runnerImage: "runner:base", containerName: "retained-runner",
      });
      const marker = spawnMock.mock.lastCall?.[1]?.join(" ").match(/(CI_AGENT_EXEC_[a-f0-9]+)_missing/)?.[1];
      const inspected = process.waitForExecutable();
      if (missing) child.stdout.emit("data", marker + "_missing\r\n");
      else child.emit("close", 125);
      if (missing) await expect(inspected).rejects.toBeInstanceOf(InteractiveExecutableUnavailableError);
      else await expect(inspected).rejects.toThrow("could not confirm");
    }
  });

  it("passes interactive OAuth secrets through an env file descriptor instead of Docker argv", () => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const runner = new DockerAgentRunner();

    runner.startInteractive({
      taskId: "session-1",
      agent: "codex",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
      secretEnv: { GITLAB_TOKEN: "user-oauth-secret" },
    });

    expect(spawnArgs()).toContain("run --rm");
    expect(spawnArgs()).toContain("--env-file /dev/fd/3");
    expect(spawnArgs()).not.toContain("user-oauth-secret");
    // One env file now carries the whole container env, the secret first so a
    // same-named runner env entry still overrides it as a later `-e` did.
    expect(child.secretInput.end).toHaveBeenCalledWith([
      "GITLAB_TOKEN=user-oauth-secret",
      "GITLAB_PROJECT=group/project",
      "CI_AGENT_RUNNER_AGENT=codex",
      "",
    ].join("\n"));
  });

  it("waits for the interactive container to be removed and terminates only once", async () => {
    const child = createChildProcess();
    const cleanup = createChildProcess();
    spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(cleanup);
    const runner = new DockerAgentRunner();
    const process = runner.startInteractive({
      taskId: "session-1",
      agent: "codex",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
    });

    const first = process.terminate();
    const second = process.terminate();
    child.emit("error", new Error("docker stream closed"));
    expect(spawnMock).toHaveBeenNthCalledWith(
      2,
      "docker",
      ["rm", "-f", "session-1"],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let finished = false;
    void first.then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(child.kill).toHaveBeenCalledTimes(1);

    cleanup.emit("close", 0);
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
  });

  it("escalates an unresponsive interactive process and completes cleanup in bounded time", async () => {
    vi.useFakeTimers();
    const child = createChildProcess();
    const cleanup = createChildProcess();
    spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(cleanup);
    const process = new DockerAgentRunner().startInteractive({
      taskId: "session-1",
      agent: "codex",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
    });

    try {
      const terminating = process.terminate();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
      expect(child.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(spawnMock).toHaveBeenCalledTimes(2);
      cleanup.emit("close", 0);
      await expect(terminating).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes once and reports cleanup failure after bounded container removal retries", async () => {
    const child = createChildProcess();
    const cleanups = [createChildProcess(), createChildProcess(), createChildProcess()];
    spawnMock.mockReturnValueOnce(child);
    for (const cleanup of cleanups) spawnMock.mockReturnValueOnce(cleanup);
    const process = new DockerAgentRunner().startInteractive({
      taskId: "session-1",
      agent: "codex",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
    });
    const cleanupError = vi.fn();
    const close = vi.fn();
    process.on("cleanupError", cleanupError);
    process.on("close", close);

    const terminating = process.terminate();
    child.emit("close", 143);
    for (const cleanup of cleanups) {
      cleanup.emit("close", 1);
      await Promise.resolve();
    }

    await expect(terminating).resolves.toBeUndefined();
    expect(cleanupError).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledTimes(4);
  });

  // GitLab emits both `action:"close"` and `action:"update"` for one MR close, so
  // two deliveries call stopPersistentContainer on the same container. The
  // `container inspect` guard is TOCTOU against the sibling: both see the
  // container, both run `docker rm -f`, and the loser exits non-zero *because the
  // winner already removed it*. That surfaced as 21 `Failed to stop agent
  // container ci-agent-mr-1002-<IID>` 500s in the live webhook delivery log.
  it("treats a losing concurrent container removal as success", async () => {
    const inspectBefore = createChildProcess();
    const remove = createChildProcess();
    const inspectAfter = createChildProcess();
    spawnMock
      .mockReturnValueOnce(inspectBefore)
      .mockReturnValueOnce(remove)
      .mockReturnValueOnce(inspectAfter);
    const runner = new DockerAgentRunner();

    const result = runner.stopPersistentContainer("ci-agent-mr-1002-2787");

    // Guard sees the container present.
    await waitForSpawnCalls(1);
    inspectBefore.emit("close", 0);
    // `docker rm -f` loses the race and exits non-zero.
    await waitForSpawnCalls(2);
    remove.emit("close", 1);
    // Re-inspect (if the implementation performs one): the sibling delivery
    // already removed the container, so it is gone.
    if (await maybeWaitForSpawnCalls(3)) {
      inspectAfter.emit("close", 1);
    }

    await expect(result).resolves.toBeUndefined();
  });

  it("still fails when the container survives the removal attempt", async () => {
    const inspectBefore = createChildProcess();
    const remove = createChildProcess();
    const inspectAfter = createChildProcess();
    spawnMock
      .mockReturnValueOnce(inspectBefore)
      .mockReturnValueOnce(remove)
      .mockReturnValueOnce(inspectAfter);
    const runner = new DockerAgentRunner();

    const result = runner.stopPersistentContainer("ci-agent-mr-1002-2787");

    await waitForSpawnCalls(1);
    inspectBefore.emit("close", 0);
    await waitForSpawnCalls(2);
    remove.emit("close", 1);
    // Container is still there: this is a genuine failure and must not be
    // swallowed into a success.
    if (await maybeWaitForSpawnCalls(3)) {
      inspectAfter.emit("close", 0);
    }

    await expect(result).rejects.toThrow("Failed to stop agent container ci-agent-mr-1002-2787");
  });

  // GitLab emits both `action:"close"` and `action:"update"` for one MR close,
  // and the pair lands tens of milliseconds apart -- inside one `docker rm -f`.
  // Serializing per container name makes the twin's own `container inspect`
  // decisive: it sees the container already gone and never spawns `rm -f`.
  it("serializes a concurrent stop of the same container so the twin skips removal", async () => {
    const inspect = createChildProcess();
    const remove = createChildProcess();
    const twinInspect = createChildProcess();
    spawnMock
      .mockReturnValueOnce(inspect)
      .mockReturnValueOnce(remove)
      .mockReturnValueOnce(twinInspect);
    const runner = new DockerAgentRunner();

    const first = runner.stopPersistentContainer("ci-agent-mr-1002-2787");
    await waitForSpawnCalls(1);
    // The twin delivery arrives while the first stop is still in flight. It
    // must not spawn anything yet -- unserialized it would run its own inspect
    // against the not-yet-removed container and then a second `rm -f`.
    const second = runner.stopPersistentContainer("ci-agent-mr-1002-2787");
    await new Promise((resolve) => setImmediate(resolve));
    expect(spawnMock).toHaveBeenCalledTimes(1);

    inspect.emit("close", 0);
    await waitForSpawnCalls(2);
    remove.emit("close", 0);
    await expect(first).resolves.toBeUndefined();

    // Now the twin runs, inspects, and finds the container gone.
    await waitForSpawnCalls(3);
    twinInspect.emit("close", 1);
    await expect(second).resolves.toBeUndefined();

    // inspect + rm -f + the twin's own inspect. No second `rm -f`.
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(spawnMock.mock.calls.map((call) => (call[1] as string[]).join(" "))).toEqual([
      "container inspect ci-agent-mr-1002-2787",
      "rm -f ci-agent-mr-1002-2787",
      "container inspect ci-agent-mr-1002-2787",
    ]);
  });

  // Serialization must not become memoization. A container recreated inside the
  // window, or a first pass that died mid-teardown, must still be removed by the
  // queued caller -- that redelivery is the only recovery path, since a CLOSED
  // lifecycle row is invisible to startup reconciliation.
  it("still removes a container the queued caller finds present", async () => {
    const inspect = createChildProcess();
    const remove = createChildProcess();
    const postInspect = createChildProcess();
    const twinInspect = createChildProcess();
    const twinRemove = createChildProcess();
    spawnMock
      .mockReturnValueOnce(inspect)
      .mockReturnValueOnce(remove)
      .mockReturnValueOnce(postInspect)
      .mockReturnValueOnce(twinInspect)
      .mockReturnValueOnce(twinRemove);
    const runner = new DockerAgentRunner();

    const first = runner.stopPersistentContainer("ci-agent-mr-1002-2787");
    await waitForSpawnCalls(1);
    const second = runner.stopPersistentContainer("ci-agent-mr-1002-2787");

    inspect.emit("close", 0);
    await waitForSpawnCalls(2);
    // First pass dies without the container going away.
    remove.emit("close", 1);
    await waitForSpawnCalls(3);
    postInspect.emit("close", 0);
    await expect(first).rejects.toThrow("Failed to stop agent container ci-agent-mr-1002-2787");

    // The queued caller must run a fresh attempt, not adopt the first outcome.
    await waitForSpawnCalls(4);
    twinInspect.emit("close", 0);
    await waitForSpawnCalls(5);
    twinRemove.emit("close", 0);
    await expect(second).resolves.toBeUndefined();
  });

  it("reports a removal failure when the docker daemon is unreachable", async () => {
    const inspectBefore = createChildProcess();
    const remove = createChildProcess();
    const inspectAfter = createChildProcess();
    spawnMock
      .mockReturnValueOnce(inspectBefore)
      .mockReturnValueOnce(remove)
      .mockReturnValueOnce(inspectAfter);
    const runner = new DockerAgentRunner();

    const result = runner.stopPersistentContainer("ci-agent-mr-1002-2787");

    await waitForSpawnCalls(1);
    inspectBefore.emit("close", 0);
    await waitForSpawnCalls(2);
    remove.emit("close", 1);
    // A daemon we cannot reach is not evidence the container is gone; claiming
    // success here would orphan every container under an outage.
    if (await maybeWaitForSpawnCalls(3)) {
      inspectAfter.emit("error", new Error("spawn docker ENOENT"));
    }

    await expect(result).rejects.toThrow("Failed to stop agent container ci-agent-mr-1002-2787");
  });

  it("reports whether the throwaway auth-check container was actually removed", async () => {
    // The console tells the operator 「容器已终止」 after a verify timeout. That
    // claim has to be backed by the removal's own exit status — a failed
    // `docker rm` leaves a stopped container holding the credential mount.
    const removed = createChildProcess();
    spawnMock.mockReturnValueOnce(removed);
    const okResult = removeAuthCheckContainerResult("auth-verify-codex-1");
    expect(spawnArgs()).toBe("rm -f auth-verify-codex-1-auth");
    removed.emit("close", 0);
    await expect(okResult).resolves.toBe(true);

    const failed = createChildProcess();
    spawnMock.mockReturnValueOnce(failed);
    const failResult = removeAuthCheckContainerResult("auth-verify-codex-2");
    failed.emit("close", 1);
    await expect(failResult).resolves.toBe(false);

    // A missing docker binary is a failure to remove, not a silent success.
    const missing = createChildProcess();
    spawnMock.mockReturnValueOnce(missing);
    const errorResult = removeAuthCheckContainerResult("auth-verify-codex-3");
    missing.emit("error", new Error("spawn docker ENOENT"));
    await expect(errorResult).resolves.toBe(false);
  });

  /* ---- credential interactive login (#82 P2-9) -------------------------- */

  it("starts a login container with only the credential mount and its labels, never --user", () => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);

    new DockerAgentRunner().startInteractiveLogin({
      containerName: "ci-agent-login-cred1-abcd",
      agent: "codex",
      runnerImage: "runner:latest",
      command: ["/usr/local/bin/codex", "login"],
      env: {
        CODEX_HOME: "/run/secrets/codex-home",
        RTK_INIT_ENABLED: "0",
        CODEGRAPH_INSTALL_ENABLED: "0",
        CODEGRAPH_INIT_ENABLED: "0",
      },
      volumeMounts: [
        { source: "/host/credentials/cred1", destination: "/run/secrets/codex-home", readOnly: false },
        { source: "/opt/codex", destination: "/usr/local/bin/codex" },
      ],
      dockerNetwork: "fe-agent_default",
      labels: { "ci-agent.purpose": "interactive-login", "ci-agent.login-credential-id": "cred1" },
    });

    const args = spawnMock.mock.calls.at(-1)![1] as string[];
    expect(args.slice(0, 5)).toEqual(["run", "--rm", "-i", "--name", "ci-agent-login-cred1-abcd"]);
    // R2-3: pinning a foreign uid makes the image's entrypoint fail under
    // `set -e` while creating config links under its own HOME — and it would
    // only ever be pinned when the server runs non-root, i.e. exactly the case
    // it was meant to help.
    expect(args).not.toContain("--user");
    expect(args).toContain("ci-agent.purpose=interactive-login");
    // Not `ci-agent.credential-id`: that key marks retained MR containers, and
    // anything stopping "containers of this credential" by it must not pick up
    // a login container with an entirely different lifecycle.
    expect(args).toContain("ci-agent.login-credential-id=cred1");
    expect(args).toContain("/host/credentials/cred1:/run/secrets/codex-home");
    expect(child.secretInput.end).toHaveBeenCalledWith(expect.stringContaining("CODEX_HOME=/run/secrets/codex-home\n"));
    // The entrypoint's link_agent_config_dir keys off this.
    expect(child.secretInput.end).toHaveBeenCalledWith(expect.stringContaining("CI_AGENT_RUNNER_AGENT=codex\n"));
    // No workspace mount, and no cd into the image's empty /work: the CLI must
    // not treat it as a project root.
    expect(args.filter((arg) => arg === "-v")).toHaveLength(2);
    expect(spawnArgs()).not.toContain("cd /work");
    // No GitLab token is injected, and the image's own init hooks are off so
    // the user is not made to wait through `rtk init` and a codegraph install
    // before the device code appears. The preflight script still *mentions*
    // $GITLAB_TOKEN, but it is guarded on the variable being set, so with no
    // GITLAB_TOKEN in its env it is a no-op — assert on the env file, not the text.
    expect(args).not.toContain("-e");
    expect(child.secretInput.end).toHaveBeenCalledWith([
      "CODEX_HOME=/run/secrets/codex-home",
      "RTK_INIT_ENABLED=0",
      "CODEGRAPH_INSTALL_ENABLED=0",
      "CODEGRAPH_INIT_ENABLED=0",
      "CI_AGENT_RUNNER_AGENT=codex",
      "",
    ].join("\n"));
  });

  /** R6: the two existing task-session call sites still enter their workspace. */
  it("keeps the cd into the workspace for task sessions that pass one", () => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);

    new DockerAgentRunner().startInteractive({
      taskId: "task-9",
      agent: "codex",
      projectPath: "group/project",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
      workspaceContainerPath: "/work-9",
    });

    expect(spawnArgs()).toContain("cd /work-9");
  });

  describe("removeContainersByLabel", () => {
    it("removes every matching container in one rm and skips rm when there are none", async () => {
      const runDockerCommand = vi.fn(async (args: string[]) =>
        args[0] === "ps" ? "abc123\ndef456\n" : "");
      const runner = new DockerAgentRunner(runDockerCommand);

      expect(await runner.removeContainersByLabel("ci-agent.purpose", "interactive-login")).toBe(2);
      expect(runDockerCommand.mock.calls).toEqual([
        [["ps", "-aq", "--filter", "label=ci-agent.purpose=interactive-login"]],
        [["rm", "-f", "abc123", "def456"]],
      ]);

      const empty = vi.fn(async () => "\n");
      expect(await new DockerAgentRunner(empty).removeContainersByLabel("ci-agent.purpose", "interactive-login"))
        .toBe(0);
      expect(empty).toHaveBeenCalledTimes(1);
    });

    it("propagates a docker failure so the caller can decide whether it is fatal", async () => {
      const failing = vi.fn(async () => {
        throw new Error("Cannot connect to the Docker daemon");
      });
      await expect(new DockerAgentRunner(failing).removeContainersByLabel("k", "v"))
        .rejects.toThrow("Cannot connect to the Docker daemon");
    });
  });
});

async function maybeWaitForSpawnCalls(count: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50 && spawnMock.mock.calls.length < count; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return spawnMock.mock.calls.length >= count;
}

async function waitForSpawnCalls(count: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && spawnMock.mock.calls.length < count; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (spawnMock.mock.calls.length < count) {
    throw new Error(`Timed out waiting for ${count} spawn calls, saw ${spawnMock.mock.calls.length}`);
  }
}

describe("DockerAgentRunner parallel executions of one task (review-view-design §17.2)", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  const base = {
    taskId: "task-1",
    agent: "codex" as const,
    prompt: "group",
    projectPath: "group/project",
    runnerImage: "runner:latest",
    workspaceHostPath: "/tmp/workspace",
    workspaceContainerPath: "/work-123-mr-45",
  };
  const events = () => ({ onStdout: vi.fn(), onStderr: vi.fn() });

  it("returns the ordinary Docker CLI result without treating it as workspace exit proof", async () => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const proof = vi.fn();
    const runner = new DockerAgentRunner();
    const result = runner.executePromptInContainer({ ...base, agent: "claude", containerName: "ci-agent-mr-123-45",
      onWorkspaceExitProof: proof }, events());
    child.emit("close", 1);
    await expect(result).resolves.toBe(1);
    expect(proof).toHaveBeenCalledOnce();
    expect(proof).toHaveBeenCalledWith("unconfirmed");
  });

  it("keys each retained-container execution's pid file by its execution id, and cancelTask stops them all", async () => {
    const first = createChildProcess();
    const second = createChildProcess();
    spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second).mockImplementation(() => createChildProcess());
    const runner = new DockerAgentRunner();

    const one = runner.executePromptInContainer({ ...base, containerName: "ci-agent-mr-123-45", executionId: "task-1-g1" }, events());
    const two = runner.executePromptInContainer({ ...base, containerName: "ci-agent-mr-123-45", executionId: "task-1-g2" }, events());
    const runArgs = spawnMock.mock.calls.slice(0, 2).map((call) => (call[1] as string[]).join(" "));
    expect(runArgs[0]).toContain("task_pid_file=/tmp/ci-agent-task-task-1-g1.pid");
    expect(runArgs[1]).toContain("task_pid_file=/tmp/ci-agent-task-task-1-g2.pid");

    await runner.cancelTask("task-1", "superseded");
    first.emit("close", 143);
    second.emit("close", 143);
    await expect(Promise.all([one, two])).resolves.toEqual([143, 143]);
    expect(first.kill).toHaveBeenCalledWith("SIGTERM");
    expect(second.kill).toHaveBeenCalledWith("SIGTERM");
    const cleanups = spawnMock.mock.calls.slice(2).map((call) => (call[1] as string[]).join(" "));
    expect(cleanups.some((args) => args.includes("/tmp/ci-agent-task-task-1-g1.pid"))).toBe(true);
    expect(cleanups.some((args) => args.includes("/tmp/ci-agent-task-task-1-g2.pid"))).toBe(true);
  });

  it("names each ephemeral container after its execution id", async () => {
    const first = createChildProcess();
    const second = createChildProcess();
    spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second).mockImplementation(() => createChildProcess());
    const runner = new DockerAgentRunner();

    const one = runner.executePrompt({ ...base, executionId: "task-1-g1" }, events());
    const two = runner.executePrompt({ ...base, executionId: "task-1-g2" }, events());
    const runArgs = spawnMock.mock.calls.slice(0, 2).map((call) => call[1] as string[]);
    expect(runArgs[0]![runArgs[0]!.indexOf("--name") + 1]).toBe("task-1-g1");
    expect(runArgs[1]![runArgs[1]!.indexOf("--name") + 1]).toBe("task-1-g2");

    // Aborting one execution leaves the other running.
    first.emit("close", 0);
    await expect(one).resolves.toBe(0);
    await runner.cancelTask("task-1", "cancelled");
    expect(second.kill).toHaveBeenCalledWith("SIGTERM");
    expect(first.kill).not.toHaveBeenCalled();
    second.emit("close", 143);
    await expect(two).resolves.toBe(143);
    const cleanup = spawnMock.mock.calls.slice(2).map((call) => (call[1] as string[]).join(" "));
    expect(cleanup).toContain("rm -f task-1-g2");
  });

  it("keeps the task id as the name without an execution id", async () => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const runner = new DockerAgentRunner();
    const result = runner.executePrompt(base, events());
    child.emit("close", 0);
    await expect(result).resolves.toBe(0);
    const args = spawnMock.mock.calls[0]![1] as string[];
    expect(args[args.indexOf("--name") + 1]).toBe("task-1");
    expect(args.join(" ")).toContain("task_pid_file=/tmp/ci-agent-task-task-1.pid");
  });
});

describe("DockerAgentRunner keeps container env out of docker argv", () => {
  const SENTINEL = "glpat-SENTINEL-process-0123456789";
  const env = { GITLAB_TOKEN: SENTINEL, GITLAB_URL: "https://gitlab.example" };
  const base = {
    taskId: "task-1",
    agent: "codex" as const,
    prompt: "review",
    projectPath: "group/project",
    runnerImage: "runner:latest",
    workspaceHostPath: "/tmp/workspace",
    env,
  };
  const events = () => ({ onStdout: vi.fn(), onStderr: vi.fn() });

  beforeEach(() => {
    spawnMock.mockReset();
  });

  /** argv has no value; fd 3 is an open file descriptor holding the env file. */
  function expectEnvOnFd3(child: ReturnType<typeof createChildProcess>, stdin: "pipe" | "ignore") {
    const [, args, options] = spawnMock.mock.calls.at(-1)! as [string, string[], { stdio: unknown[]; env?: unknown }];
    expect(args.join(" ")).not.toContain(SENTINEL);
    expect(args.join(" ")).toContain("--env-file /dev/fd/3");
    expect(options.stdio).toEqual([stdin, "pipe", "pipe", expect.any(Number)]);
    expect(options.env).toBeUndefined();
    expect(child.secretInput.end).toHaveBeenCalledWith(expect.stringContaining(`GITLAB_TOKEN=${SENTINEL}\n`));
  }

  it("docker run --rm for prompts", async () => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const result = new DockerAgentRunner().executePrompt({ ...base, sourceBranch: "feature" }, events());
    child.emit("close", 0);
    await expect(result).resolves.toBe(0);
    expectEnvOnFd3(child, "pipe");
    expect(child.secretInput.end).toHaveBeenCalledWith(expect.stringContaining("GITLAB_PROJECT=group/project\nGITLAB_PROJECT_BRANCH=feature\n"));
    expect(child.stdin.end).toHaveBeenCalledWith("review");
  });

  it("docker exec for prompts in a retained container", async () => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const result = new DockerAgentRunner().executePromptInContainer({ ...base, containerName: "ci-agent-mr-1-2" }, events());
    child.emit("close", 0);
    await expect(result).resolves.toBe(0);
    expectEnvOnFd3(child, "pipe");
  });

  it("auth probes, in a retained container and in a throwaway one", async () => {
    for (const containerName of ["ci-agent-mr-1-2", undefined]) {
      const child = createChildProcess();
      spawnMock.mockReturnValueOnce(child);
      const result = new DockerAgentRunner().checkAuth({ ...base, containerName }, events());
      child.emit("close", 0);
      await expect(result).resolves.toBe(0);
      expectEnvOnFd3(child, "ignore");
    }
  });

  it("interactive sessions, docker run and docker exec", () => {
    for (const containerName of [undefined, "ci-agent-mr-1-2"]) {
      const child = createChildProcess();
      spawnMock.mockReturnValueOnce(child);
      new DockerAgentRunner().startInteractive({ ...base, containerName });
      expectEnvOnFd3(child, "pipe");
    }
  });

  it("creates retained containers with the env file on fd 3", async () => {
    const inspect = createChildProcess();
    const create = createChildProcess();
    spawnMock.mockReturnValueOnce(inspect).mockReturnValueOnce(create);
    const ensured = new DockerAgentRunner().ensurePersistentContainer({
      containerName: "ci-agent-mr-1-2",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
      agent: "codex",
      env,
    });
    await waitForSpawnCalls(1);
    inspect.stderr.emit("data", "Error: No such container: ci-agent-mr-1-2");
    inspect.emit("close", 1);
    await waitForSpawnCalls(2);
    create.emit("close", 0);
    await expect(ensured).resolves.toBe("ci-agent-mr-1-2");
    expect((spawnMock.mock.calls[1]![1] as string[]).slice(0, 2)).toEqual(["run", "-d"]);
    expectEnvOnFd3(create, "ignore");
  });

  it("hands a multi-line value to docker's own environment, named by a bare -e", async () => {
    const child = createChildProcess();
    spawnMock.mockReturnValueOnce(child);
    const multiline = `line one\n${SENTINEL}`;
    const result = new DockerAgentRunner().executePrompt({ ...base, env: { ...env, INTEGRATION_NOTE: multiline } }, events());
    child.emit("close", 0);
    await expect(result).resolves.toBe(0);
    const [, args, options] = spawnMock.mock.calls.at(-1)! as [string, string[], { env: Record<string, string> }];
    expect(args.join(" ")).not.toContain(SENTINEL);
    expect(args[args.indexOf("INTEGRATION_NOTE") - 1]).toBe("-e");
    // docker's own environment is the server's plus the rerouted value.
    expect(options.env).toMatchObject({ INTEGRATION_NOTE: multiline, PATH: process.env.PATH });
    expect(child.secretInput.end).toHaveBeenCalledWith(expect.not.stringContaining("INTEGRATION_NOTE"));
  });
});

function spawnArgs(): string {
  const args = spawnMock.mock.calls.at(-1)?.[1] as string[] | undefined;
  return (args ?? []).join(" ");
}

function createChildProcess() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { writable: boolean; end: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
    stdio: unknown[];
    secretInput: { end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    writable: true,
    end: vi.fn(),
    write: vi.fn(),
  };
  child.kill = vi.fn();
  child.secretInput = { end: vi.fn(), on: vi.fn() };
  child.stdio = [child.stdin, child.stdout, child.stderr, child.secretInput];
  return child;
}
