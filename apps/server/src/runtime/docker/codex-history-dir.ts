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
import { providerResolvedFromTask, type ProviderResolvedRecord } from "../../provider-config.ts";
import { credentialContainerDir } from "../../runner-options.ts";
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
  codexNativeOAuthGateway?: boolean;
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
  gateway?: ProviderResolvedRecord["gateway"];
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
      ...(input.codexNativeOAuthGateway ? { codexNativeOAuthGateway: true } : {}),
      getCredential: input.getCredential,
    });
    const dir = codexHistoryDirForRun(injection);
    const gateway = task.agent !== "codex" ? undefined : injection?.method === "apikey" ? "codex-apikey"
      : injection?.method === "chatgpt_oauth" ? "codex-chatgpt-oauth"
      : input.codexNativeOAuthGateway && injection?.method === "oauth" ? "codex-native-oauth" : undefined;
    return { dir, credentialId, ...(gateway ? { gateway } : {}) };
  } catch {
    return { dir: undefined, credentialId: undefined };
  }
}

/**
 * Reconstruct the read-only history location from the saved task's attribution.
 * Only tasks recorded without a credential ID use the legacy history location.
 */
export function codexHistoryDirForTask(
  config: Pick<AppConfig, "credentialsRoot" | "codexHome">,
  task: { payload: unknown; containerId?: string | null },
): string | undefined {
  const resolved = providerResolvedFromTask(task);
  const credentialId = resolved?.credentialId;
  if (resolved?.gateway) return undefined;
  if (!credentialId) {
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
