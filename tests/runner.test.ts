import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  agentProbeCommand,
  buildPersistentContainerArgs,
  buildAuthCheckArgs,
  buildAuthCheckCommand,
  buildGitLabAuthPreflightRunnerCommand,
  formatDockerCommandForError,
  buildRunnerCommand,
  DockerAgentRunner,
  detectCodexHomeFromDebugPromptInput,
  ensurePersistentContainerWithClient,
  planPersistentContainerReuse,
  resolveCodexHome,
} from "../packages/runner/src/index.ts";
import { codeGraphPreflightScript } from "../packages/runner/src/docker-runner.ts";

describe("runner commands", () => {
  it("explains a missing batch executable before consuming the prompt", () => {
    const [shell, ...args] = buildGitLabAuthPreflightRunnerCommand(["/missing-optional-agent/claude"], {
      consumePromptStdin: true,
      checkAgentExecutable: true,
    });
    const result = spawnSync(shell, args, { input: "synthetic prompt", encoding: "utf8" });

    expect(result.status).toBe(127);
    expect(result.stderr).toContain("Runner 镜像找不到所选 Agent 的可执行文件");
    expect(result.stdout).toBe("");
  });

  it("lists mount sources from running Docker containers", async () => {
    const command = vi.fn(async (args: string[]) => {
      if (args[0] === "ps") return "abc\ndef\n";
      return JSON.stringify(args[1] === "abc"
        ? [{ Mounts: [{ Source: "/work/a" }, { Source: "" }, {}] }]
        : [{ Mounts: [{ Source: "/work/b" }] }]);
    });

    await expect(new DockerAgentRunner(command).listRunningContainerMountSources())
      .resolves.toEqual(["/work/a", "/work/b"]);
    expect(command).toHaveBeenNthCalledWith(1, ["ps", "--quiet"]);
    expect(command).toHaveBeenNthCalledWith(2, ["inspect", "abc"]);
    expect(command).toHaveBeenNthCalledWith(3, ["inspect", "def"]);
  });

  it("keeps other mounts when a container exits after ps", async () => {
    const command = vi.fn(async (args: string[]) => {
      if (args[0] === "ps") return "gone\nalive\n";
      if (args[1] === "gone") throw new Error("No such container: gone");
      return JSON.stringify([{ Mounts: [{ Source: "/work/alive" }] }]);
    });

    await expect(new DockerAgentRunner(command).listRunningContainerMountSources())
      .resolves.toEqual(["/work/alive"]);
  });

  it("does not inspect when no Docker containers are running", async () => {
    const command = vi.fn(async () => "\n");

    await expect(new DockerAgentRunner(command).listRunningContainerMountSources()).resolves.toEqual([]);
    expect(command).toHaveBeenCalledTimes(1);
  });

  it("keeps Docker mount query failures visible to callers", async () => {
    const error = new Error("docker unavailable");
    const command = vi.fn(async (args: string[]) => {
      if (args[0] === "ps") return "abc\n";
      throw error;
    });

    await expect(new DockerAgentRunner(command).listRunningContainerMountSources()).rejects.toBe(error);
  });

  /**
   * #82 P1b-3 regression: the model/effort pins the server injects must reach
   * every CLI invocation byte-for-byte, and `--variant` must keep being the
   * one flag the opencode TUI never sees.
   */
  describe("model and effort pin placement (P1b-3)", () => {
    const extraArgs = ["--model", "m", "--variant", "v"];

    it("passes opencode --variant only to run, never to the TUI", () => {
      const run = buildRunnerCommand({ agent: "opencode", mode: "nonInteractive", workspace: "/work", extraArgs });
      expect(run.slice(0, 7)).toEqual(["opencode", "run", "--dangerously-skip-permissions", "--model", "m", "--variant", "v"]);
      expect(run.indexOf("--variant")).toBeLessThan(run.indexOf("--format"));

      const tui = buildRunnerCommand({ agent: "opencode", mode: "interactive", workspace: "/work", extraArgs });
      expect(tui).toEqual(["opencode", "/work", "--dangerously-skip-permissions", "--model", "m"]);
      // The value must go with the flag: a stray "v" would be read as a prompt.
      expect(tui).not.toContain("v");
    });

    it("puts codex -c overrides before the subcommand in all five branches", () => {
      const codexConfigOverrides = ["model=o3", "model_reasoning_effort=high"];
      const branches = [
        buildRunnerCommand({ agent: "codex", mode: "nonInteractive", workspace: "/work", codexConfigOverrides }),
        buildRunnerCommand({ agent: "codex", mode: "nonInteractive", workspace: "/work", codexConfigOverrides, codexResumeSessionId: "s1" }),
        buildRunnerCommand({ agent: "codex", mode: "interactive", workspace: "/work", codexConfigOverrides }),
        buildRunnerCommand({ agent: "codex", mode: "nonInteractive", workspace: "/work", codexConfigOverrides, supportsYolo: false }),
        buildRunnerCommand({ agent: "codex", mode: "interactive", workspace: "/work", codexConfigOverrides, supportsYolo: false }),
      ];
      for (const command of branches) {
        const flat = command.join(" ");
        expect(flat).toContain("-c model=o3 -c model_reasoning_effort=high");
        const subcommand = command.findIndex((token) => token === "exec" || token === "resume");
        expect(subcommand).toBeGreaterThan(-1);
        expect(command.indexOf("-c")).toBeLessThan(subcommand);
      }
    });

    it("puts claude --model/--effort after the permission flags and before -p", () => {
      const claudeArgs = ["--model", "X", "--effort", "Y"];
      for (const mode of ["nonInteractive", "interactive"] as const) {
        const command = buildRunnerCommand({ agent: "claude", mode, workspace: "/work", extraArgs: claudeArgs });
        expect(command.join(" ")).toContain("--dangerously-skip-permissions --model X --effort Y");
        if (mode === "nonInteractive") {
          expect(command.indexOf("--effort")).toBeLessThan(command.indexOf("-p"));
          expect(command.slice(-4)).toEqual(["-p", "--verbose", "--output-format", "stream-json"]);
        }
      }
    });
  });

  it("uses codex yolo by default", () => {
    expect(
      buildRunnerCommand({
        agent: "codex",
        mode: "nonInteractive",
        workspace: "/work",
      }),
    ).toEqual(["codex", "--yolo", "exec", "--json", "-C", "/work", "-"]);
  });

  it("builds non-interactive Codex native resume commands by session id", () => {
    expect(
      buildRunnerCommand({
        agent: "codex",
        mode: "nonInteractive",
        workspace: "/work",
        codexResumeSessionId: "session-123",
      }),
    ).toEqual(["codex", "--yolo", "exec", "-C", "/work", "resume", "session-123", "--json", "-"]);
    expect(
      buildRunnerCommand({
        agent: "codex",
        mode: "nonInteractive",
        workspace: "/work",
        executable: "/opt/bin/codex",
        codexResumeSessionId: "session-123",
      }),
    ).toEqual(["/opt/bin/codex", "--yolo", "exec", "-C", "/work", "resume", "session-123", "--json", "-"]);
  });

  it("forks a Codex session by id for a review view group round (§17.2)", () => {
    expect(
      buildRunnerCommand({ agent: "codex", mode: "nonInteractive", workspace: "/work", codexForkSessionId: "session-123" }),
    ).toEqual(["codex", "--yolo", "exec", "-C", "/work", "fork", "session-123", "--json", "-"]);
    expect(
      buildRunnerCommand({ agent: "codex", mode: "nonInteractive", workspace: "/work", supportsYolo: false, codexForkSessionId: "session-123" }),
    ).toEqual([
      "codex", "exec", "--dangerously-bypass-approvals-and-sandbox", "-s", "danger-full-access", "-a", "never",
      "-C", "/work", "fork", "session-123", "--json", "-",
    ]);
    // A resume wins over a fork.
    expect(
      buildRunnerCommand({ agent: "codex", mode: "nonInteractive", workspace: "/work", codexResumeSessionId: "a", codexForkSessionId: "b" }),
    ).toEqual(["codex", "--yolo", "exec", "-C", "/work", "resume", "a", "--json", "-"]);
  });

  it.each(["claude", "opencode", "cursor"] as const)("keeps Codex continuation out of %s launches", (agent) => {
    const launch = { agent, mode: "nonInteractive" as const, workspace: "/work", executable: "/opt/bin/custom-agent",
      extraArgs: ["--model", "fixture-model"] };
    expect(buildRunnerCommand({ ...launch, codexResumeSessionId: "resume-only", codexForkSessionId: "fork-only",
      codexConfigOverrides: ["model=codex-only"] })).toEqual(buildRunnerCommand(launch));
  });

  it("resumes the latest Codex session for interactive mode", () => {
    expect(
      buildRunnerCommand({
        agent: "codex",
        mode: "interactive",
        workspace: "/work",
      }),
    ).toEqual(["codex", "--yolo", "resume", "--last", "--include-non-interactive", "-C", "/work"]);
  });

  it("uses an explicit interactive history identity or an explicitly fresh private HOME", () => {
    expect(buildRunnerCommand({ agent: "codex", mode: "interactive", workspace: "/work", codexResumeSessionId: "selected-session" }))
      .toEqual(["codex", "--yolo", "resume", "selected-session", "--include-non-interactive", "-C", "/work"]);
    expect(buildRunnerCommand({ agent: "codex", mode: "interactive", workspace: "/work", codexInteractiveFresh: true }))
      .toEqual(["codex", "--yolo", "-C", "/work"]);
    expect(buildRunnerCommand({ agent: "codex", mode: "interactive", workspace: "/work", supportsYolo: false, codexInteractiveFresh: true }))
      .toEqual(["codex", "--dangerously-bypass-approvals-and-sandbox", "-s", "danger-full-access", "-a", "never", "-C", "/work"]);
  });

  it("falls back to explicit dangerous Codex flags", () => {
    expect(
      buildRunnerCommand({
        agent: "codex",
        mode: "nonInteractive",
        workspace: "/work",
        supportsYolo: false,
        codexResumeSessionId: "session-123",
      }),
    ).toEqual([
      "codex",
      "exec",
      "--dangerously-bypass-approvals-and-sandbox",
      "-s",
      "danger-full-access",
      "-a",
      "never",
      "-C",
      "/work",
      "resume",
      "session-123",
      "--json",
      "-",
    ]);
    expect(
      buildRunnerCommand({
        agent: "codex",
        mode: "nonInteractive",
        workspace: "/work",
        supportsYolo: false,
      }),
    ).toEqual([
      "codex",
      "exec",
      "--dangerously-bypass-approvals-and-sandbox",
      "-s",
      "danger-full-access",
      "-a",
      "never",
      "--json",
      "-C",
      "/work",
      "-",
    ]);
    expect(
      buildRunnerCommand({
        agent: "codex",
        mode: "interactive",
        workspace: "/work",
        supportsYolo: false,
      }),
    ).toEqual([
      "codex",
      "resume",
      "--dangerously-bypass-approvals-and-sandbox",
      "-s",
      "danger-full-access",
      "-a",
      "never",
      "--last",
      "--include-non-interactive",
      "-C",
      "/work",
    ]);
  });

  it("uses configured agent executable paths", () => {
    expect(
      buildRunnerCommand({
        agent: "codex",
        mode: "nonInteractive",
        workspace: "/work",
        executable: "/opt/bin/codex",
      }),
    ).toEqual(["/opt/bin/codex", "--yolo", "exec", "--json", "-C", "/work", "-"]);
    expect(
      buildRunnerCommand({
        agent: "claude",
        mode: "nonInteractive",
        workspace: "/work",
        executable: "/opt/bin/claude",
      })[0],
    ).toBe("/opt/bin/claude");
    expect(
      buildRunnerCommand({
        agent: "opencode",
        mode: "nonInteractive",
        workspace: "/work",
        executable: "/opt/bin/opencode",
      })[0],
    ).toBe("/opt/bin/opencode");
    expect(buildRunnerCommand({
      agent: "cursor",
      mode: "nonInteractive",
      workspace: "/work",
      executable: "/opt/bin/agent",
    })[0]).toBe("/opt/bin/agent");
  });

  it("builds Cursor interactive and stream-json commands", () => {
    expect(buildRunnerCommand({ agent: "cursor", mode: "interactive", workspace: "/work", extraArgs: ["--model", "m"] }))
      .toEqual(["agent", "--disable-auto-update", "--workspace", "/work", "--model", "m"]);
    expect(buildRunnerCommand({ agent: "cursor", mode: "nonInteractive", workspace: "/work", extraArgs: ["--model", "m"] }))
      .toEqual([
        "agent", "--disable-auto-update", "--workspace", "/work", "--model", "m", "--print", "--force", "--trust",
        "--sandbox", "disabled", "--output-format", "stream-json",
      ]);
  });

  it("builds the Claude Code and opencode non-interactive commands the runner image accepts", () => {
    // Verified against @anthropic-ai/claude-code 2.1.260: `-p --output-format
    // stream-json` is rejected without --verbose.
    expect(buildRunnerCommand({ agent: "claude", mode: "nonInteractive", workspace: "/work" })).toEqual([
      "claude",
      "--permission-mode",
      "bypassPermissions",
      "--dangerously-skip-permissions",
      "-p",
      "--verbose",
      "--output-format",
      "stream-json",
    ]);
    // --print-logs / INFO: the only channel where opencode names the model it
    // actually streamed from (`message=stream providerID=… modelID=…`).
    expect(buildRunnerCommand({ agent: "opencode", mode: "nonInteractive", workspace: "/work" })).toEqual([
      "opencode",
      "run",
      "--dangerously-skip-permissions",
      "--format",
      "json",
      "--print-logs",
      "--log-level",
      "INFO",
      "--dir",
      "/work",
    ]);
  });

  it("keeps --variant out of the opencode TUI command: only `opencode run` accepts it", () => {
    // Verified against opencode 1.18.30: `opencode <dir> --variant high` prints
    // usage and exits 1, which would kill every WebTTY session once an operator
    // saved a reasoning tier. The model pin is accepted by both entrypoints.
    const extraArgs = ["--model", "github-copilot/claude-fable-5.1", "--variant", "high"];
    expect(buildRunnerCommand({ agent: "opencode", mode: "interactive", workspace: "/work", extraArgs })).toEqual([
      "opencode",
      "/work",
      "--dangerously-skip-permissions",
      "--model",
      "github-copilot/claude-fable-5.1",
    ]);
    expect(buildRunnerCommand({ agent: "opencode", mode: "nonInteractive", workspace: "/work", extraArgs }))
      .toEqual(expect.arrayContaining(["--variant", "high"]));
  });

  it("never passes --worktree to Claude Code: an interactive session must stay on the MR branch", () => {
    // `claude --worktree <path>` creates a NEW git worktree off the default
    // branch — the opposite of "work in this checkout". Both modes rely on the
    // wrapper's cd instead.
    const interactive = buildRunnerCommand({ agent: "claude", mode: "interactive", workspace: "/work-123-mr-45" });
    expect(interactive).toEqual(["claude", "--permission-mode", "bypassPermissions", "--dangerously-skip-permissions"]);
    expect(interactive).not.toContain("--worktree");
    expect(buildRunnerCommand({ agent: "claude", mode: "nonInteractive", workspace: "/work-123-mr-45" })).not.toContain("--worktree");
  });

  it("builds agent auth check commands with executable overrides", () => {
    expect(buildAuthCheckCommand("codex", "/opt/bin/codex")).toEqual(["/opt/bin/codex", "login", "status"]);
    expect(buildAuthCheckCommand("claude", "/opt/bin/claude")).toEqual(["/opt/bin/claude", "doctor"]);
    // opencode has no login-status command; the check wraps `auth list` and
    // fails on "0 credentials". `$0` inside the script is the executable.
    const opencode = buildAuthCheckCommand("opencode", "/opt/bin/opencode");
    expect(opencode.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(opencode[2]).toContain('"$0" auth list');
    expect(opencode[2]).toContain("no credentials saved");
    expect(opencode[3]).toBe("/opt/bin/opencode");
    expect(buildAuthCheckCommand("cursor")).toEqual(["agent", "--disable-auto-update", "models"]);
    expect(buildAuthCheckCommand("cursor", "/opt/bin/agent")).toEqual([
      "/opt/bin/agent", "--disable-auto-update", "models",
    ]);
  });

  it("selects supported CLI probes without involving a sandbox backend", async () => {
    expect(agentProbeCommand({ agent: "codex", kind: "auth", live: true, executable: "/opt/codex" }))
      .toEqual(["node", "-e", expect.stringContaining("account/rateLimits/read"), "/opt/codex"]);
    expect(agentProbeCommand({ agent: "claude", kind: "auth", live: true })).toEqual(["claude", "doctor"]);
    expect(agentProbeCommand({ agent: "cursor", kind: "auth" })).toEqual(["agent", "--disable-auto-update", "models"]);
    expect(agentProbeCommand({ agent: "opencode", kind: "models" })).toEqual(["opencode", "models", "--verbose"]);
    await expect(new DockerAgentRunner().listModels({
      agent: "codex", runnerImage: "unused", taskId: "unsupported-catalog",
    }, { onStdout: vi.fn(), onStderr: vi.fn() })).rejects.toThrow("codex has no model catalog command");
  });

  it("preserves auth failure when the selected optional OpenCode executable is missing", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ci-agent-missing-cli-"));
    try {
      const executable = path.join(directory, "missing-opencode");
      const [shell, ...args] = agentProbeCommand({ agent: "opencode", kind: "auth", live: true, executable });
      const outcome = spawnSync(shell!, args, { encoding: "utf8" });
      expect(outcome.status).toBe(1);
      expect(outcome.stderr).toContain(executable);
      expect(outcome.stdout).not.toContain("0 credentials");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("passes the opencode auth check only when auth list reports saved credentials", () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "ci-agent-oc-auth-"));
    const stub = path.join(fixture, "opencode");
    const run = (count: number | "fail") => {
      writeFileSync(stub, count === "fail"
        ? "#!/bin/sh\necho 'boom' >&2\nexit 3\n"
        // Mirrors the real CLI's trailer line ("└  N credentials"), box glyph aside.
        : `#!/bin/sh\necho 'Credentials ~/.local/share/opencode/auth.json'\necho '|  ${count} credentials'\n`);
      chmodSync(stub, 0o755);
      const [shell, flag, script, exe] = buildAuthCheckCommand("opencode", stub);
      try {
        execFileSync(shell!, [flag!, script!, exe!], { stdio: "pipe" });
        return 0;
      } catch (error) {
        return (error as { status: number }).status;
      }
    };
    expect(run(0)).toBe(1);
    expect(run(2)).toBe(0);
    expect(run("fail")).toBe(1);
  });

  it.each([["refresh", true], ["init", false]] as const)("bounds a stalled CodeGraph %s and continues the task", (_step, indexed) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "codegraph-bounded-")));
    const workspace = path.join(root, "work"), bin = path.join(root, "bin");
    mkdirSync(path.join(workspace, ".codegraph"), { recursive: true }); mkdirSync(bin);
    if (indexed) writeFileSync(path.join(workspace, ".codegraph", "codegraph.db"), "");
    writeFileSync(path.join(bin, "codegraph"), "#!/bin/sh\nexec sleep 30\n"); chmodSync(path.join(bin, "codegraph"), 0o755);
    const script = [...codeGraphPreflightScript(workspace), "echo task-continues"].join("\n");
    const started = Date.now();
    const result = execFileSync("sh", ["-c", `{ ${script}\n} 2>&1`], { encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, CODEGRAPH_TIMEOUT_SECONDS: "1" } });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result).toContain(indexed ? "codegraph refresh failed" : "codegraph init failed");
    expect(result).toContain("ci-agent runner: codegraph timed out after 1s");
    expect(result.trim().endsWith("task-continues")).toBe(true);
  });

  it.each([["refresh", true], ["init", false]] as const)("reports a failed CodeGraph %s as a few readable lines, not its progress bar", (_step, indexed) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "codegraph-failed-")));
    const workspace = path.join(root, "work"), bin = path.join(root, "bin");
    mkdirSync(path.join(workspace, ".codegraph"), { recursive: true }); mkdirSync(bin);
    if (indexed) writeFileSync(path.join(workspace, ".codegraph", "codegraph.db"), "");
    // The colour bar CodeGraph redraws in place, then a real error and a non-zero exit.
    writeFileSync(path.join(bin, "codegraph"), [
      "#!/bin/sh",
      "i=0",
      "while [ $i -lt 60 ]; do",
      "  printf '\\033[38;2;160;100;9m\\033[1m\u2588\\033[0m\\033[2m\u2591\u2591\u2591\\033[0m  %s%%\\033[K\\033[2m\u2502\\033[0m  \\033[1m\u2736\\033[0m Parsing code\\r' \"$i\"",
      "  i=$((i+1))",
      "done",
      "printf 'Error: parse failed in src/a.ts\\n' >&2",
      "exit 3",
      "",
    ].join("\n"));
    chmodSync(path.join(bin, "codegraph"), 0o755);
    const script = [...codeGraphPreflightScript(workspace), "echo task-continues"].join("\n");
    const result = execFileSync("sh", ["-c", `{ ${script}\n} 2>&1`], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}` } });
    expect(result).toContain(indexed ? "codegraph refresh failed" : "codegraph init failed");
    expect(result).toContain("ci-agent runner: codegraph exited with status 3");
    expect(result).toContain("Error: parse failed in src/a.ts");
    expect(result).not.toContain("\u001b");
    expect(result).not.toMatch(/[\u2588\u2591]|Parsing code|\r/);
    expect(result.trim().split("\n").length).toBeLessThanOrEqual(8);
    expect(result.trim().endsWith("task-continues")).toBe(true);
  });

  /** A workspace and a stub `codegraph` that logs each subcommand and then runs `body`. */
  function codeGraphStub(prefix: string, body: string, options: { indexed?: boolean } = {}) {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
    const workspace = path.join(root, "work"), bin = path.join(root, "bin"), calls = path.join(root, "calls");
    mkdirSync(path.join(workspace, ".codegraph"), { recursive: true }); mkdirSync(bin);
    if (options.indexed) writeFileSync(path.join(workspace, ".codegraph", "codegraph.db"), "");
    writeFileSync(path.join(bin, "codegraph"), `#!/bin/sh\necho "$1" >> ${JSON.stringify(calls)}\n${body}\n`);
    chmodSync(path.join(bin, "codegraph"), 0o755);
    const run = () => execFileSync("sh", ["-c", `{ ${[...codeGraphPreflightScript(workspace), "echo task-continues"].join("\n")}\n} 2>&1`], {
      encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, CODEGRAPH_TIMEOUT_SECONDS: "1" } });
    const called = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
    const ready = path.join(workspace, ".codegraph", "ci-agent-ready");
    return { run, called, ready };
  }

  it.each([
    ["init", false, "exit 0"],
    ["sync", true, "exit 0"],
    ["index after a failed sync", true, '[ "$1" = sync ] && exit 3\nexit 0'],
  ] as const)("marks the index ready after a successful %s", (_step, indexed, body) => {
    const stub = codeGraphStub("codegraph-ready-", body, { indexed });
    stub.run();
    expect(existsSync(stub.ready)).toBe(true);
  });

  it.each([
    ["timed-out init", false, "exec sleep 30"],
    ["failed init", false, "exit 3"],
    ["timed-out sync", true, "exec sleep 30"],
    ["failed sync and index", true, "exit 3"],
  ] as const)("drops the ready marker before a step and leaves it off after a %s", (_step, indexed, body) => {
    const stub = codeGraphStub("codegraph-not-ready-", body, { indexed });
    // Left by an earlier, finished step.
    writeFileSync(stub.ready, "1\n");
    const result = stub.run();
    expect(existsSync(stub.ready)).toBe(false);
    expect(result.trim().endsWith("task-continues")).toBe(true);
  });

  it("does not follow a timed-out CodeGraph sync with a full index", () => {
    const stub = codeGraphStub("codegraph-sync-timeout-", "exec sleep 30", { indexed: true });
    const result = stub.run();
    expect(stub.called()).toEqual(["sync"]);
    expect(result).toContain("ci-agent runner: codegraph timed out after 1s");
    expect(result.trim().endsWith("task-continues")).toBe(true);
  });

  it("still falls back to a full index when CodeGraph sync fails without timing out", () => {
    const stub = codeGraphStub("codegraph-sync-failed-", '[ "$1" = sync ] && exit 3\nexit 0', { indexed: true });
    const result = stub.run();
    expect(stub.called()).toEqual(["sync", "index"]);
    expect(result).toContain("ci-agent runner: codegraph refresh completed");
  });

  it("wraps non-interactive runner commands with best-effort glab auth without consuming the prompt", () => {
    const args = buildGitLabAuthPreflightRunnerCommand(["codex", "exec", "-"], {
      consumePromptStdin: true,
      workspace: "/work-123-mr-45",
    });

    expect(args[0]).toBe("sh");
    expect(args[1]).toBe("-lc");
    const script = args[2] ?? "";
    expect(script).toContain('cat > "$prompt_file"');
    expect(script).toContain('glab auth status --hostname "$host"');
    expect(script).toContain(
      'glab auth login --hostname "$host" --api-protocol "$protocol" --git-protocol ssh --stdin',
    );
    expect(script).toContain('printf \'%s\' "$GITLAB_TOKEN"');
    expect(script).toContain("codegraph_workspace=/work-123-mr-45");
    expect(script).toContain('[ -f "$codegraph_workspace/.codegraph/codegraph.db" ]');
    expect(script).toContain('codegraph_log="$(mktemp)"');
    expect(script).toContain('codegraph_bounded sync --quiet "$codegraph_workspace" >"$codegraph_log" 2>&1 || codegraph_status=$?');
    expect(script).toContain('codegraph_bounded index --quiet "$codegraph_workspace" >>"$codegraph_log" 2>&1 || codegraph_status=$?');
    expect(script).toContain("ci-agent runner: codegraph refresh completed for $codegraph_workspace");
    expect(script).toContain('codegraph_bounded init "$codegraph_workspace" >"$codegraph_log" 2>&1');
    // Every CodeGraph step is time-bounded so a stalled index cannot hang the task.
    expect(script).toContain('timeout -k 10 "${CODEGRAPH_TIMEOUT_SECONDS:-120}" codegraph "$@"');
    expect(script.match(/(?:if|\|\|) codegraph (?:sync|index|init)\b/g)).toBeNull();
    expect(script).toContain("ci-agent runner: codegraph init completed for $codegraph_workspace");
    expect(script).toContain("ci-agent runner: codegraph init failed in $codegraph_workspace; continuing without codegraph");
    expect(script).toContain('codegraph_report_failure "$codegraph_status"');
    expect(script).not.toContain("tail -n 40");
    expect(script).toContain('rm -f "$codegraph_log"');
    expect(script).toContain('exec codex exec - < "$prompt_file"');
    expect(script.indexOf('cat > "$prompt_file"')).toBeLessThan(script.indexOf("codegraph_workspace=/work-123-mr-45"));
    expect(script).not.toContain("GITLAB_TOKEN=");
    expect(script).not.toContain("glpat-");
  });

  it("runs the agent command inside the workspace, not the image WORKDIR", () => {
    // Claude Code has no workspace flag and works in cwd; docker exec sets no
    // cwd and the image WORKDIR is an empty /work. Execute the wrapper for real
    // against a stub `claude` that reports its cwd.
    // realpath: macOS tmpdir is a symlink (/var → /private/var) and `pwd` resolves it.
    const fixture = realpathSync(mkdtempSync(path.join(tmpdir(), "ci-agent-cwd-")));
    const workspace = path.join(fixture, "work-123-mr-45");
    const bin = path.join(fixture, "bin");
    mkdirSync(workspace);
    mkdirSync(bin);
    // The stub reports cwd, the git top-level and the checked-out branch, so a
    // regression that spawns a worktree or leaves the checkout shows up here.
    execFileSync("git", ["init", "-q", "-b", "feature/mr-45", workspace]);
    execFileSync("git", ["-C", workspace, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
    writeFileSync(path.join(bin, "claude"), "#!/bin/sh\ncat >/dev/null\npwd\ngit rev-parse --show-toplevel\ngit rev-parse --abbrev-ref HEAD\n");
    chmodSync(path.join(bin, "claude"), 0o755);
    for (const stub of ["glab", "codegraph"]) {
      writeFileSync(path.join(bin, stub), "#!/bin/sh\nexit 1\n");
      chmodSync(path.join(bin, stub), 0o755);
    }

    // The wrapper runs `sh -lc`; a login shell may reset PATH from /etc/profile
    // (Alpine CI runners do), so the stub is addressed by absolute path the way
    // a configured `*_EXECUTABLE` would be — the cwd behaviour is what is under test.
    const claude = path.join(bin, "claude");
    for (const command of [
      buildRunnerCommand({ agent: "claude", mode: "nonInteractive", workspace, executable: claude }),
      [claude],
    ]) {
      const [shell, flag, script] = buildGitLabAuthPreflightRunnerCommand(command, {
        consumePromptStdin: true,
        workspace,
      });
      const [cwd, topLevel, branch] = execFileSync(shell!, [flag!, script!], {
        input: "prompt",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, CODEGRAPH_INIT_ENABLED: "0", GITLAB_TOKEN: "", HOME: fixture },
        cwd: fixture,
      }).toString().trim().split("\n");
      expect(cwd).toBe(workspace);
      expect(topLevel).toBe(workspace);
      expect(branch).toBe("feature/mr-45");
    }
  });

  it("askpass serves the actor's current token from the credential grant and falls back to the launch token", () => {
    // A write task's launch-time GITLAB_TOKEN is the actor's OAuth token and can
    // expire before the agent pushes ("HTTP Basic: Access denied"). The askpass
    // must ask the server for the current one, and fall back when it cannot.
    const fixture = realpathSync(mkdtempSync(path.join(tmpdir(), "ci-agent-askpass-")));
    const workspace = path.join(fixture, "work");
    const bin = path.join(fixture, "bin");
    mkdirSync(workspace);
    mkdirSync(bin);
    const curlLog = path.join(fixture, "curl.log");
    const writeStub = (name: string, body: string) => {
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    };
    writeStub("glab", "exit 1");
    // The agent stub calls the askpass the way git would; PATH is set here
    // because a login shell may have reset it before the agent starts.
    const agent = path.join(fixture, "agent");
    writeFileSync(agent, [
      "#!/bin/sh",
      `PATH=${bin}:$PATH`,
      "export PATH",
      'if [ -n "${FIXTURE_GIT_URL:-}" ]; then printf "url=%s\\n\\n" "$FIXTURE_GIT_URL" | git -c credential.useHttpPath=true -c credential.helper= credential fill; exit "$?"; fi',
      'printf "user=%s\\n" "$("$GIT_ASKPASS" "Username for \'https://gitlab.example\': ")"',
      'printf "pass=%s\\n" "$("$GIT_ASKPASS" "Password for \'https://oauth2@gitlab.example\': ")"',
    ].join("\n"));
    chmodSync(agent, 0o755);
    const run = (env: Record<string, string>) => {
      const [shell, flag, script] = buildGitLabAuthPreflightRunnerCommand([agent], { consumePromptStdin: false, workspace });
      return execFileSync(shell!, [flag!, script!], {
        env: { ...process.env, CODEGRAPH_INIT_ENABLED: "0", HOME: fixture, GITLAB_TOKEN: "launch-token", GITLAB_URL: "https://gitlab.example", ...env },
        cwd: fixture,
      }).toString();
    };
    const grantEnv = {
      CI_AGENT_GIT_CREDENTIAL_URL: "http://server.example/proxy/git-credential",
      CI_AGENT_GIT_CREDENTIAL_GRANT: "ci-agent-git-grant",
    };

    writeStub("curl", `printf '%s\\n' "$@" > ${curlLog}\nprintf 'fresh-token 200'`);
    expect(run(grantEnv)).toBe("user=oauth2\npass=fresh-token\n");
    const curlArgs = readFileSync(curlLog, "utf8");
    expect(curlArgs).toContain("Authorization: Bearer ci-agent-git-grant");
    expect(curlArgs).toContain("http://server.example/proxy/git-credential");
    expect(curlArgs).not.toMatch(/^(-L|--location)$/m);
    // -q must be the first argument for curl to skip ~/.curlrc.
    expect(curlArgs.split("\n")[0]).toBe("-q");

    // A 3xx (not followed) whose short text body looks token-shaped is not a password.
    writeStub("curl", "printf 'Redirecting 302'");
    expect(run(grantEnv)).toBe("user=oauth2\npass=launch-token\n");
    const [, , preflight] = buildGitLabAuthPreflightRunnerCommand(["agent"], { consumePromptStdin: false, workspace });
    // The grant must not follow a redirect to another site.
    expect(preflight).toContain('wget -S -qO- -T 15 --tries=1 --max-redirect=0 -o "$wget_headers" --header=');
    // wget, like curl, only accepts a direct 200.
    expect(preflight).toContain('grep -q "^ *HTTP/[0-9.]* 200"');

    writeStub("curl", "exit 22");
    expect(run(grantEnv)).toBe("user=oauth2\npass=launch-token\n");

    // A base URL routed to the console SPA answers 200 HTML; never hand that to git.
    writeStub("curl", "printf '<!doctype html><html></html> 200'");
    expect(run(grantEnv)).toBe("user=oauth2\npass=launch-token\n");

    // A transfer cut off mid-body exits non-zero after printing a token-shaped prefix.
    writeStub("curl", "printf 'fresh-to 200'; exit 28");
    expect(run(grantEnv)).toBe("user=oauth2\npass=launch-token\n");

    // Same origin written with an explicit default port or other case still matches.
    writeStub("curl", "printf 'fresh-token 200'");
    for (const gitlabUrl of ["https://gitlab.example:443", "https://GitLab.Example/", "HTTPS://gitlab.example:443/root"]) {
      expect(run({ ...grantEnv, GITLAB_URL: gitlabUrl })).toBe("user=oauth2\npass=fresh-token\n");
    }

    const scopedEnv = { ...grantEnv, GITLAB_URL: "https://gitlab.example/self-hosted/",
      CI_AGENT_GIT_CREDENTIAL_GRANT: "ci-agent-session-git-grant",
      FIXTURE_GIT_URL: "https://gitlab.example/self-hosted/org/project.git" };
    writeStub("curl", `printf '%s\\n' "$@" > ${curlLog}\nprintf 'fresh-session-token 200'`);
    const credential = run(scopedEnv);
    expect(credential).toContain("username=oauth2");
    expect(credential).toContain("password=fresh-session-token");
    expect(readFileSync(curlLog, "utf8")).toContain("X-CI-Agent-Git-Repository: org/project");
    writeStub("curl", "exit 22");
    expect(() => run(scopedEnv)).toThrow();

    rmSync(curlLog, { force: true });
    writeStub("curl", `touch ${curlLog}\nprintf fresh-token`);
    expect(run({})).toBe("user=oauth2\npass=launch-token\n");
    expect(existsSync(curlLog)).toBe(false);

    // Another HTTPS host (a private dependency) must get neither token, and no exchange happens.
    for (const gitlabUrl of ["https://other.example", "http://gitlab.example", "https://gitlab.example:8443", "http://gitlab.example:443"]) {
      expect(run({ ...grantEnv, GITLAB_URL: gitlabUrl })).toBe("user=\npass=\n");
    }
    expect(run({ ...grantEnv, GITLAB_URL: "" })).toBe("user=\npass=\n");
    expect(existsSync(curlLog)).toBe(false);
  });

  it("wraps task-scoped runner commands with child pid cleanup", () => {
    const args = buildGitLabAuthPreflightRunnerCommand(["codex", "exec", "-"], {
      consumePromptStdin: true,
      workspace: "/work-123-mr-45",
      taskId: "task-1",
    });

    const script = args[2] ?? "";
    expect(script).toContain("task_pid_file=/tmp/ci-agent-task-task-1.pid");
    expect(script).toContain('rm -f "$task_pid_file"');
    expect(script).toContain("cleanup_task() {");
    expect(script).toContain("forward_task_signal() {");
    expect(script).toContain("trap cleanup_task EXIT");
    expect(script).toContain("trap 'forward_task_signal TERM' TERM");
    expect(script).toContain("trap 'forward_task_signal INT' INT");
    expect(script).toContain("run_task() {");
    expect(script).toContain('exec codex exec - < "$prompt_file"');
    expect(script).toContain("run_task &");
    expect(script).toContain('runner_pid="$!"');
    expect(script).toContain('printf "%s\\n" "$runner_pid" > "$task_pid_file"');
    expect(script).toContain('wait "$runner_pid"');
    expect(script).toContain('exit_code="$?"');
    expect(script).toContain('exit "$exit_code"');
    expect(script.indexOf("run_task() {")).toBeLessThan(script.indexOf("run_task &"));
    expect(script.indexOf("run_task &")).toBeLessThan(script.indexOf('wait "$runner_pid"'));
  });

  it("wraps non-interactive Codex native resume commands with prompt stdin", () => {
    const args = buildGitLabAuthPreflightRunnerCommand(
      ["codex", "exec", "resume", "session-123", "--json", "-"],
      {
        consumePromptStdin: true,
        workspace: "/work-123-mr-45",
        taskId: "task-1",
      },
    );

    const script = args[2] ?? "";
    expect(script).toContain('cat > "$prompt_file"');
    expect(script).toContain('exec codex exec resume session-123 --json - < "$prompt_file"');
    expect(script).toContain("task_pid_file=/tmp/ci-agent-task-task-1.pid");
  });

  it("wraps interactive runner commands without capturing stdin", () => {
    const args = buildGitLabAuthPreflightRunnerCommand([
      "codex",
      "--yolo",
      "resume",
      "--last",
      "--include-non-interactive",
      "-C",
      "/work",
    ], {
      consumePromptStdin: false,
      workspace: "/work",
    });

    const script = args[2] ?? "";
    expect(script).toContain('glab auth status --hostname "$host"');
    expect(script).toContain("codegraph_workspace=/work");
    expect(script).toContain("exec codex --yolo resume --last --include-non-interactive -C /work");
    expect(script).not.toContain("prompt_file");
  });

  it("builds auth check docker args with runner env and mounts", () => {
    const { args, envFile } = buildAuthCheckArgs({
      taskId: "task-1",
      agent: "codex",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
      env: {
        CODEX_HOME: "/run/secrets/codex-home",
        PNPM_STORE_DIR: "/pnpm-store",
        NPM_CONFIG_STORE_DIR: "/pnpm-store",
      },
      executables: { codex: "/usr/local/bin/codex" },
      volumeMounts: [
        { source: "/opt/fe-agent/secrets/codex-home", destination: "/run/secrets/codex-home", readOnly: false },
        {
          source: "/opt/fe-agent/secrets/codex-home",
          destination: "/opt/fe-agent/secrets/codex-home",
          readOnly: false,
        },
        { source: "/opt/fe-agent/pnpm-store", destination: "/pnpm-store", readOnly: false },
      ],
    });

    expect(args.slice(0, -3)).toEqual([
      "run",
      "--rm",
      "--name",
      "task-1-auth",
      "-v",
      "/tmp/workspace:/work",
      "-v",
      "/opt/fe-agent/secrets/codex-home:/run/secrets/codex-home",
      "-v",
      "/opt/fe-agent/secrets/codex-home:/opt/fe-agent/secrets/codex-home",
      "-v",
      "/opt/fe-agent/pnpm-store:/pnpm-store",
      "--env-file",
      "/dev/fd/3",
      "runner:latest",
    ]);
    // Same variables, same order, as the `-e` flags these used to be.
    expect(envFile).toBe([
      "CODEX_HOME=/run/secrets/codex-home",
      "PNPM_STORE_DIR=/pnpm-store",
      "NPM_CONFIG_STORE_DIR=/pnpm-store",
      "CI_AGENT_RUNNER_AGENT=codex",
      "",
    ].join("\n"));
    expect(args.at(-3)).toBe("sh");
    expect(args.at(-2)).toBe("-lc");
    const script = args.at(-1) ?? "";
    // The probe enters the workspace but never builds the index: only the
    // real run uses it, and a cold init here used to spend its whole timeout.
    expect(script).toContain("cd /work\n");
    expect(script).not.toContain("codegraph");
    expect(script).toContain("exec /usr/local/bin/codex login status");
  });

  it("mounts auth checks at the target-specific workspace path when provided", () => {
    const options = {
      taskId: "task-1",
      agent: "codex" as const,
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
      workspaceContainerPath: "/work-123-mr-45",
    };

    const { args, envFile } = buildAuthCheckArgs(options);

    expect(args.slice(0, -3)).toEqual([
      "run",
      "--rm",
      "--name",
      "task-1-auth",
      "-v",
      "/tmp/workspace:/work-123-mr-45",
      "--env-file",
      "/dev/fd/3",
      "runner:latest",
    ]);
    expect(envFile).toBe("CI_AGENT_RUNNER_AGENT=codex\n");
    expect(args.at(-3)).toBe("sh");
    expect(args.at(-2)).toBe("-lc");
    const script = args.at(-1) ?? "";
    expect(script).toContain("cd /work-123-mr-45\n");
    expect(script).not.toContain("codegraph");
    expect(script).toContain("exec codex login status");
  });

  it("detects CODEX_HOME from debug prompt input JSON", () => {
    const raw = JSON.stringify({ environment_context: { codex_home: "/bot/.codex" } });
    expect(detectCodexHomeFromDebugPromptInput(raw)).toBe("/bot/.codex");
    expect(resolveCodexHome({ debugPromptInputJson: raw })).toBe("/bot/.codex");
  });

  it("falls back to env or home", () => {
    expect(resolveCodexHome({ env: { CODEX_HOME: "/secret/codex" } })).toBe("/secret/codex");
    expect(resolveCodexHome({ env: { HOME: "/home/bot" } })).toBe("/home/bot/.codex");
  });

  it("labels retained MR containers with lifecycle metadata", () => {
    const options = {
      containerName: "ci-agent-mr-123-45",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/ci-agent/123-mr-45",
      labels: {
        "ci-agent.kind": "mr",
        "ci-agent.project-id": "123",
        "ci-agent.merge-request-iid": "45",
        "ci-agent.lifecycle-key": "123:45",
        "ci-agent.workspace-path": "/tmp/ci-agent/123-mr-45",
        "ci-agent.runner-image": "runner:latest",
      },
    };

    const expectedLabelPairs = [
      "ci-agent.kind=mr",
      "ci-agent.project-id=123",
      "ci-agent.merge-request-iid=45",
      "ci-agent.lifecycle-key=123:45",
      "ci-agent.workspace-path=/tmp/ci-agent/123-mr-45",
      "ci-agent.runner-image=runner:latest",
    ];
    const labelPairs = extractDockerLabelPairs(buildPersistentContainerArgs(options).args);
    expect(labelPairs).toHaveLength(expectedLabelPairs.length);
    expect(new Set(labelPairs)).toEqual(new Set(expectedLabelPairs));
  });

  it("formats writable credential mounts and read-only executable mounts for retained containers", () => {
    expect(
      buildPersistentContainerArgs({
        containerName: "ci-agent-mr-123-45",
        agent: "codex",
        runnerImage: "runner:latest",
        workspaceHostPath: "/tmp/workspace",
        volumeMounts: [
          { source: "/opt/fe-agent/secrets/codex-home", destination: "/run/secrets/codex-home", readOnly: false },
          {
            source: "/opt/fe-agent/secrets/codex-home",
            destination: "/opt/fe-agent/secrets/codex-home",
            readOnly: false,
          },
          { source: "/opt/fe-agent/pnpm-store", destination: "/pnpm-store", readOnly: false },
          { source: "/usr/local/bin/codex", destination: "/usr/local/bin/codex" },
        ],
      }).args,
    ).toEqual([
      "run",
      "-d",
      "--name",
      "ci-agent-mr-123-45",
      "-v",
      "/tmp/workspace:/work",
      "-v",
      "/opt/fe-agent/secrets/codex-home:/run/secrets/codex-home",
      "-v",
      "/opt/fe-agent/secrets/codex-home:/opt/fe-agent/secrets/codex-home",
      "-v",
      "/opt/fe-agent/pnpm-store:/pnpm-store",
      "-v",
      "/usr/local/bin/codex:/usr/local/bin/codex:ro",
      "--env-file",
      "/dev/fd/3",
      "runner:latest",
      "sleep",
      "infinity",
    ]);
  });

  it("mounts retained workspaces at the target-specific container path when provided", () => {
    const options = {
      containerName: "ci-agent-mr-123-45",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
      workspaceContainerPath: "/work-123-mr-45",
      env: { GITLAB_TOKEN: "token" },
    };

    expect(buildPersistentContainerArgs(options).envFile).toBe("GITLAB_TOKEN=token\n");
    expect(buildPersistentContainerArgs(options).args).toEqual([
      "run",
      "-d",
      "--name",
      "ci-agent-mr-123-45",
      "-v",
      "/tmp/workspace:/work-123-mr-45",
      "--env-file",
      "/dev/fd/3",
      "runner:latest",
      "sleep",
      "infinity",
    ]);
  });

  it("starts a stopped retained container only when inspected metadata still matches", () => {
    const expected = {
      containerName: "ci-agent-mr-123-45",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/ci-agent/123-mr-45",
      labels: {
        "ci-agent.kind": "mr",
        "ci-agent.project-id": "123",
        "ci-agent.merge-request-iid": "45",
        "ci-agent.lifecycle-key": "123:45",
        "ci-agent.workspace-path": "/tmp/ci-agent/123-mr-45",
        "ci-agent.runner-image": "runner:latest",
      },
    };

    expect(planPersistentContainerReuse({
      image: "runner:latest",
      state: "exited",
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
      labels: expected.labels,
    }, expected, { containerMismatchPolicy: "recreate" })).toEqual({ action: "start" });
  });

  it("recreates or fails retained containers when inspected metadata mismatches policy", () => {
    const expected = {
      containerName: "ci-agent-mr-123-45",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/ci-agent/123-mr-45",
      labels: {
        "ci-agent.kind": "mr",
        "ci-agent.project-id": "123",
        "ci-agent.merge-request-iid": "45",
        "ci-agent.lifecycle-key": "123:45",
        "ci-agent.workspace-path": "/tmp/ci-agent/123-mr-45",
        "ci-agent.runner-image": "runner:latest",
      },
    };
    const mismatched = {
      image: "old-runner:latest",
      state: "running",
      mounts: [{ source: "/tmp/other-workspace", destination: "/work" }],
      labels: { ...expected.labels, "ci-agent.runner-image": "old-runner:latest" },
    };

    expect(planPersistentContainerReuse(mismatched, expected, { containerMismatchPolicy: "recreate" }))
      .toMatchObject({ action: "recreate", reason: expect.stringContaining("runner image") });
    expect(planPersistentContainerReuse(mismatched, expected, { containerMismatchPolicy: "fail" }))
      .toMatchObject({ action: "fail", reason: expect.stringContaining("runner image") });
  });

  it("detects image, workspace mount, and lifecycle label mismatches independently", () => {
    const expected = expectedRetainedContainer();
    const valid = {
      image: "runner:latest",
      state: "running",
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
      labels: expected.labels,
    };

    expect(planPersistentContainerReuse({ ...valid, image: "old-runner:latest" }, expected, {
      containerMismatchPolicy: "fail",
    })).toMatchObject({ action: "fail", reason: expect.stringContaining("runner image") });
    expect(planPersistentContainerReuse({
      ...valid,
      mounts: [{ source: "/tmp/other-workspace", destination: "/work" }],
    }, expected, { containerMismatchPolicy: "fail" }))
      .toMatchObject({ action: "fail", reason: expect.stringContaining("workspace mount") });
    expect(planPersistentContainerReuse({
      ...valid,
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/other" }],
    }, expected, { containerMismatchPolicy: "fail" }))
      .toMatchObject({ action: "fail", reason: expect.stringContaining("workspace mount") });
    expect(planPersistentContainerReuse({
      ...valid,
      mounts: [
        { source: "/tmp/ci-agent/123-mr-45", destination: "/work" },
        { source: "/old/codex", destination: "/usr/local/bin/codex" },
      ],
    }, {
      ...expected,
      volumeMounts: [{ source: "/new/codex", destination: "/usr/local/bin/codex" }],
    }, { containerMismatchPolicy: "fail" }))
      .toMatchObject({ action: "fail", reason: expect.stringContaining("volume mount") });
    expect(planPersistentContainerReuse({
      ...valid,
      mounts: [
        { source: "/tmp/ci-agent/123-mr-45", destination: "/work" },
        { source: "/old/pnpm-store", destination: "/pnpm-store" },
      ],
    }, {
      ...expected,
      volumeMounts: [{ source: "/opt/fe-agent/pnpm-store", destination: "/pnpm-store", readOnly: false }],
    }, { containerMismatchPolicy: "fail" }))
      .toMatchObject({ action: "fail", reason: expect.stringContaining("volume mount") });
    for (const { key, value } of requiredLabelMismatchCases()) {
      expect(planPersistentContainerReuse({
        ...valid,
        labels: { ...expected.labels, [key]: value },
      }, expected, { containerMismatchPolicy: "fail" }))
        .toMatchObject({ action: "fail", reason: expect.stringContaining("lifecycle label") });
      const labelsWithMissingKey = { ...expected.labels };
      delete labelsWithMissingKey[key as keyof typeof labelsWithMissingKey];
      expect(planPersistentContainerReuse({
        ...valid,
        labels: labelsWithMissingKey,
      }, expected, { containerMismatchPolicy: "fail" }))
        .toMatchObject({ action: "fail", reason: expect.stringContaining("lifecycle label") });
    }
    expect(planPersistentContainerReuse(valid, expected, { containerMismatchPolicy: "recreate" }))
      .toEqual({ action: "reuse" });
  });

  /**
   * #82 P2-4: worker 在 enforce 下给 retained 容器写 ci-agent.credential-id，而
   * reconciliation 的 expected labels 不含该键。标签比对必须是「expected 的子集
   * 方向」，否则 server 重启后的 reconciliation 会把 enforce 建出来的容器全数重建。
   */
  it("tolerates a container label the expected set does not name", () => {
    const expected = expectedRetainedContainer();
    expect(planPersistentContainerReuse({
      image: "runner:latest",
      state: "running",
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
      labels: { ...expected.labels, "ci-agent.credential-id": "cred_1" },
    }, expected, { containerMismatchPolicy: "fail" })).toEqual({ action: "reuse" });
  });

  /**
   * #82 P2-7 评审：启动对账只知道 DEFAULT_AGENT，构造不出容器真实的凭证期望。
   * 凭证轴若参与比对，enforce 下每次重启都会把 worker 收窄建出的在途容器重建成
   * 「四目录全挂」的形态——凭证边界反被这次重建绕开。排除的轴对两侧都不作主张。
   */
  it("ignores destinations the caller cannot form an expectation about", () => {
    const expected = expectedRetainedContainer();
    const narrowedContainer = {
      image: "runner:latest",
      state: "running",
      mounts: [
        { source: "/tmp/ci-agent/123-mr-45", destination: "/work" },
        { source: "/host/credentials/cred_1", destination: "/run/secrets/claude", readOnly: false },
      ],
      labels: { ...expected.labels, "ci-agent.credential-id": "cred_1" },
    };
    const credentialAxis = [
      "/run/secrets/codex-home",
      "/run/secrets/claude",
      "/run/secrets/opencode",
      "/run/secrets/cursor",
    ];

    // 不排除：期望的四条全局目录一条都不在容器上 → 重建。
    expect(planPersistentContainerReuse(narrowedContainer, {
      ...expected,
      volumeMounts: [{ source: "/host/codex-home", destination: "/run/secrets/codex-home", readOnly: false }],
    }, { containerMismatchPolicy: "recreate" }))
      .toMatchObject({ action: "recreate", reason: expect.stringContaining("/run/secrets/codex-home") });

    // 排除后：同一个容器原样复用。
    expect(planPersistentContainerReuse(narrowedContainer, {
      ...expected,
      volumeMounts: [{ source: "/host/codex-home", destination: "/run/secrets/codex-home", readOnly: false }],
      ignoredMountDestinations: credentialAxis,
    }, { containerMismatchPolicy: "recreate" }))
      .toEqual({ action: "reuse" });

    // 排除也覆盖 managed exact-set：容器带着一条凭证目录、期望不含它，同样不判重建。
    expect(planPersistentContainerReuse(narrowedContainer, {
      ...expected,
      volumeMounts: [],
      managedMountDestinations: credentialAxis,
      ignoredMountDestinations: credentialAxis,
    }, { containerMismatchPolicy: "recreate" }))
      .toEqual({ action: "reuse" });

    // 排除只对指定 destination 生效，别的轴照常判定。
    expect(planPersistentContainerReuse(narrowedContainer, {
      ...expected,
      volumeMounts: [{ source: "/opt/fe-agent/legacy-skill-pack", destination: "/app/legacy-skill-pack" }],
      ignoredMountDestinations: credentialAxis,
    }, { containerMismatchPolicy: "recreate" }))
      .toMatchObject({ action: "recreate", reason: expect.stringContaining("/app/legacy-skill-pack") });
  });

  /**
   * a previous review review: the legacy-skill-pack mount is probe-gated per task, so a retained
   * container created while the probe was `available` may carry a mount the
   * current task's expected list dropped (probe flipped to unavailable, e.g.
   * the NFS/FUSE host path wedged). Reusing it would keep the stale bind for
   * the rest of the MR lifecycle; the managed destination must force a
   * recreate. Unmanaged extra mounts stay tolerated.
   */
  it("recreates a retained container whose managed legacy-skill-pack mount is no longer expected", () => {
    const expected = expectedRetainedContainer();
    const withStaleFeSkills = {
      image: "runner:latest",
      state: "running",
      mounts: [
        { source: "/tmp/ci-agent/123-mr-45", destination: "/work" },
        { source: "/opt/fe-agent/legacy-skill-pack", destination: "/app/legacy-skill-pack" },
      ],
      labels: expected.labels,
    };

    // Probe now unavailable: no legacy-skill-pack in volumeMounts, managed destination set.
    expect(planPersistentContainerReuse(withStaleFeSkills, {
      ...expected,
      volumeMounts: [],
      managedMountDestinations: ["/app/legacy-skill-pack"],
    }, { containerMismatchPolicy: "recreate" }))
      .toMatchObject({ action: "recreate", reason: expect.stringContaining("/app/legacy-skill-pack") });

    // Probe still good: same container reuses cleanly.
    expect(planPersistentContainerReuse(withStaleFeSkills, {
      ...expected,
      volumeMounts: [{ source: "/opt/fe-agent/legacy-skill-pack", destination: "/app/legacy-skill-pack" }],
      managedMountDestinations: ["/app/legacy-skill-pack"],
    }, { containerMismatchPolicy: "recreate" }))
      .toEqual({ action: "reuse" });

    // Extra mounts outside the managed set never force a recreate (historical behavior).
    expect(planPersistentContainerReuse(withStaleFeSkills, {
      ...expected,
      volumeMounts: [],
      managedMountDestinations: [],
    }, { containerMismatchPolicy: "recreate" }))
      .toEqual({ action: "reuse" });
  });

  /**
   * a previous review review (round 7): after the legacy skill directory is renamed (e.g.
   * /app/legacy-skill-pack → /srv/legacy-skill-pack), the new expected managed set no longer
   * names the old destination, but the container's own creation-time label
   * still does — the stale mount must still be recognized as managed and
   * force a recreate, not pass as a tolerated extra mount.
   */
  it("recreates when a renamed the legacy skill directory leaves an old managed mount recorded in the label", () => {
    const expected = expectedRetainedContainer();
    const staleAfterRename = {
      image: "runner:latest",
      state: "exited",
      mounts: [
        { source: "/tmp/ci-agent/123-mr-45", destination: "/work" },
        { source: "/opt/fe-agent/legacy-skill-pack", destination: "/app/legacy-skill-pack" },
      ],
      labels: { ...expected.labels, "ci-agent.managed-mounts": "/app/legacy-skill-pack" },
    };

    expect(planPersistentContainerReuse(staleAfterRename, {
      ...expected,
      volumeMounts: [],
      managedMountDestinations: ["/srv/legacy-skill-pack"],
    }, { containerMismatchPolicy: "recreate" }))
      .toMatchObject({ action: "recreate", reason: expect.stringContaining("/app/legacy-skill-pack") });
  });

  it("records managed mount destinations as a creation label", () => {
    const args = buildPersistentContainerArgs({
      containerName: "ci-agent-mr-123-45",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/ci-agent/123-mr-45",
      volumeMounts: [{ source: "/opt/fe-agent/legacy-skill-pack", destination: "/app/legacy-skill-pack" }],
      managedMountDestinations: ["/app/legacy-skill-pack"],
    }).args;

    expect(extractDockerLabelPairs(args)).toContain("ci-agent.managed-mounts=/app/legacy-skill-pack");
  });

  it("detects retained container environment mismatches without leaking values", () => {
    const expected = {
      ...expectedRetainedContainer(),
      env: {
        GITLAB_TOKEN: "new-token",
        GITLAB_FE_PR_TOKEN_NAME: "labmate",
        GITLAB_URL: "https://gitlab.example",
      },
    };
    const inspected = {
      image: "runner:latest",
      state: "running",
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
      labels: expected.labels,
      env: {
        GITLAB_TOKEN: "old-token",
        GITLAB_FE_PR_TOKEN_NAME: "labmate",
        GITLAB_URL: "https://gitlab.example",
      },
    };

    const plan = planPersistentContainerReuse(inspected, expected, { containerMismatchPolicy: "fail" });

    expect(plan).toMatchObject({ action: "fail", reason: "retained container env mismatch: GITLAB_TOKEN" });
    expect(JSON.stringify(plan)).not.toContain("new-token");
    expect(JSON.stringify(plan)).not.toContain("old-token");
  });

  it("detects retained container agent mismatches for RTK initialization", () => {
    const expected = {
      ...expectedRetainedContainer(),
      agent: "codex" as const,
    };
    const inspected = {
      image: "runner:latest",
      state: "running",
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
      labels: expected.labels,
      env: {
        CI_AGENT_RUNNER_AGENT: "claude",
      },
    };

    const plan = planPersistentContainerReuse(inspected, expected, { containerMismatchPolicy: "recreate" });

    expect(plan).toMatchObject({ action: "recreate", reason: "retained container env mismatch: CI_AGENT_RUNNER_AGENT" });
  });

  it("treats legacy /work-only retained containers as mismatched for target-specific workspaces", () => {
    const expected = {
      ...expectedRetainedContainer(),
      workspaceContainerPath: "/work-123-mr-45",
    };

    expect(planPersistentContainerReuse({
      image: "runner:latest",
      state: "running",
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
      labels: expected.labels,
    }, expected, { containerMismatchPolicy: "recreate" }))
      .toMatchObject({ action: "recreate", reason: expect.stringContaining("/work-123-mr-45") });
  });

  it("applies inspect/reuse plans through the Docker client adapter", async () => {
    const expected = expectedRetainedContainer();
    const dockerClient = {
      inspectContainer: vi.fn(async () => ({
        image: "runner:latest",
        state: "exited",
        mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
        labels: expected.labels,
      })),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async () => undefined),
      removeContainer: vi.fn(async () => undefined),
    };

    await ensurePersistentContainerWithClient(dockerClient, expected, { containerMismatchPolicy: "recreate" });

    expect(dockerClient.inspectContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(dockerClient.startContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(dockerClient.removeContainer).not.toHaveBeenCalled();
    expect(dockerClient.createContainer).not.toHaveBeenCalled();
  });

  it("recreates a retained container whose mutable tag now points at a different image ID", async () => {
    // Same tag string ("runner:latest") on both sides — the previous check
    // compared only that and would have reused a container running the old
    // build after a deploy moved the tag.
    const expected = expectedRetainedContainer();
    const inspected = {
      image: "runner:latest",
      imageId: "sha256:old0000000000000000000000000000000000000000000000000000000000000",
      state: "running",
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
      labels: expected.labels,
    };
    expect(planPersistentContainerReuse(inspected, expected, {
      containerMismatchPolicy: "recreate",
      expectedImageId: "sha256:new0000000000000000000000000000000000000000000000000000000000000",
    })).toMatchObject({ action: "recreate", reason: expect.stringContaining("stale runner:latest") });
    // Same ID → still reusable; no ID known → falls back to the tag comparison.
    expect(planPersistentContainerReuse(inspected, expected, {
      containerMismatchPolicy: "recreate",
      expectedImageId: inspected.imageId,
    })).toEqual({ action: "reuse" });
    expect(planPersistentContainerReuse(inspected, expected, { containerMismatchPolicy: "recreate" })).toEqual({ action: "reuse" });

    const dockerClient = {
      inspectContainer: vi.fn(async () => inspected),
      resolveImageId: vi.fn(async () => "sha256:new0000000000000000000000000000000000000000000000000000000000000"),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async () => undefined),
      removeContainer: vi.fn(async () => undefined),
    };
    await ensurePersistentContainerWithClient(dockerClient, expected, { containerMismatchPolicy: "recreate" });
    expect(dockerClient.resolveImageId).toHaveBeenCalledWith("runner:latest");
    expect(dockerClient.removeContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(dockerClient.createContainer).toHaveBeenCalledTimes(1);
  });

  /**
   * 启动对账用 staleImagePolicy: "defer"：每次部署 tag 都变，所有 retained 容器
   * 都「镜像过期」，启动期全量 rm+create 会在 listen 之前卡住 HTTP 数十分钟。
   * 过期容器原样保留（不 start、不删、不建），由下一个任务按默认口径重建。
   */
  for (const state of ["running", "exited"] as const) {
    it(`defers a stale-image ${state} retained container without touching it`, async () => {
      const expected = { ...expectedRetainedContainer(), staleImagePolicy: "defer" as const, onStaleImageDeferred: vi.fn() };
      const dockerClient = {
        inspectContainer: vi.fn(async () => ({
          image: "runner:previous",
          state,
          mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
          labels: { ...expected.labels, "ci-agent.runner-image": "runner:previous" },
        })),
        startContainer: vi.fn(async () => undefined),
        createContainer: vi.fn(async () => undefined),
        removeContainer: vi.fn(async () => undefined),
      };

      await ensurePersistentContainerWithClient(dockerClient, expected, { containerMismatchPolicy: "recreate" });

      expect(expected.onStaleImageDeferred).toHaveBeenCalledWith(expect.stringContaining("runner image mismatch"));
      expect(dockerClient.startContainer).not.toHaveBeenCalled();
      expect(dockerClient.removeContainer).not.toHaveBeenCalled();
      expect(dockerClient.createContainer).not.toHaveBeenCalled();
    });
  }

  it("defers a container whose mutable tag moved to a new image ID, but still recreates other mismatches", async () => {
    const expected = { ...expectedRetainedContainer(), staleImagePolicy: "defer" as const };
    const fresh = {
      image: "runner:latest",
      imageId: "sha256:new0000000000000000000000000000000000000000000000000000000000000",
      state: "running",
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
      labels: expected.labels,
    };
    expect(planPersistentContainerReuse(
      { ...fresh, imageId: "sha256:old0000000000000000000000000000000000000000000000000000000000000" },
      expected,
      { containerMismatchPolicy: "recreate", expectedImageId: fresh.imageId },
    )).toMatchObject({ action: "defer", reason: expect.stringContaining("stale runner:latest") });
    // 镜像一致时 defer 不起作用：其他轴的不一致仍照旧在启动期重建，一致则照旧复用。
    expect(planPersistentContainerReuse(
      { ...fresh, mounts: [{ source: "/tmp/elsewhere", destination: "/work" }] },
      expected,
      { containerMismatchPolicy: "recreate", expectedImageId: fresh.imageId },
    )).toMatchObject({ action: "recreate", reason: expect.stringContaining("workspace mount mismatch") });
    expect(planPersistentContainerReuse({ ...fresh, state: "exited" }, expected, {
      containerMismatchPolicy: "recreate",
      expectedImageId: fresh.imageId,
    })).toEqual({ action: "start" });
    // 容器不存在：照旧新建（不涉及 docker rm，代价小，且让该 MR 的会话能直接 exec）。
    expect(planPersistentContainerReuse(undefined, expected, { containerMismatchPolicy: "recreate" }))
      .toEqual({ action: "create" });
  });

  it("reuses running retained containers through the Docker client adapter without mutation", async () => {
    const expected = expectedRetainedContainer();
    const dockerClient = {
      inspectContainer: vi.fn(async () => ({
        image: "runner:latest",
        state: "running",
        mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
        labels: expected.labels,
      })),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async () => undefined),
      removeContainer: vi.fn(async () => undefined),
    };

    await ensurePersistentContainerWithClient(dockerClient, expected, { containerMismatchPolicy: "recreate" });

    expect(dockerClient.inspectContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(dockerClient.startContainer).not.toHaveBeenCalled();
    expect(dockerClient.removeContainer).not.toHaveBeenCalled();
    expect(dockerClient.createContainer).not.toHaveBeenCalled();
  });

  it("creates retained containers when inspect finds no existing container", async () => {
    const expected = expectedRetainedContainer();
    const dockerClient = {
      inspectContainer: vi.fn(async () => undefined),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async () => undefined),
      removeContainer: vi.fn(async () => undefined),
    };

    await ensurePersistentContainerWithClient(dockerClient, expected, { containerMismatchPolicy: "recreate" });

    expect(dockerClient.inspectContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(dockerClient.createContainer).toHaveBeenCalledWith(expected);
    expect(dockerClient.startContainer).not.toHaveBeenCalled();
    expect(dockerClient.removeContainer).not.toHaveBeenCalled();
  });

  it("recovers retained container create conflicts by re-inspecting matching containers", async () => {
    const expected = expectedRetainedContainer();
    const dockerClient = {
      inspectContainer: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({
          image: "runner:latest",
          state: "running",
          mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
          labels: expected.labels,
        }),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async () => {
        throw new Error("Conflict. The container name is already in use");
      }),
      removeContainer: vi.fn(async () => undefined),
    };

    await ensurePersistentContainerWithClient(dockerClient, expected, { containerMismatchPolicy: "recreate" });

    expect(dockerClient.inspectContainer).toHaveBeenCalledTimes(2);
    expect(dockerClient.createContainer).toHaveBeenCalledTimes(1);
    expect(dockerClient.startContainer).not.toHaveBeenCalled();
    expect(dockerClient.removeContainer).not.toHaveBeenCalled();
  });

  it("removes and recreates mismatched retained containers when policy allows", async () => {
    const expected = expectedRetainedContainer();
    const events: string[] = [];
    const dockerClient = {
      inspectContainer: vi.fn(async () => {
        events.push("inspect");
        return {
          image: "old-runner:latest",
          state: "running",
          mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
          labels: expected.labels,
        };
      }),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async () => {
        events.push("create");
      }),
      removeContainer: vi.fn(async () => {
        events.push("remove");
      }),
    };

    await ensurePersistentContainerWithClient(dockerClient, expected, { containerMismatchPolicy: "recreate" });

    expect(events).toEqual(["inspect", "remove", "create"]);
    expect(dockerClient.removeContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(dockerClient.createContainer).toHaveBeenCalledWith(expected);
    expect(dockerClient.startContainer).not.toHaveBeenCalled();
  });

  it("fails without mutating mismatched retained containers when policy is fail", async () => {
    const expected = expectedRetainedContainer();
    const dockerClient = {
      inspectContainer: vi.fn(async () => ({
        image: "runner:latest",
        state: "running",
        mounts: [{ source: "/tmp/other-workspace", destination: "/work" }],
        labels: expected.labels,
      })),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async () => undefined),
      removeContainer: vi.fn(async () => undefined),
    };

    await expect(
      ensurePersistentContainerWithClient(dockerClient, expected, { containerMismatchPolicy: "fail" }),
    ).rejects.toThrow(/workspace mount/);

    expect(dockerClient.removeContainer).not.toHaveBeenCalled();
    expect(dockerClient.createContainer).not.toHaveBeenCalled();
    expect(dockerClient.startContainer).not.toHaveBeenCalled();
  });

  it("propagates remove failures before recreating mismatched retained containers", async () => {
    const expected = expectedRetainedContainer();
    const dockerClient = {
      inspectContainer: vi.fn(async () => ({
        image: "runner:latest",
        state: "running",
        mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
        labels: { ...expected.labels, "ci-agent.lifecycle-key": "999:1" },
      })),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async () => undefined),
      removeContainer: vi.fn(async () => {
        throw new Error("remove failed");
      }),
    };

    await expect(
      ensurePersistentContainerWithClient(dockerClient, expected, { containerMismatchPolicy: "recreate" }),
    ).rejects.toThrow("remove failed");

    expect(dockerClient.removeContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(dockerClient.createContainer).not.toHaveBeenCalled();
  });

  it("redacts sensitive Docker environment values in command errors", () => {
    const formatted = formatDockerCommandForError([
      "run",
      "-e",
      "GITLAB_TOKEN=glpat-secret-token",
      "-e",
      "GITLAB_URL=https://gitlab.example",
      "-e",
      "PASSWORD=super-secret",
      "runner:latest",
    ]);

    expect(formatted).toContain("GITLAB_TOKEN=<redacted>");
    expect(formatted).toContain("PASSWORD=<redacted>");
    expect(formatted).toContain("GITLAB_URL=https://gitlab.example");
    expect(formatted).not.toContain("glpat-secret-token");
    expect(formatted).not.toContain("super-secret");
  });

  /**
   * The key-name pass only sees `NAME=value`. The same token also appears in
   * the preflight shell fragment, welded into a clone URL — where no name-based
   * rule can find it, and where it would otherwise be printed in the clear
   * every time a docker command failed.
   */
  it("redacts the token value everywhere it appears, not just in its own -e assignment", () => {
    const token = "glpat-AbCdEf1234567890xyz";
    const formatted = formatDockerCommandForError([
      "run",
      "-e",
      `GITLAB_TOKEN=${token}`,
      "runner:latest",
      "sh",
      "-lc",
      `git clone https://oauth2:${token}@gitlab.example/g/p.git && glab auth login --token ${token}`,
    ]);

    expect(formatted).toContain("GITLAB_TOKEN=<redacted>");
    expect(formatted).not.toContain(token);
    expect(formatted).toContain("git clone https://oauth2:[REDACTED]@gitlab.example/g/p.git");
  });

  it("does not let an ordinary env value redact matching words elsewhere in the command", () => {
    const formatted = formatDockerCommandForError([
      "run",
      "-e",
      "NODE_ENV=production",
      "runner:latest",
      "sh",
      "-lc",
      "echo building for production",
    ]);

    // NODE_ENV is not a sensitive name, so its value must not become a needle.
    expect(formatted).toContain("NODE_ENV=production");
    expect(formatted).toContain("echo building for production");
  });

  // #82 P2-7：凭证轴的复用判定。历史容器没有 ci-agent.credential-id 标签，
  // 切 enforce 之前绝不能因为「缺标签」被重建。
  it("never recreates a label-less retained container while the credential label is not expected", () => {
    const expected = expectedRetainedContainer();
    const inspected = {
      image: "runner:latest",
      state: "running",
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
      labels: expected.labels,
    };
    expect(planPersistentContainerReuse(inspected, expected, { containerMismatchPolicy: "recreate" }))
      .toEqual({ action: "reuse" });
    // enforce → legacy 回滚：容器多带的键不参与比对。
    expect(planPersistentContainerReuse(
      { ...inspected, labels: { ...expected.labels, "ci-agent.credential-id": "cred-1" } },
      expected,
      { containerMismatchPolicy: "recreate" },
    )).toEqual({ action: "reuse" });
  });

  it("recreates when the expected credential label is missing or different on the container", () => {
    const expected = {
      ...expectedRetainedContainer(),
      labels: { ...expectedRetainedContainer().labels, "ci-agent.credential-id": "cred-1" },
    };
    const inspected = {
      image: "runner:latest",
      state: "running",
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work" }],
      labels: expectedRetainedContainer().labels,
    };
    expect(planPersistentContainerReuse(inspected, expected, { containerMismatchPolicy: "recreate" }))
      .toMatchObject({ action: "recreate", reason: "retained container lifecycle label mismatch: ci-agent.credential-id" });
    expect(planPersistentContainerReuse(
      { ...inspected, labels: { ...inspected.labels, "ci-agent.credential-id": "cred-2" } },
      expected,
      { containerMismatchPolicy: "recreate" },
    )).toMatchObject({ action: "recreate", reason: "retained container lifecycle label mismatch: ci-agent.credential-id" });
  });

  it("recreates on the credential mount source before the managed-set rule fires", () => {
    // enforce 期望只挂一条凭证目录，旧容器还挂着三条全局目录。另两条从未被登记
    // 为 managed，因此判据必须是「期望挂载必须同源」。
    const expected = {
      ...expectedRetainedContainer(),
      volumeMounts: [{ source: "/credentials/cred-1", destination: "/run/secrets/claude", readOnly: false }],
      managedMountDestinations: ["/run/secrets/claude"],
    };
    const inspected = {
      image: "runner:latest",
      state: "running",
      mounts: [
        { source: "/tmp/ci-agent/123-mr-45", destination: "/work" },
        { source: "/opt/fe-agent/secrets/codex-home", destination: "/run/secrets/codex-home", readOnly: false },
        { source: "/opt/fe-agent/secrets/claude", destination: "/run/secrets/claude", readOnly: false },
        { source: "/opt/fe-agent/secrets/opencode", destination: "/run/secrets/opencode", readOnly: false },
      ],
      labels: expected.labels,
    };
    expect(planPersistentContainerReuse(inspected, expected, { containerMismatchPolicy: "recreate" }))
      .toMatchObject({
        action: "recreate",
        reason: "retained container volume mount mismatch: expected /credentials/cred-1:/run/secrets/claude",
      });
    // 同源就复用：另两条未登记的全局挂载不该触发 managed exact-set。
    expect(planPersistentContainerReuse(
      {
        ...inspected,
        mounts: inspected.mounts.map((mount) => mount.destination === "/run/secrets/claude"
          ? { ...mount, source: "/credentials/cred-1" }
          : mount),
      },
      expected,
      { containerMismatchPolicy: "recreate" },
    )).toEqual({ action: "reuse" });
  });
});

function expectedRetainedContainer() {
  return {
    containerName: "ci-agent-mr-123-45",
    runnerImage: "runner:latest",
    workspaceHostPath: "/tmp/ci-agent/123-mr-45",
    labels: {
      "ci-agent.kind": "mr",
      "ci-agent.project-id": "123",
      "ci-agent.merge-request-iid": "45",
      "ci-agent.lifecycle-key": "123:45",
      "ci-agent.workspace-path": "/tmp/ci-agent/123-mr-45",
      "ci-agent.runner-image": "runner:latest",
    },
  };
}

function extractDockerLabelPairs(args: string[]): string[] {
  const labels: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "--label") {
      continue;
    }
    const value = args[index + 1];
    if (!value) {
      throw new Error("Docker label flag is missing a value");
    }
    labels.push(value);
  }
  return labels;
}

function requiredLabelMismatchCases(): Array<{ key: keyof ReturnType<typeof expectedRetainedContainer>["labels"]; value: string }> {
  return [
    { key: "ci-agent.kind", value: "issue" },
    { key: "ci-agent.project-id", value: "999" },
    { key: "ci-agent.merge-request-iid", value: "99" },
    { key: "ci-agent.lifecycle-key", value: "999:99" },
    { key: "ci-agent.workspace-path", value: "/tmp/other-workspace" },
    { key: "ci-agent.runner-image", value: "old-runner:latest" },
  ];
}
