/**
 * 模型凭证端口的平台实现（ports/gitlab-access.ts 的 ModelCredentialPort；consolidation-plan-2026-11「P2 的 MR 拆分」P2-1）：
 * 为项目选出 embedding 用的凭证。选择规则从画像模块的 modules/project-profile/embedding-client.ts 原样搬来
 * （docs/design/project-profile-design.md §2.2.10，decision 1A）：设置里选定的 → 本项目最近评审用的 → 项目 / group / 系统
 * 绑定里第一个能做 embedding 的。选择只给凭证的标识与说明，不读也不返回凭证材料。
 * 发起 embedding 调用与列模型（1.6 C5b）也由本端口代为完成：Copilot 连接与加密密钥只在这里的依赖上，
 * 调用的是内核 model-embeddings.ts 的同一组函数（1.6 C5 从画像模块原样搬来）。
 */
import type { Task } from "@ci-agent/shared";

import { currentProjectGroups, type CredentialResolverGitLab } from "./credential-resolver.ts";
import { embedTexts, listEmbeddingModels, type EmbeddingCallDeps } from "./model-embeddings.ts";
import type { ModelCredentialPort, ResolvedModelCredential } from "./ports/gitlab-access.ts";
import type { AgentCredentialRecord, CredentialBindingWithCredential, CredentialBindingTarget, TaskQueueStore, TaskStore } from "./store.ts";
import { REVIEW_TRIGGERS } from "./trigger-traits.ts";

/** Review tasks looked at to find the credential this project's reviews use. */
const REVIEW_TASKS_SCANNED = 5;

const EMBEDDING_METHODS = new Set(["copilot", "openai_chat", "openai_responses"]);

export type ModelCredentialStore = Pick<TaskStore, "getCredential" | "listProjectTasksByTrigger" | "listCredentialBindingsForTargets">;

export interface ModelCredentialDeps {
  store: ModelCredentialStore;
  gitlab?: Pick<CredentialResolverGitLab, "getProject">;
  /** 发起 embedding 调用用的 Copilot 连接（1.6 C5b）；没有时 Copilot 凭证报「部署没有配置 Copilot 连接」。 */
  copilot?: EmbeddingCallDeps["copilot"];
  /** 解密网关密钥用的加密密钥（1.6 C5b）。 */
  encryptionKey?: Buffer;
  /** 网关请求的 fetch；不给时用 SSRF 固定解析的 safeFetch（用例注入）。 */
  fetch?: typeof fetch;
}

/** Why a credential cannot do embeddings; undefined when it can. */
export function embeddingDisabledReason(credential: Pick<AgentCredentialRecord, "method" | "disabledReason" | "encryptedMaterial">): string | undefined {
  if (credential.disabledReason !== undefined) return "凭证已停用";
  if (credential.method === "anthropic_messages" || credential.method === "openai_chat_as_anthropic") return "Anthropic 兼容网关没有 embeddings 接口";
  if (!EMBEDDING_METHODS.has(credential.method)) return "Claude / Codex 等原生登录不提供 embeddings 接口";
  if (!credential.encryptedMaterial) return credential.method === "copilot" ? "该凭证尚未完成 GitHub 授权" : "凭证内容为空";
  return undefined;
}

type Selection = { credential: ResolvedModelCredential } | { credential?: undefined; reason: string };

function credentialOf(row: AgentCredentialRecord): Selection {
  const reason = embeddingDisabledReason(row);
  if (reason) return { reason: `凭证 ${row.label} 不能用于 embedding：${reason}` };
  return {
    credential: row.method === "copilot"
      ? { kind: "copilot", credentialId: row.id, label: row.label }
      : { kind: "gateway", credentialId: row.id, label: row.label, method: row.method },
  };
}

/**
 * The credential the project's reviews ran with most recently, as recorded on
 * the task (`payload.providerResolved`): `credentialId` for a credential row,
 * `copilotDeployment` for a review that ran on the deployment-level link (no
 * credential row). That link is no longer used for embeddings (1.5 R2); it is
 * reported so the selection can say why it found none.
 */
export async function reviewCredentialOf(
  store: Pick<TaskQueueStore, "listProjectTasksByTrigger">,
  projectId: number,
): Promise<{ credentialId?: string; copilotDeployment?: true } | undefined> {
  const tasks = (await Promise.all([...REVIEW_TRIGGERS].map((trigger) => store.listProjectTasksByTrigger(projectId, trigger, REVIEW_TASKS_SCANNED))))
    .flat()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const task of tasks) {
    const resolved = providerResolvedOf(task);
    if (!resolved) continue;
    if (resolved.credentialId) return { credentialId: resolved.credentialId };
    if (resolved.actual === "copilot") return { copilotDeployment: true };
  }
  return undefined;
}

function providerResolvedOf(task: Pick<Task, "payload">): { credentialId?: string; actual?: string } | undefined {
  const payload = task.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const resolved = (payload as Record<string, unknown>).providerResolved;
  if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) return undefined;
  const record = resolved as Record<string, unknown>;
  return {
    ...(typeof record.credentialId === "string" ? { credentialId: record.credentialId } : {}),
    ...(typeof record.actual === "string" ? { actual: record.actual } : {}),
  };
}

/** A task's old namespace never grants access to a group credential. */
export async function projectBindingTargets(
  projectId: number,
  gitlab?: ModelCredentialDeps["gitlab"],
): Promise<CredentialBindingTarget[]> {
  const groups = gitlab && await currentProjectGroups({ gitlab, projectId });
  return [
    { targetKind: "project", targetRef: String(projectId) },
    ...(groups ?? []).map((ref): CredentialBindingTarget => ({ targetKind: "group", targetRef: ref })),
    { targetKind: "system" },
  ];
}

/** A legacy Copilot binding can still be active for the other runner. */
export function suspendedForEmbedding(binding: CredentialBindingWithCredential): boolean {
  const runner = binding.runnerAgent ?? binding.credential.agent;
  return runner ? Boolean(binding.suspendedFor?.includes(runner))
    : ["codex", "claude"].every(agent => binding.suspendedFor?.includes(agent));
}

/**
 * The embedding credential of a project: the setting's (`preferredId`), else
 * the one its reviews ran with, else the first usable one bound to the
 * project, a group or the system. Without one, `reason` is a text a
 * Maintainer can act on; it names a credential by label only.
 */
export async function selectEmbeddingCredential(
  deps: ModelCredentialDeps,
  projectId: number,
  preferredId?: string,
): Promise<Selection> {
  const { store } = deps;
  if (preferredId) {
    const row = await store.getCredential(preferredId);
    if (!row) return { reason: "设置里的 embedding 凭证已被删除" };
    return credentialOf(row);
  }
  const review = await reviewCredentialOf(store, projectId);
  const order = await projectBindingTargets(projectId, deps.gitlab);
  const bindings = await store.listCredentialBindingsForTargets(order);
  // History is a preference among current grants. A transfer or unbind
  // must end automatic reuse even while the credential itself survives.
  const reviewBindings = bindings.filter(binding => binding.credentialId === review?.credentialId);
  if (review?.credentialId && reviewBindings.length > 0 && !reviewBindings.some(binding => binding.suspendedFor?.length)) {
    const row = await store.getCredential(review.credentialId);
    if (row && !embeddingDisabledReason(row)) return credentialOf(row);
  }
  // A review on the deployment-level Copilot link no longer selects it (1.5 R2): the bindings below decide.
  for (const target of order) {
    for (const binding of bindings.filter((item) => item.targetKind === target.targetKind && item.targetRef === target.targetRef)) {
      if (suspendedForEmbedding(binding)) continue;
      if (!EMBEDDING_METHODS.has(binding.credential.method) || binding.credential.disabledReason !== undefined) continue;
      const row = await store.getCredential(binding.credentialId);
      if (row && !embeddingDisabledReason(row)) return credentialOf(row);
    }
  }
  return {
    reason: review?.copilotDeployment
      ? "本项目评审用的是部署级 Copilot 连接，它已不再用于 embedding；请在输出侧过滤里选择一个 Copilot 或 OpenAI 兼容网关凭证，或在项目 / group / 系统上绑定一个"
      : review
      ? "本项目评审用的凭证不支持 embedding（只支持 Copilot 与 OpenAI 兼容网关），请在输出侧过滤里另选一个"
      : "没有可用于 embedding 的凭证，请在输出侧过滤里选择一个 Copilot 或 OpenAI 兼容网关凭证",
  };
}

/** 模型凭证端口：交给能力模块（module-ports.ts 的 createModulePorts）。 */
export function modelCredentialPort(deps: ModelCredentialDeps): ModelCredentialPort {
  return {
    resolveEmbeddingCredential: (projectId, preferredId) => selectEmbeddingCredential(deps, projectId, preferredId),
    embed: (credential, model, texts, options) => embedTexts(callDeps(deps), credential, model, texts, options),
    listEmbeddingModels: (credential) => listEmbeddingModels(callDeps(deps), credential),
  };
}

/** The platform's material for an embedding call: the same store, Copilot link, key and fetcher the module used to pass. */
function callDeps(deps: ModelCredentialDeps): EmbeddingCallDeps {
  return {
    store: deps.store,
    ...(deps.copilot ? { copilot: deps.copilot } : {}),
    ...(deps.encryptionKey ? { encryptionKey: deps.encryptionKey } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  };
}
