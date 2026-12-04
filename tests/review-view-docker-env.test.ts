import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async () => {
  const { readFileSync } = await import("node:fs");
  return {
    // fd 3 is an open, already-unlinked env FILE (a pipe cannot be reopened by
    // path, see tests/docker-env-fd.test.ts). Hand its content to the fake's
    // envInput.end() as it is spawned, so assertions read the env file the same
    // way whichever transport carries it.
    spawn: (...args: unknown[]) => {
      const child = spawnMock(...args);
      const fd = (args[2] as { stdio?: unknown[] } | undefined)?.stdio?.[3];
      if (typeof fd === "number") child?.envInput?.end(readFileSync(fd, "utf8"));
      return child;
    },
  };
});

import { dockerContainerRunner, dockerSessionProcess } from "../apps/server/src/container-exec/docker.ts";

/**
 * The review-view Go tool containers take their env from operator config
 * (GOPROXY may carry userinfo). Like the runner's own docker calls, the values
 * must travel on fd 3, never in docker's argv, which every host user can read
 * from the process list.
 */
const SENTINEL = "SENTINEL-goproxy-password-0123456789";
const env = {
  PATH: "/usr/local/go/bin:/usr/bin",
  GOPROXY: `https://user:${SENTINEL}@goproxy.example,direct`,
  GOFLAGS: "-modcacherw",
};
const expectedEnvFile = `PATH=/usr/local/go/bin:/usr/bin\nGOPROXY=https://user:${SENTINEL}@goproxy.example,direct\nGOFLAGS=-modcacherw\n`;

function createChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
    stdio: unknown[];
    envInput: { end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  child.envInput = { end: vi.fn(), on: vi.fn() };
  child.stdio = [child.stdin, child.stdout, child.stderr, child.envInput];
  return child;
}

function lastSpawn() {
  return spawnMock.mock.calls.at(-1)! as [string, string[], { stdio: unknown[]; env?: Record<string, string> }];
}

describe("review-view docker containers keep env values out of argv", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it("hover / code-index tool runs (docker run --rm)", async () => {
    const child = createChild();
    spawnMock.mockReturnValueOnce(child);
    const result = dockerContainerRunner({
      name: "hover-1",
      image: "runner:latest",
      command: ["/usr/local/go/bin/go", "version"],
      mounts: [{ source: "/cache", destination: "/cache" }],
      env,
      network: "none",
      workdir: "/src",
      timeoutMs: 10_000,
    });
    child.stdout.end("go1.27\n");
    // Let the stream deliver its data before the process reports close.
    await new Promise((resolve) => setImmediate(resolve));
    child.emit("close", 0);
    await expect(result).resolves.toMatchObject({ exitCode: 0, stdout: "go1.27\n" });

    const [command, args, options] = lastSpawn();
    expect(command).toBe("docker");
    expect(args.join(" ")).not.toContain(SENTINEL);
    expect(args).not.toContain("-e");
    // Every other flag is where it was; the env flag sits where the `-e` flags did.
    expect(args).toEqual([
      "run", "--rm", "--name", "hover-1", "--label", "io.dev-agent.review-view-hover=1",
      "--network", "none",
      "-v", "/cache:/cache:ro",
      "--env-file", "/dev/fd/3",
      "-w", "/src",
      "--entrypoint", "/usr/local/go/bin/go", "runner:latest", "version",
    ]);
    expect(options.stdio).toEqual(["ignore", "pipe", "pipe", expect.any(Number)]);
    expect(options.env).toBeUndefined();
    // Same variables, same values, same order as the old `-e` flags.
    expect(child.envInput.end).toHaveBeenCalledWith(expectedEnvFile);
  });

  it("hover tool runs without env pass no env file", async () => {
    const child = createChild();
    spawnMock.mockReturnValueOnce(child);
    const result = dockerContainerRunner({ name: "hover-2", image: "runner:latest", command: ["true"], mounts: [], timeoutMs: 10_000 });
    child.emit("close", 0);
    await expect(result).resolves.toMatchObject({ exitCode: 0 });
    const [, args, options] = lastSpawn();
    expect(args).not.toContain("--env-file");
    expect(options.stdio).toEqual(["ignore", "pipe", "pipe"]);
  });

  it("reports a value docker cannot be handed as a failed run, without spawning or echoing it", async () => {
    const result = await dockerContainerRunner({
      name: "hover-3",
      image: "runner:latest",
      command: ["true"],
      mounts: [],
      env: { GOPROXY: `${SENTINEL}\0` },
      timeoutMs: 10_000,
    });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ exitCode: null, timedOut: false });
    expect(result.stderr).toContain("GOPROXY");
    expect(result.stderr).not.toContain(SENTINEL);
  });

  it("on-demand lookup sessions (docker run -i)", () => {
    const child = createChild();
    spawnMock.mockReturnValueOnce(child);
    dockerSessionProcess("runner:latest", "owner1")({
      name: "ci-agent-lookup-1",
      memoryMb: 512,
      checkout: "/src",
      cacheRoot: "/cache",
      command: ["/usr/local/go/bin/gopls", "serve"],
      mounts: [{ source: "/src", destination: "/src" }],
      env,
      scratch: "/tmp/scratch",
    });

    const [command, args, options] = lastSpawn();
    expect(command).toBe("docker");
    expect(args.join(" ")).not.toContain(SENTINEL);
    expect(args).not.toContain("-e");
    expect(args).toEqual([
      "run", "-i", "--name", "ci-agent-lookup-1",
      "--label", "io.dev-agent.review-view-lookup=1",
      "--label", "io.dev-agent.review-view-lookup.owner=owner1",
      "--network", "none", "--memory", "512m",
      "-v", "/src:/src:ro",
      "--env-file", "/dev/fd/3",
      "--entrypoint", "/usr/local/go/bin/gopls", "runner:latest", "serve",
    ]);
    expect(options.stdio).toEqual(["pipe", "pipe", "pipe", expect.any(Number)]);
    expect(child.envInput.end).toHaveBeenCalledWith(expectedEnvFile);
  });
});
