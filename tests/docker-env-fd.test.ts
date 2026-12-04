import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildDockerExecArgs, buildPersistentContainerArgs, spawnDocker, type DockerInvocation } from "../packages/runner/src/index.ts";

/**
 * REAL spawn, no mocks: the regression !377 shipped could not be seen by any
 * test that mocks `spawn`. `--env-file /dev/fd/3` was paired with Node's
 * `stdio: "pipe"`, which is a UNIX socketpair; docker reads the env file with a
 * plain open() of that path, and Linux refuses to reopen a socket through
 * /proc/self/fd ("open /dev/fd/3: no such device or address"). Every task then
 * failed to create its container.
 *
 * The fake `docker` below reads the env file exactly the way docker does — by
 * opening the PATH it was given, not by reading an inherited descriptor — and
 * prints what it got. It also resolves bare `-e KEY` flags from its own
 * environment, as docker does.
 */
const FAKE_DOCKER = `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    --env-file)
      shift
      cat "$1" || { echo "cannot open env file $1" >&2; exit 97; }
      ;;
    -e)
      shift
      printf 'PASSTHROUGH %s=' "$1"
      printenv "$1" || { echo "unset $1" >&2; exit 98; }
      ;;
  esac
  shift
done
`;

const SENTINEL = "glpat-SENTINEL-real-spawn-0123456789";

let binDir: string;
let scratchTmp: string;
let savedPath: string | undefined;
let savedTmpdir: string | undefined;

beforeEach(async () => {
  binDir = await mkdtemp(path.join(tmpdir(), "fake-docker-bin-"));
  scratchTmp = await mkdtemp(path.join(tmpdir(), "docker-env-tmp-"));
  await writeFile(path.join(binDir, "docker"), FAKE_DOCKER);
  await chmod(path.join(binDir, "docker"), 0o755);
  savedPath = process.env.PATH;
  savedTmpdir = process.env.TMPDIR;
  process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;
  // os.tmpdir() reads TMPDIR on every call, so the env file lands here and
  // the test can see whether anything is left behind.
  process.env.TMPDIR = scratchTmp;
});

afterEach(async () => {
  process.env.PATH = savedPath;
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  await rm(binDir, { recursive: true, force: true });
  await rm(scratchTmp, { recursive: true, force: true });
});

function run(invocation: DockerInvocation, stdin: "pipe" | "ignore") {
  let child;
  if (stdin === "pipe") {
    const piped = spawnDocker(invocation, "pipe");
    // The fake never reads stdin; a write racing its exit must not crash the test.
    piped.stdin.on("error", () => undefined);
    piped.stdin.end("prompt");
    child = piped;
  } else {
    child = spawnDocker(invocation, "ignore");
  }
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk: Buffer) => (stderr += String(chunk)));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("docker receives its env file through a path it can open (real spawn)", () => {
  it("docker exec with stdin ignored (auth / model probes)", async () => {
    const invocation = buildDockerExecArgs({
      containerName: "ci-agent-mr-1-2",
      env: { GITLAB_TOKEN: SENTINEL, TRICKY: "a#b = 'c' \"d\"" },
      command: ["true"],
    });
    const result = await run(invocation, "ignore");
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(invocation.envFile);
    expect(invocation.args.join(" ")).not.toContain(SENTINEL);
  });

  it("docker run -d with stdin piped (retained container creation, prompts)", async () => {
    const invocation = buildPersistentContainerArgs({
      containerName: "ci-agent-mr-1-2",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/w",
      agent: "codex",
      env: { GITLAB_TOKEN: SENTINEL },
    });
    const result = await run(invocation, "pipe");
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`GITLAB_TOKEN=${SENTINEL}\nCI_AGENT_RUNNER_AGENT=codex\n`);
  });

  it("leaves no env file behind: the name is gone before docker even starts", async () => {
    const invocation = buildDockerExecArgs({ containerName: "c", env: { GITLAB_TOKEN: SENTINEL }, command: ["true"] });
    const pending = run(invocation, "ignore");
    // spawnDocker has returned by now; the file must already be unlinked.
    expect(await readdir(scratchTmp)).toEqual([]);
    const result = await pending;
    expect(result.stdout).toBe(`GITLAB_TOKEN=${SENTINEL}\n`);
    expect(await readdir(scratchTmp)).toEqual([]);
  });

  it("resolves a rerouted multi-line value from docker's own environment", async () => {
    const multiline = `line one\n${SENTINEL}`;
    const invocation = buildDockerExecArgs({ containerName: "c", env: { PLAIN: "x", INTEGRATION_NOTE: multiline }, command: ["true"] });
    const result = await run(invocation, "ignore");
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`PLAIN=x\nPASSTHROUGH INTEGRATION_NOTE=${multiline}\n`);
    expect(invocation.args.join(" ")).not.toContain(SENTINEL);
  });
});
