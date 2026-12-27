/**
 * 容器执行端口的 docker 实现（consolidation-plan-2026-11 §2.3，阶段一 1.2 M3），属于内核。
 * 从 review-view-hover-cache.ts（现 modules/review-view/hover-cache.ts；一次性容器：dockerContainerRunner、killableContainerRunner）
 * 与 review-view-lookup.ts（现 modules/review-view/lookup.ts；会话容器：dockerSessionProcess、processOf、会话容器清理）原样搬来，行为不变；
 * 容器标签的取值沿用原来的（review-view-hover / review-view-lookup），改名会让已在运行的部署清不掉旧容器。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

import { dockerEnvironment, spawnDocker } from "@ci-agent/runner";

import { collectProcess } from "./child-process.ts";
import type {
  ContainerExecutionPort,
  ContainerMount,
  ContainerRunner,
  SessionContainerSpec,
  SessionExit,
  SessionProcess,
} from "../ports/container-exec.ts";

/** 一次性容器带的标签。 */
const RUN_LABEL = "io.dev-agent.review-view-hover";
/** 会话容器带的标签；`.owner` 子标签区分同一 docker 主机上的不同部署。 */
export const SESSION_LABEL = "io.dev-agent.review-view-lookup";

/** 会话进程退出时保留（并写日志）的 stderr 尾部长度。 */
export const STDERR_TAIL_CHARS = 4_000;

/** `docker run --rm`, killed by name when it outlives `timeoutMs`. Bypasses the image entrypoint. */
export const dockerContainerRunner: ContainerRunner = (run) => {
  const args = ["run", "--rm", "--name", run.name, "--label", `${RUN_LABEL}=1`];
  if (run.network) args.push("--network", run.network);
  for (const mount of run.mounts) args.push("-v", `${mount.source}:${mount.destination}${mount.readOnly === false ? "" : ":ro"}`);
  // Values go on fd 3 (or docker's own environment), never argv: any host
  // user can read argv from the process list, and GOPROXY may carry userinfo.
  let environment: Omit<ReturnType<typeof dockerEnvironment>, "flags">;
  try {
    const { flags, ...delivery } = dockerEnvironment(Object.entries(run.env ?? {}));
    args.push(...flags);
    environment = delivery;
  } catch (error) {
    // A value docker cannot be handed: reported as a failed run, like a spawn error.
    return Promise.resolve({ exitCode: null, stdout: "", stderr: String((error as Error).message), timedOut: false });
  }
  if (run.workdir) args.push("-w", run.workdir);
  const [entrypoint, ...rest] = run.command;
  args.push("--entrypoint", entrypoint!, run.image, ...rest);
  return collectProcess(spawnDocker({ args, ...environment }, "ignore"), run.timeoutMs, () => {
    spawn("docker", ["kill", run.name], { stdio: "ignore" }).on("error", () => undefined);
  }, run.onStdout);
};

/**
 * review-view-design §18.8.5: a `ContainerRunner` whose running containers `kill()` stops — the
 * hover task's cancellation (console cancel, head change) — on top of `base`.
 */
export function killableContainerRunner(base: ContainerRunner): { run: ContainerRunner; kill: () => void } {
  const running = new Set<string>();
  let killed = false;
  const stop = (name: string) => spawn("docker", ["kill", name], { stdio: "ignore" }).on("error", () => undefined);
  return {
    run: async (run) => {
      if (killed) return { exitCode: null, stdout: "", stderr: "cancelled", timedOut: true };
      running.add(run.name);
      try {
        return await base(run);
      } finally {
        running.delete(run.name);
      }
    },
    kill: () => {
      killed = true;
      for (const name of running) stop(name);
    },
  };
}

/** 会话容器的启动参数，镜像与部署标识由调用方（dockerSessionProcess）补上。 */
export interface SessionStart {
  name: string;
  memoryMb: number;
  command: string[];
  mounts: ContainerMount[];
  env?: Record<string, string>;
}

/**
 * `docker run -i` with stdin / stdout piped and stderr kept (its tail); killed by name. Not `--rm`: once
 * the client exits the container is inspected (exit code, `State.OOMKilled`) and only then removed.
 */
export function dockerSessionProcess(image: string, owner: string): <Spec extends SessionStart>(spec: Spec) => SessionProcess {
  return (spec) => {
    const args = ["run", "-i", "--name", spec.name, "--label", `${SESSION_LABEL}=1`, "--label", `${SESSION_LABEL}.owner=${owner}`, "--network", "none", "--memory", `${spec.memoryMb}m`];
    for (const mount of spec.mounts) args.push("-v", `${mount.source}:${mount.destination}${mount.readOnly === false ? "" : ":ro"}`);
    // Values go on fd 3 (or docker's own environment), never argv: any host
    // user can read argv from the process list, and GOPROXY may carry userinfo.
    const { flags, ...environment } = dockerEnvironment(Object.entries(spec.env ?? {}));
    args.push(...flags);
    const [entrypoint, ...rest] = spec.command;
    args.push("--entrypoint", entrypoint!, image, ...rest);
    const child = spawnDocker({ args, ...environment }, "pipe");
    return processOf(
      child,
      () => {
        spawn("docker", ["kill", spec.name], { stdio: "ignore" }).on("error", () => undefined);
      },
      async (exit) => {
        const state = await inspectContainer(spec.name);
        spawn("docker", ["rm", "-f", spec.name], { stdio: "ignore" }).on("error", () => undefined);
        return state ? { ...exit, code: state.exitCode, oomKilled: state.oomKilled } : exit;
      },
    );
  };
}

/** A container's `State.ExitCode` and `State.OOMKilled`; undefined when it cannot be read. */
function inspectContainer(name: string): Promise<{ exitCode: number; oomKilled: boolean } | undefined> {
  return new Promise((resolve) => {
    const inspect = spawn("docker", ["inspect", "-f", "{{.State.ExitCode}} {{.State.OOMKilled}}", name], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    inspect.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    inspect.on("error", () => resolve(undefined));
    inspect.on("exit", (code) => {
      const match = /^(-?\d+) (true|false)$/.exec(out.trim());
      resolve(code === 0 && match ? { exitCode: Number(match[1]), oomKilled: match[2] === "true" } : undefined);
    });
  });
}

/**
 * A local process as a session (tests, and the docker client above). Its stderr, when piped, is kept
 * (the last `STDERR_TAIL_CHARS`); `inspect` may complete what is known of the exit before listeners hear it.
 */
export function processOf(child: ChildProcess, kill?: () => void, inspect?: (exit: SessionExit) => Promise<SessionExit>): SessionProcess {
  const lines = createInterface({ input: child.stdout! });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
  });
  const listeners: Array<(exit?: SessionExit) => void> = [];
  let ended: Promise<SessionExit> | undefined;
  const end = (exit: SessionExit) => {
    // Once: `error` (never started) and `exit` may both come.
    ended ??= (async () => {
      // The stderr pipe may still hold the last lines when `exit` comes.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const known: SessionExit = { ...exit, ...(stderr ? { stderr } : {}) };
      return inspect ? inspect(known).catch(() => known) : known;
    })();
    void ended.then((final) => listeners.forEach((listener) => listener(final)));
  };
  child.on("exit", (code, signal) => end({ code, signal }));
  child.on("error", (error) => end({ code: null, stderr: error.message }));
  return {
    write: (line) => {
      child.stdin?.write(line);
    },
    onLine: (listener) => {
      lines.on("line", listener);
    },
    onExit: (listener) => {
      listeners.push(listener);
    },
    kill: () => {
      kill?.();
      child.kill();
    },
  };
}

/**
 * 删掉本部署（owner）上次留下的会话容器，不碰同一 docker 主机上其他部署的。
 * 从 review-view-lookup.ts（现 modules/review-view/lookup.ts）的 cleanupLookupLeftovers 拆出的 docker 部分；scratch 目录仍由调用方清。
 */
export function sweepSessionContainers(owner: string, log?: (message: string) => void): Promise<void> {
  return new Promise<void>((resolve) => {
    const list = spawn("docker", ["ps", "-aq", "--filter", `label=${SESSION_LABEL}.owner=${owner}`], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    list.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    list.on("error", () => resolve());
    list.on("exit", () => {
      const ids = out.split(/\s+/).filter(Boolean);
      if (ids.length === 0) return resolve();
      log?.(`按需查询：清理上次留下的 ${ids.length} 个会话容器`);
      spawn("docker", ["rm", "-f", ...ids], { stdio: "ignore" }).on("exit", () => resolve()).on("error", () => resolve());
    });
  });
}

/**
 * 容器执行端口的 docker 实现，由 module-ports.ts 的 createModulePorts 交给模块。
 * M7c 起审查视图的按需查询经它启动与清理会话容器；1.2 M8b 起悬停通道经它的 cancellable()（即 killableContainerRunner(dockerContainerRunner)，与原来相同）；画像符号扫描（P2）仍直接用上面的函数，行为相同。
 */
export function dockerContainerExecution(options: { runnerImage: ContainerExecutionPort["runnerImage"]; log?: (message: string) => void }): ContainerExecutionPort {
  return {
    runOnce: dockerContainerRunner,
    cancellable: () => killableContainerRunner(dockerContainerRunner),
    startSession: (spec: SessionContainerSpec) => dockerSessionProcess(spec.image, spec.owner)(spec),
    sweepSessions: (owner) => sweepSessionContainers(owner, options.log),
    runnerImage: options.runnerImage,
  };
}
