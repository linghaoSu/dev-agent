/**
 * The output filter's embedding calls (docs/design/project-profile-design.md
 * §2.2.10, decision 1A): no new credential kind. A Maintainer picks one of the
 * Copilot or OpenAI-compatible gateway credentials they can see; with none
 * picked, the credential this project's reviews ran with is used — but only
 * when it is one of those two kinds (a Claude / Codex native login has no
 * embeddings endpoint).
 *
 * The calls themselves (Copilot's bearer exchange, a gateway's decrypted key
 * through the SSRF-pinned `safeFetch`) are the kernel's model-embeddings.ts
 * since consolidation-plan-2026-11「1.6 的 MR 拆分」C5: this module no
 * longer decrypts a credential itself.
 *
 * Tokens go to the Token board through the task's own log stream: a
 * `[token-phase] profile_embedding` marker, one usage frame per call, then
 * the marker's reset — the same ledger (`TokenUsageEvent`, phase column) the
 * review view's comparison round uses. Nothing here writes a table directly.
 */
import { randomUUID } from "node:crypto";

import {
  DEFAULT_PROFILE_EMBEDDING_MODEL,
  PROFILE_EMBEDDING_TOKEN_PHASE,
  tokenUsagePhaseLog,
  type ProfileSettings,
} from "@ci-agent/shared";

import { modelCredentialsOf } from "../../module-port-access.ts";
import type { ModulePorts } from "../../ports/capability-module.ts";
import type { ResolvedModelCredential } from "../../ports/gitlab-access.ts";
import type { TaskLogStore } from "../../store.ts";

/**
 * The embedding calls themselves (and the decryption of a gateway's key) are the kernel's model-embeddings.ts
 * (consolidation-plan-2026-11「1.6 的 MR 拆分」C5), reached through the model credential port since C5b: this module
 * holds no Copilot link and no encryption key. Only the error class and the limits are re-exported.
 */
export { EMBEDDING_BATCH_SIZE, EMBEDDING_TIMEOUT_MS, EmbeddingUnavailableError } from "../../model-embeddings.ts";
import { EmbeddingUnavailableError } from "../../model-embeddings.ts";

/** The credential an embedding call runs with: always a credential row (1.5 R2: no deployment-level Copilot fallback). */
export type EmbeddingCredential = ResolvedModelCredential;

/** What the module needs for embeddings: only the platform's ports (1.6 C5b). */
export interface EmbeddingClientDeps {
  /**
   * The platform's ports, read when a credential is chosen (consolidation-plan-2026-11「P2 的 MR 拆分」P2-2):
   * a getter, since the service is built before index.ts builds the ports.
   */
  ports: () => Pick<ModulePorts, "modelCredentials">;
}

/**
 * The embedding credential of a project: the setting's, else the one its
 * reviews ran with, else the first usable one bound to the project, a group
 * or the system. Throws `EmbeddingUnavailableError` with a reason a
 * Maintainer can act on. The choice itself is the platform's, through the
 * model credential port (consolidation-plan-2026-11「P2 的 MR 拆分」P2-2).
 */
export async function resolveEmbeddingCredential(
  deps: Pick<EmbeddingClientDeps, "ports">,
  projectId: number,
  settings: Pick<ProfileSettings, "embeddingCredentialId">,
): Promise<EmbeddingCredential> {
  const selected = await modelCredentialsOf(deps.ports()).resolveEmbeddingCredential(projectId, settings.embeddingCredentialId);
  if (!selected.credential) throw new EmbeddingUnavailableError(selected.reason);
  return selected.credential;
}

export function effectiveEmbeddingModel(settings: Pick<ProfileSettings, "embeddingModel">): string {
  return settings.embeddingModel || DEFAULT_PROFILE_EMBEDDING_MODEL;
}


/**
 * Records one embedding call's tokens on the task the call was made for
 * (§2.2.10: Token board, phase `profile_embedding`). Three log lines; the
 * stdout frame carries a fresh `session_id`, so the ledger counts it as is
 * rather than as a delta of anything the runner printed. Best-effort.
 */
export async function recordEmbeddingUsage(
  store: Pick<TaskLogStore, "addLog">,
  taskId: string,
  usage: { model: string; promptTokens: number; credentialId?: string },
): Promise<void> {
  if (usage.promptTokens <= 0) return;
  const frame = JSON.stringify({
    type: "profile.embedding",
    session_id: `profile-embedding-${randomUUID()}`,
    model: usage.model,
    usage: { prompt_tokens: usage.promptTokens, completion_tokens: 0, total_tokens: usage.promptTokens },
  });
  try {
    await store.addLog(taskId, "system", tokenUsagePhaseLog(PROFILE_EMBEDDING_TOKEN_PHASE));
    // The leading newline ends any half frame a runner left unterminated, so it is not glued to this one.
    await store.addLog(taskId, "stdout", `\n${frame}\n`, usage.credentialId ? { credentialId: usage.credentialId } : undefined);
  } finally {
    await store.addLog(taskId, "system", tokenUsagePhaseLog(undefined)).catch(() => undefined);
  }
}
