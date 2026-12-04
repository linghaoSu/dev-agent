import { describe, expect, it } from "vitest";

import { buildContainerName, buildDockerExecArgs, buildPersistentContainerArgs } from "../packages/runner/src/index.ts";

describe("agent container lifecycle helpers", () => {
  it("builds stable safe container names for merge request lifecycles", () => {
    expect(buildContainerName("mr", 123, 45)).toBe("ci-agent-mr-123-45");
  });

  it("keeps merge request containers running with a mounted workspace", () => {
    expect(
      buildPersistentContainerArgs({
        containerName: "ci-agent-mr-123-45",
        runnerImage: "runner:latest",
        workspaceHostPath: "/tmp/workspace",
        env: { GITLAB_TOKEN: "token" },
      }).args,
    ).toEqual([
      "run",
      "-d",
      "--name",
      "ci-agent-mr-123-45",
      "-v",
      "/tmp/workspace:/work",
      "--env-file",
      "/dev/fd/3",
      "runner:latest",
      "sleep",
      "infinity",
    ]);
  });

  it("keeps merge request containers running with a target-specific workspace mount", () => {
    const options = {
      containerName: "ci-agent-mr-123-45",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/workspace",
      workspaceContainerPath: "/work-123-mr-45",
      env: { GITLAB_TOKEN: "token" },
    };

    // The env travels on fd 3 (see runner.test.ts), never as `-e KEY=VALUE` argv.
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

  it("executes agent commands inside the retained container", () => {
    expect(
      buildDockerExecArgs({
        containerName: "ci-agent-mr-123-45",
        env: { BROWSER_TASK_ARTIFACT_DIR: "/artifacts/task-1" },
        command: ["codex", "--yolo", "exec", "--json", "-C", "/work", "-"],
      }),
    ).toEqual({ args: [
      "exec",
      "-i",
      "--env-file",
      "/dev/fd/3",
      "ci-agent-mr-123-45",
      "codex",
      "--yolo",
      "exec",
      "--json",
      "-C",
      "/work",
      "-",
    ], envFile: "BROWSER_TASK_ARTIFACT_DIR=/artifacts/task-1\n" });
  });
});
