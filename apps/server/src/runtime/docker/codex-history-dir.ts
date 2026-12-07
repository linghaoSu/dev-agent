import path from "node:path";

import type { DockerVolumeMount } from "@ci-agent/runner";
import type { Task } from "@ci-agent/shared";

import type { AppConfig } from "../../config.ts";
import type { CredentialAttributionResolver } from "../../credential-attribution.ts";
import { credentialServerDir, InvalidCredentialStorageDirError } from "../../credential-dirs.ts";
import {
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

/** The history directory used by the credential mounted for this launch. */
export function codexHistoryDirForRun(injection: CredentialInjection | undefined): string | undefined {
  return injection?.serverDir;
}

export interface ResolveCodexHistoryDirInput {
  config: AppConfig;
  task: Task;
  /** 与 stampCredentialAttribution 用的是同一个解析器，因此目录与随后盖印的 credentialId 不会分叉。 */
  resolveCredentialAttribution?: CredentialAttributionResolver;
  getCredential: (id: string) => Promise<{ method: CredentialMethod; storageDir?: string; id?: string } | undefined>;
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
 * Resolve the active launch's history directory and credential ID together.
 * An absent or unusable credential leaves the native resume path without a
 * directory, so the worker can continue with its existing text context.
 */
export async function resolveCodexHistoryDir(
  input: ResolveCodexHistoryDirInput,
): Promise<ResolvedCodexHistory> {
  const { config, task } = input;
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
    const dir = codexHistoryDirForRun(injection);
    return { dir, credentialId, ...(task.agent === "codex" && injection?.method === "apikey" ? { codexApiKey: true } : {}) };
  } catch {
    return { dir: undefined, credentialId: undefined };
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
