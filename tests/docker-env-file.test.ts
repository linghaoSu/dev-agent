import { describe, expect, it } from "vitest";

import {
  buildAuthCheckArgs,
  buildDockerExecArgs,
  buildInteractiveLoginArgs,
  buildPersistentContainerArgs,
  dockerEnvironment,
  planPersistentContainerReuse,
  type DockerInvocation,
} from "../packages/runner/src/index.ts";

/**
 * The container environment must never be in docker's argv: every user on the
 * host can read a process's argv from the process list for as long as the
 * docker client runs (the whole task). Each builder is checked with a sentinel
 * token in the env; it may appear in the env file or in docker's own
 * environment, never in `args`.
 */
const SENTINEL = "glpat-SENTINEL-do-not-leak-0123456789";
const env = {
  GITLAB_TOKEN: SENTINEL,
  GITLAB_FE_PR_TOKEN: `${SENTINEL}-bot`,
  CI_AGENT_GIT_CREDENTIAL_GRANT: `${SENTINEL}-grant`,
  OPENAI_API_KEY: `${SENTINEL}-key`,
  GITLAB_URL: "https://gitlab.example",
};

function thrownMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected a throw");
}

function expectNoValueInArgs(invocation: DockerInvocation) {
  expect(invocation.args.join(" ")).not.toContain(SENTINEL);
  // No `-e KEY=VALUE` at all, sensitive-looking or not.
  invocation.args.forEach((arg, index) => {
    if (invocation.args[index - 1] === "-e") expect(arg).not.toContain("=");
  });
}

function expectEnvFileCarries(invocation: DockerInvocation, entries: Record<string, string>) {
  expect(invocation.args).toContain("--env-file");
  expect(invocation.args[invocation.args.indexOf("--env-file") + 1]).toBe("/dev/fd/3");
  const lines = invocation.envFile!.split("\n");
  for (const [key, value] of Object.entries(entries)) expect(lines).toContain(`${key}=${value}`);
}

describe("docker argv never carries container env values", () => {
  it("docker exec (probes, retained-container runs, interactive exec)", () => {
    const invocation = buildDockerExecArgs({ containerName: "ci-agent-mr-1-2", env, command: ["sh", "-lc", "true"] });
    expectNoValueInArgs(invocation);
    expectEnvFileCarries(invocation, env);
    // The flag goes before the container name, where docker exec reads options.
    expect(invocation.args.indexOf("--env-file")).toBeLessThan(invocation.args.indexOf("ci-agent-mr-1-2"));
  });

  it("docker exec without env passes no env file", () => {
    const invocation = buildDockerExecArgs({ containerName: "ci-agent-mr-1-2", command: ["true"] });
    expect(invocation).toEqual({ args: ["exec", "-i", "ci-agent-mr-1-2", "true"] });
  });

  it("docker run -d for retained containers", () => {
    const invocation = buildPersistentContainerArgs({
      containerName: "ci-agent-mr-1-2",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/w",
      agent: "codex",
      env,
    });
    expectNoValueInArgs(invocation);
    expectEnvFileCarries(invocation, { ...env, CI_AGENT_RUNNER_AGENT: "codex" });
    expect(invocation.args.indexOf("--env-file")).toBeLessThan(invocation.args.indexOf("runner:latest"));
  });

  it("interactive login containers", () => {
    const invocation = buildInteractiveLoginArgs({
      containerName: "ci-agent-login-1",
      agent: "codex",
      runnerImage: "runner:latest",
      command: ["codex", "login"],
      env,
      labels: {},
    });
    expectNoValueInArgs(invocation);
    expectEnvFileCarries(invocation, env);
  });

  it("auth checks, with and without a workspace", () => {
    for (const workspaceHostPath of ["/tmp/w", undefined]) {
      const invocation = buildAuthCheckArgs({ taskId: "t1", agent: "codex", runnerImage: "runner:latest", workspaceHostPath, env });
      expectNoValueInArgs(invocation);
      expectEnvFileCarries(invocation, env);
    }
  });
});

describe("dockerEnvironment", () => {
  it("writes values verbatim: docker's env file has no quoting, escaping or inline comments", () => {
    const values = {
      HASH: "a#b # not a comment",
      QUOTES: `"double" 'single'`,
      EQUALS: "k=v=w",
      SPACES: "  padded  ",
      DOLLAR: "$HOME ${PATH} `cmd`",
      BACKSLASH: "C:\\path\\n",
      UNICODE: "中文 ✓",
      EMPTY: "",
    };
    const result = dockerEnvironment(Object.entries(values));
    expect(result).toEqual({
      flags: ["--env-file", "/dev/fd/3"],
      envFile: `${Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n")}\n`,
    });
  });

  it("keeps the last value of a repeated key, as a later -e did", () => {
    expect(dockerEnvironment([["A", "1"], ["B", "2"], ["A", "3"]]).envFile).toBe("B=2\nA=3\n");
  });

  it("returns nothing for an empty environment", () => {
    expect(dockerEnvironment([])).toEqual({ flags: [] });
  });

  /**
   * An env file holds one value per line, so a multi-line value (an operator's
   * INTEGRATION_PARAMS can be one) is not truncated or refused: it goes through
   * docker's own environment, named by a bare `-e KEY`.
   */
  it("routes a multi-line value through docker's own environment, never argv", () => {
    const multiline = `-----BEGIN-----\n${SENTINEL}\r\n-----END-----`;
    const result = dockerEnvironment([["PLAIN", "x"], ["CERT_BUNDLE", multiline]]);
    expect(result.flags).toEqual(["--env-file", "/dev/fd/3", "-e", "CERT_BUNDLE"]);
    expect(result.envFile).toBe("PLAIN=x\n");
    expect(result.env).toEqual({ CERT_BUNDLE: multiline });
    expect(result.flags.join(" ")).not.toContain(SENTINEL);
  });

  it("routes a value past docker's 64 KiB env-file line limit the same way", () => {
    const large = "x".repeat(64 * 1024);
    const result = dockerEnvironment([["OPENCODE_CONFIG_CONTENT", large]]);
    expect(result).toEqual({ flags: ["-e", "OPENCODE_CONFIG_CONTENT"], env: { OPENCODE_CONFIG_CONTENT: large } });
    // Just under the limit still fits the file.
    const fits = "x".repeat(64 * 1024 - 1 - "K=".length);
    expect(dockerEnvironment([["K", fits]]).envFile).toBe(`K=${fits}\n`);
  });

  it("routes names the env file would misread (whitespace, leading #) the same way", () => {
    expect(dockerEnvironment([["#HASHED", "v"], ["A B", "w"]])).toEqual({
      flags: ["-e", "#HASHED", "-e", "A B"],
      env: { "#HASHED": "v", "A B": "w" },
    });
  });

  it("refuses to reroute a name that would reconfigure the docker client, naming only the key", () => {
    for (const key of ["DOCKER_HOST", "docker_config", "HTTPS_PROXY", "no_proxy", "LD_PRELOAD", "PATH"]) {
      const message = thrownMessage(() => dockerEnvironment([[key, `${SENTINEL}\nline`]]));
      expect(message).toContain(key);
      expect(message).not.toContain(SENTINEL);
    }
    // The same names with single-line values go in the env file as before.
    expect(dockerEnvironment([["HTTPS_PROXY", "http://proxy:3128"]]).envFile).toBe("HTTPS_PROXY=http://proxy:3128\n");
  });

  it("refuses what neither route can carry, without echoing the value", () => {
    const nul = thrownMessage(() => dockerEnvironment([["K", `${SENTINEL}\0`]]));
    expect(nul).toContain("K cannot be passed to Docker: its value contains NUL");
    expect(nul).not.toContain(SENTINEL);
    const equals = thrownMessage(() => dockerEnvironment([["A=B", SENTINEL]]));
    expect(equals).toContain('name "A=B"');
    expect(equals).not.toContain(SENTINEL);
    expect(thrownMessage(() => dockerEnvironment([["", SENTINEL]]))).toContain('name ""');
  });
});

describe("retained container reuse with env passed by file", () => {
  /**
   * `docker run --env-file` stores each line in Config.Env exactly as `-e` did,
   * so a container created this way — or by the old `-e` flags — still matches
   * and is reused rather than recreated on every task.
   */
  it("reuses a container whose inspected Env is what the env file wrote", () => {
    const expected = {
      containerName: "ci-agent-mr-123-45",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/ci-agent/123-mr-45",
      agent: "codex" as const,
      env: { ...env, TRICKY: "a#b = 'c' \"d\"" },
      labels: { "ci-agent.kind": "mr" },
    };
    const { envFile } = buildPersistentContainerArgs(expected);
    const inspectedEnv = Object.fromEntries(envFile!.trimEnd().split("\n").map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), line.slice(separator + 1)];
    }));
    const plan = planPersistentContainerReuse({
      image: "runner:latest",
      state: "running",
      mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work", readOnly: false }],
      labels: expected.labels,
      env: { PATH: "/usr/bin", ...inspectedEnv },
    }, expected, { containerMismatchPolicy: "fail" });
    expect(plan).toEqual({ action: "reuse" });
  });
});
