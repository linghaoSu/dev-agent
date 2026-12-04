import { chmod, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import type { AppConfig } from "./config.ts";
import { DEFAULT_CREDENTIALS_ROOT } from "./credential-dirs.ts";
import { writeSecretFile } from "./file-write-queue.ts";
import type { ProviderName } from "./provider-auth.ts";

/**
 * 每任务 Copilot 代理令牌的「文件交付」通道：令牌写到宿主机任务级目录，以 ro bind
 * 挂进容器，entrypoint 读文件再 export。这样令牌不进 `docker run` 的 `Config.Env`。
 *
 * 交付方式是三条事实的合取（是否 retained / 镜像是否支持 / 是否配了宿主根），
 * 任一不成立就回退 env 注入——本模块不产生任何「任务失败」路径。
 */

/** 容器内固定路径与两个非密 env 名。server 与 entrypoint 的唯一约定点。 */
export const PROXY_TOKEN_CONTAINER_PATH = "/run/ci-agent/proxy-token";
export const PROXY_TOKEN_FILE_ENV = "CI_AGENT_PROXY_TOKEN_FILE";
export const PROXY_TOKEN_ENV_NAME_ENV = "CI_AGENT_PROXY_TOKEN_ENV";

/** 宿主机令牌目录名，点开头以躲开 storageDir 白名单（不可能与凭证目录冲突）。 */
export const PROXY_TOKEN_DIR = ".proxy-tokens";

/** 目录内的令牌文件名。 */
const PROXY_TOKEN_FILE_NAME = "proxy-token";

/** 镜像是否支持读令牌文件的 label 键；值为 "1" 才算支持。 */
export const RUNNER_PROXY_TOKEN_FILE_LABEL = "io.dev-agent.runner.proxy-token-file";

/**
 * 孤儿目录清扫的默认阈值。目录 mtime 是创建时刻而非活跃时刻，取值必须显著大于
 * 单个任务的运行上界（当前最长的 retained MR 任务量级为小时），否则会误删仍在跑
 * 的任务的令牌目录。
 */
export const PROXY_TOKEN_SWEEP_DEFAULT_AGE_MS = 24 * 60 * 60 * 1000;

export type ProxyTokenDelivery = "env" | "file";

/** 与 provider 无关的三条事实——调用方在 provider 路由解析之前就能算出。 */
export interface ProxyTokenDeliveryCapability {
  /** 有 containerId ⇒ docker exec ⇒ 恒 "env"：exec 不重跑 entrypoint。 */
  retained: boolean;
  /** 探测不到镜像能力 ⇒ false ⇒ "env"（旧镜像兼容）。 */
  imageSupportsTokenFile: boolean;
  /** credentialsRootHost 缺失 ⇒ 没有可 bind 的宿主路径 ⇒ "env"。 */
  hostRootConfigured: boolean;
}

/** 三条事实的合取上限；provider 无关，可在 provider 解析之前算。 */
export function deliveryCapability(input: ProxyTokenDeliveryCapability): ProxyTokenDelivery {
  return !input.retained
    && input.imageSupportsTokenFile
    && input.hostRootConfigured
    ? "file"
    : "env";
}

/**
 * 最终判定 = 上限 ∧ provider === "copilot" ∧ 本次会有每任务令牌可注入。
 *
 * `tokenAvailable` 的含义按调用时机而变，两侧都合法：
 * - injection 构造时（签发之前）只能给「预期签得出」，因此 file 分支选中并不保证
 *   令牌已到手；
 * - worker 在签发之后重算一次，给的是事实。
 *
 * 真正「没有令牌就绝不走 file」的收口在 worker：拿到签发结果后若为空，必然落回
 * env 并删掉两个路径 env（维持 entrypoint 契约「路径 env 存在 ⟺ 文件已落盘」）。
 * 本函数只是那条收口的第一道过滤，不要当成唯一护栏。
 */
export function proxyTokenDeliveryFor(input: {
  capability: ProxyTokenDelivery;
  provider: ProviderName;
  tokenAvailable: boolean;
}): ProxyTokenDelivery {
  return input.capability === "file" && input.provider === "copilot" && input.tokenAvailable
    ? "file"
    : "env";
}

export interface ProxyTokenFileHandle {
  /** bind 用的宿主机文件路径（docker 命名空间）。 */
  hostPath: string;
  /** 删除整个 <taskId> 目录；幂等，吞错。 */
  cleanup: () => Promise<void>;
}

export class ProxyTokenFileError extends Error {}

/** taskId 直接参与路径拼接，必须自带与 assertCredentialStorageDir 同级的白名单校验。 */
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function assertTaskId(taskId: string): string {
  if (!TASK_ID_PATTERN.test(taskId)) {
    throw new ProxyTokenFileError(`invalid task id for proxy token file: ${JSON.stringify(taskId)}`);
  }
  return taskId;
}

function proxyTokenRoot(config: Pick<AppConfig, "credentialsRoot">): string {
  return path.join(config.credentialsRoot ?? DEFAULT_CREDENTIALS_ROOT, PROXY_TOKEN_DIR);
}

/**
 * rm 前守卫：目标必须严格位于 `<credentialsRoot>/.proxy-tokens` 之下。体例对齐
 * `removeCredentialDir` 的越界删除守卫——不可逆的 `rm -r` 不信任拼接出来的字符串。
 */
async function removeProxyTokenDir(root: string, dir: string): Promise<void> {
  if (dir === root || !dir.startsWith(`${root}${path.sep}`)) {
    throw new ProxyTokenFileError("refusing to delete a directory outside the proxy token root");
  }
  await rm(dir, { recursive: true, force: true });
}

/**
 * 0700 目录 + 0600 文件。失败抛出，由调用方回退 env 注入（绝不 fail-closed）。
 *
 * 写入不加尾随换行：entrypoint 用 `$(cat)` 读，两侧同时保证令牌值逐字相等。
 */
export async function writeProxyTokenFile(
  config: Pick<AppConfig, "credentialsRoot" | "credentialsRootHost">,
  taskId: string,
  token: string,
): Promise<ProxyTokenFileHandle> {
  assertTaskId(taskId);
  if (!config.credentialsRootHost) {
    throw new ProxyTokenFileError("CREDENTIALS_ROOT_HOST is not configured; cannot bind a proxy token file");
  }
  const root = proxyTokenRoot(config);
  const dir = path.join(root, taskId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // recursive mkdir 不会改已存在目录的权限，显式收一次。
  await chmod(dir, 0o700);
  try {
    await writeSecretFile(path.join(dir, PROXY_TOKEN_FILE_NAME), token);
  } catch (error) {
    // 磁盘满 / 只读挂载这类故障会连续发生，留下的空目录只能等 24h sweep，
    // 期间会一路累积。写失败即刻收走自己建的目录，再把错抛给调用方回退 env。
    await removeProxyTokenDir(root, dir).catch(() => undefined);
    throw error;
  }
  return {
    hostPath: path.posix.join(config.credentialsRootHost, PROXY_TOKEN_DIR, taskId, PROXY_TOKEN_FILE_NAME),
    cleanup: async () => {
      await removeProxyTokenDir(root, dir).catch(() => undefined);
    },
  };
}

/**
 * 启动期一次性清扫崩溃残留的孤儿目录（mtime 早于 olderThanMs）。不新建定时器。
 *
 * 不变量（供后续改造检索）：删除宿主机文件对**已启动**容器无影响——bind mount 持有
 * inode，容器侧读到的仍是原内容。一旦改成任何形式的「容器内重读路径」，这条清扫就
 * 会从「侥幸安全」变成真故障，届时必须改为按任务活跃状态清扫。
 */
export async function sweepProxyTokenDirs(
  config: Pick<AppConfig, "credentialsRoot">,
  options: { olderThanMs?: number; now?: () => Date } = {},
): Promise<number> {
  const root = proxyTokenRoot(config);
  const olderThanMs = options.olderThanMs ?? PROXY_TOKEN_SWEEP_DEFAULT_AGE_MS;
  const cutoff = (options.now?.() ?? new Date()).getTime() - olderThanMs;
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    const dir = path.join(root, entry);
    try {
      const info = await stat(dir);
      if (!info.isDirectory() || info.mtimeMs >= cutoff) continue;
      await removeProxyTokenDir(root, dir);
      removed += 1;
    } catch {
      // 单个目录清扫失败不该阻断其余目录，也不该阻断启动。
    }
  }
  return removed;
}
