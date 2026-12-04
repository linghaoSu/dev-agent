import type { MergeRequestRef } from "@ci-agent/shared";

/** 容器执行端口（consolidation-plan-2026-11 §2.3），由平台为能力模块和共用服务提供。 */
export interface ContainerMount {
  source: string;
  destination: string;
  readOnly?: boolean;
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** 一个用完即弃、跑到结束的容器。 */
export interface ContainerRun {
  name: string;
  image: string;
  command: string[];
  mounts: ContainerMount[];
  env?: Record<string, string>;
  /** 提取用 `none`；安装依赖用部署的 runner 网络。 */
  network?: string;
  workdir?: string;
  timeoutMs: number;
  /** stdout 到达即回调（结果仍整体返回）。 */
  onStdout?: (chunk: string) => void;
}

export type ContainerRunner = (run: ContainerRun) => Promise<CommandResult>;

/** 长驻会话容器（按需查询的语言服务）：stdin / stdout 按行交互。 */
export interface SessionContainerSpec {
  name: string;
  image: string;
  /** 本部署的标识，打在容器标签上，供 sweepSessions 只清自己的。 */
  owner: string;
  command: string[];
  mounts: ContainerMount[];
  env?: Record<string, string>;
  memoryMb: number;
}

/** 会话进程如何结束，已知多少写多少。 */
export interface SessionExit {
  /** 容器退出码；被信号终止或从未启动时为 null。 */
  code: number | null;
  signal?: string | null;
  /** 因内存上限被内核杀掉（docker inspect 的 State.OOMKilled）。 */
  oomKilled?: boolean;
  /** stderr 尾部。 */
  stderr?: string;
}

export interface SessionProcess {
  write(line: string): void;
  onLine(listener: (line: string) => void): void;
  /** 进程结束时调用一次。 */
  onExit(listener: (exit?: SessionExit) => void): void;
  kill(): void;
}

/** Trusted tool code receives a private working directory in a project/commit sandbox. */
export interface ScopedAxToolRun {
  project: { id: number; pathWithNamespace: string };
  commit: string;
  command: readonly string[];
  /** Uses server-selected source metadata. The prepared repository path is appended to command. */
  checkout?: { mergeRequest: MergeRequestRef; additionalCommits?: readonly string[] } | { kind: "project" };
  inputFiles?: Readonly<Record<string, Buffer>>;
  outputFiles?: readonly string[];
  timeoutMs: number;
  /** Server deadline covering allocation through output transfer. Appends the remaining milliseconds to argv. */
  deadlineAt?: number;
  signal?: AbortSignal;
}

export interface ScopedAxToolResult extends CommandResult {
  files: ReadonlyMap<string, Buffer>;
}

export class ScopedAxToolBusyError extends Error {}

export interface ContainerExecutionPort {
  runOnce: ContainerRunner;
  /** AX tool execution is explicit. Existing host-mount callers use runOnce or cancellable. */
  scopedAxRun?: (request: ScopedAxToolRun) => Promise<ScopedAxToolResult>;
  canRunScopedAxTool?: (project: ScopedAxToolRun["project"]) => boolean;
  /** 可整体取消的执行器：kill() 停掉正在跑的容器，之后的 run 直接返回取消。 */
  cancellable(): { run: ContainerRunner; kill(): void };
  startSession(spec: SessionContainerSpec): SessionProcess;
  /** 清理本部署（owner）上次留下的会话容器，不碰同一 docker 主机上其他部署的。 */
  sweepSessions(owner: string): Promise<void>;
  /** 部署默认 agent 的 runner 镜像。 */
  runnerImage(): string;
}
