import path from "node:path";

import type { DockerVolumeMount } from "@ci-agent/runner";
import type { Task } from "@ci-agent/shared";

import type { AppConfig } from "../../config.ts";
import type { CredentialAttributionResolver } from "../../credential-attribution.ts";
import { credentialServerDir, InvalidCredentialStorageDirError } from "../../credential-dirs.ts";
import {
  MissingCredentialInjectionError,
  resolveCredentialInjection,
  type CredentialInjection,
} from "../../credential-injection.ts";
import { providerResolvedFromTask } from "../../provider-config.ts";
import { credentialContainerDir, credentialMountsNarrowed } from "../../runner-options.ts";
import type { CredentialMethod } from "../../store.ts";

export const CODEX_GATEWAY_HISTORY_LABEL = "ci-agent.codex-gateway-history";

/** Bind only sessions, never the credential or the history generation's parent. */
export function codexGatewayHistoryMount(config: AppConfig, sessionsHostPath: string): DockerVolumeMount {
  return { source: sessionsHostPath, destination: path.posix.join(credentialContainerDir("codex", config), "sessions"), readOnly: false };
}

export interface CodexHistoryDirRunOptions {
  /** retained MR 容器：未接线时仍三目录全挂，见 `credentialMountsNarrowed`。 */
  retained?: boolean;
}

/**
 * 与 runnerVolumeMounts 的判据同源：retained 容器只有在调用点已接线（injection 对象
 * 存在，哪怕 hostDir 为空）时才收窄。
 */
function narrowedFor(
  injection: unknown,
  retained: boolean | undefined,
): boolean {
  return credentialMountsNarrowed({
    retained,
    ...(injection !== undefined ? { credentialInjection: injection } : {}),
  });
}

/**
 * Codex 会话历史（rollout）随凭证目录一起挂进容器，所以「读历史的目录」必须恒等于
 * 「这次运行挂进容器的凭证目录」。入参因此是本次运行手上的 injection 对象本身，而
 * 不是从 payload 反推——两者在 fail-open、copilot 路由、盖印时序三种场景下会分叉。
 *
 * 返回 undefined = 本次运行没有任何宿主凭证目录（enforce + copilot 路由）。此时读取
 * 方必须跳过，绝不回落全局 CODEX_HOME：那里是其他凭证产生的历史。
 */
export function codexHistoryDirForRun(
  config: Pick<AppConfig, "codexHome">,
  injection: CredentialInjection | undefined,
  options?: CodexHistoryDirRunOptions,
): string | undefined {
  // 与容器挂载同源：非收窄（未接线的 retained 路径）= 全局 CODEX_HOME。
  if (!narrowedFor(injection, options?.retained)) {
    return config.codexHome;
  }
  return injection?.serverDir;
}

export interface ResolveCodexHistoryDirInput {
  config: AppConfig;
  task: Task;
  /** 与 stampCredentialAttribution 用的是同一个解析器，因此目录与随后盖印的 credentialId 不会分叉。 */
  resolveCredentialAttribution?: CredentialAttributionResolver;
  getCredential: (id: string) => Promise<{ method: CredentialMethod; storageDir?: string; id?: string } | undefined>;
  retained?: boolean;
}

export interface ResolvedCodexHistory {
  /** 本次运行该读的目录；undefined = 无宿主凭证目录，读取方跳过。 */
  dir: string | undefined;
  /**
   * 与 `dir` 同一次解析得出的 credentialId，供会话绑定的失效判定使用。
   *
   * 绑定判定发生在上下文复用阶段，远早于 `providerResolved` 盖印，此时从 payload 读恒为
   * 空——换绑凭证的失效分支会因「双非空才比较」被永久放过。目录与判据必须同源。
   */
  credentialId: string | undefined;
  codexApiKey?: true;
}

/**
 * 在 injection 尚未解析（worker 的上下文复用阶段）的调用点自行解析一次凭证，取目录与
 * credentialId。
 *
 * 查询本身抛错（DB 抖动等）一律返回 undefined，读取方跳过，绝不回落全局 CODEX_HOME：
 * 容器届时也不会挂全局目录——查询异常的任务在启动前按「凭证门禁 / 凭证注入查询异常」
 * 重试或失败。判定明确的错误保持与挂载同源（未收窄的 retained 路径读全局目录）。
 */
export async function resolveCodexHistoryDir(
  input: ResolveCodexHistoryDirInput,
): Promise<ResolvedCodexHistory> {
  const { config, task, retained } = input;
  const narrowed = credentialMountsNarrowed({ retained });
  try {
    const credential = await Promise.resolve()
      .then(() => input.resolveCredentialAttribution?.(task))
      .catch(() => undefined);
    const credentialId = credential?.credentialId ?? providerResolvedFromTask(task)?.credentialId;
    const injection = await resolveCredentialInjection({
      config,
      agent: task.agent,
      credentialId,
      getCredential: input.getCredential,
    });
    const dir = codexHistoryDirForRun(config, injection, { retained });
    return { dir, credentialId, ...(task.agent === "codex" && injection?.method === "apikey" ? { codexApiKey: true } : {}) };
  } catch (error) {
    const decided = error instanceof MissingCredentialInjectionError || error instanceof InvalidCredentialStorageDirError;
    return { dir: decided && !narrowed ? config.codexHome : undefined, credentialId: undefined };
  }
}

/**
 * 按落盘事实重建目录，仅供没有 injection 对象的历史只读路径使用。
 *
 * 这是重建、不是事实：当时若走 fail-open 或 copilot 路由，实际挂载可能是别的目录，
 * 此处会读空。读空优于读全局目录——后者会跨凭证泄露会话历史。
 *
 * `retained`（任务跑在留存的 MR 容器里）必须与运行时同一判据：这类容器在 enforce 下
 * 仍三目录全挂，rollout 落在全局 CODEX_HOME，按 credentialId 去读只会恒空。
 */
export function codexHistoryDirForTask(
  config: Pick<AppConfig, "credentialsRoot" | "codexHome">,
  task: { payload: unknown; containerId?: string | null },
): string | undefined {
  const resolved = providerResolvedFromTask(task);
  const credentialId = resolved?.credentialId;
  if (resolved?.gateway === "codex-apikey") return undefined;
  if (!credentialMountsNarrowed({ retained: Boolean(task.containerId) })) {
    return config.codexHome;
  }
  if (!credentialId) {
    // 早期闸门 fail-open 落下的历史任务、denied、切 enforce 之前的旧任务：容器当时挂的就是全局目录。
    return config.codexHome;
  }
  try {
    return credentialServerDir(config, credentialId);
  } catch (error) {
    if (error instanceof InvalidCredentialStorageDirError) {
      return undefined;
    }
    throw error;
  }
}
