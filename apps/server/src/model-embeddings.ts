/**
 * 服务端代为使用模型凭证发起 embedding 调用（consolidation-plan-2026-11「1.6 的 MR 拆分」C5）：解密网关密钥、
 * 换取 Copilot bearer、经 SSRF 固定解析的 safeFetch 发请求，都在内核完成；能力模块只拿到向量与模型列表，不再自己解密凭证。
 * 代码逐行搬自 modules/project-profile/embedding-client.ts（输出侧过滤，project-profile-design §2.2.10），行为不变：
 *
 *   Copilot: the same bearer exchange as the proxy, then
 *            `POST https://api.githubcopilot.com/embeddings` (CopilotAuthManager.createEmbeddings).
 *   Gateway: `POST {baseUrl}/embeddings` with `Authorization: Bearer <apiKey>`,
 *            through the SSRF-pinned `safeFetch` (no redirects, resolved
 *            addresses checked by `isBlockedAddress`), a timeout and a
 *            response size cap.
 *
 * 选哪条凭证不在这里，见 model-credentials.ts（P2-1）。
 */
import { CustomProviderError, loadCustomProvider, normalizeProviderBaseUrl } from "./custom-provider.ts";
import { safeFetch } from "./http/gateway-proxy.ts";
import { parseEmbeddingResponse, ProviderAuthError, type CopilotAuthManager, type CopilotModelCatalog } from "./provider-auth.ts";
import type { ModelCredentialStore } from "./model-credentials.ts";
import type { ResolvedModelCredential } from "./ports/gitlab-access.ts";

/** Inputs per request; a provider rejects much larger batches. */
export const EMBEDDING_BATCH_SIZE = 64;
export const EMBEDDING_TIMEOUT_MS = 15_000;
/** 64 × 3072 floats as JSON stays well under this. */
const EMBEDDING_RESPONSE_LIMIT_BYTES = 16 * 1024 * 1024;
/** Gateway `/models` lists are small; same cap as the credential page's discovery. */
const MODELS_RESPONSE_LIMIT_BYTES = 2 * 1024 * 1024;
export class EmbeddingUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingUnavailableError";
  }
}

/** The credential an embedding call runs with: always a credential row (the deployment-level Copilot link is no longer used, 1.5 R2). */
type EmbeddingCredential = ResolvedModelCredential;

/** What an embedding call needs: the credential store, the Copilot link and the key that decrypts a gateway secret. */
export interface EmbeddingCallDeps {
  store: ModelCredentialStore;
  copilot?: Pick<CopilotAuthManager, "createEmbeddings" | "listEmbeddingModels">;
  encryptionKey?: Buffer;
  /** Gateway fetcher; defaults to the SSRF-pinned `safeFetch`. */
  fetch?: typeof fetch;
}

export interface EmbeddingResult {
  vectors: number[][];
  promptTokens: number;
}

/**
 * Embeds `texts` in batches of 64, in order. `timeoutMs` bounds each request.
 * Any failure throws — the caller decides what "let it through" means.
 */
export async function embedTexts(
  deps: EmbeddingCallDeps,
  credential: EmbeddingCredential,
  model: string,
  texts: readonly string[],
  options: { timeoutMs?: number } = {},
): Promise<EmbeddingResult> {
  const vectors: number[][] = [];
  let promptTokens = 0;
  const timeoutMs = options.timeoutMs ?? EMBEDDING_TIMEOUT_MS;
  for (let start = 0; start < texts.length; start += EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(start, start + EMBEDDING_BATCH_SIZE);
    const result = credential.kind === "copilot"
      ? await copilotEmbeddings(deps, credential, model, batch, timeoutMs)
      : await gatewayEmbeddings(deps, credential, model, batch, timeoutMs);
    vectors.push(...result.data);
    promptTokens += result.promptTokens;
  }
  return { vectors, promptTokens };
}

async function copilotEmbeddings(
  deps: EmbeddingCallDeps,
  credential: Extract<EmbeddingCredential, { kind: "copilot" }>,
  model: string,
  batch: readonly string[],
  timeoutMs: number,
) {
  if (!deps.copilot) throw new EmbeddingUnavailableError("部署没有配置 Copilot 连接");
  return deps.copilot.createEmbeddings({ credentialId: credential.credentialId, model, input: batch, timeoutMs });
}

async function gatewaySecret(deps: EmbeddingCallDeps, credentialId: string) {
  try {
    return (await loadCustomProvider(deps.store, credentialId, deps.encryptionKey)).secret;
  } catch (error) {
    throw new EmbeddingUnavailableError(error instanceof Error ? error.message : String(error));
  }
}

async function gatewayEmbeddings(
  deps: EmbeddingCallDeps,
  credential: Extract<EmbeddingCredential, { kind: "gateway" }>,
  model: string,
  batch: readonly string[],
  timeoutMs: number,
) {
  const secret = await gatewaySecret(deps, credential.credentialId);
  const baseUrl = normalizeProviderBaseUrl(secret.baseUrl);
  const fetcher = deps.fetch ?? safeFetch;
  let response: Response;
  try {
    response = await fetcher(`${baseUrl}/embeddings`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret.apiKey.trim()}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ model, input: [...batch] }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(error instanceof Error && error.name === "TimeoutError"
      ? `embedding 网关超时（${timeoutMs}ms）`
      : `无法连接 embedding 网关：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const detail = (await readLimitedText(response, 4096).catch(() => "")).slice(0, 300);
    throw new Error(`embedding 网关返回 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
  }
  const text = await readLimitedText(response, EMBEDDING_RESPONSE_LIMIT_BYTES);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("embedding 网关返回的不是有效 JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("embedding 网关返回的不是对象");
  try {
    return parseEmbeddingResponse(body as Record<string, unknown>, model, batch.length);
  } catch (error) {
    throw new Error(error instanceof ProviderAuthError ? error.message : String(error));
  }
}

/** Reads at most `limit` bytes; past it the body is cancelled and this throws. */
export async function readLimitedText(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > limit) throw new Error("embedding 响应过大");
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Error("embedding 响应过大");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

/**
 * The embedding models a credential offers: Copilot's catalog entries of type
 * `embeddings`; a gateway's `/models` filtered to ids that look like
 * embedding models (the OpenAI list has no type field) — or the whole list
 * when none does, so an unusual naming scheme is still selectable.
 */
export async function listEmbeddingModels(
  deps: EmbeddingCallDeps,
  credential: EmbeddingCredential,
): Promise<Array<{ id: string; name?: string }>> {
  if (credential.kind === "copilot") {
    if (!deps.copilot) throw new EmbeddingUnavailableError("部署没有配置 Copilot 连接");
    const catalog: CopilotModelCatalog = await deps.copilot.listEmbeddingModels(credential.credentialId);
    return catalog.models.map((model) => ({ id: model.id, ...(model.name ? { name: model.name } : {}) }));
  }
  const secret = await gatewaySecret(deps, credential.credentialId);
  const baseUrl = normalizeProviderBaseUrl(secret.baseUrl);
  const fetcher = deps.fetch ?? safeFetch;
  let response: Response;
  try {
    response = await fetcher(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${secret.apiKey.trim()}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new CustomProviderError(502, `无法连接 Provider：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new CustomProviderError(502, `Provider 返回 HTTP ${response.status}`);
  let raw: unknown;
  try {
    raw = JSON.parse(await readLimitedText(response, MODELS_RESPONSE_LIMIT_BYTES));
  } catch {
    throw new CustomProviderError(502, "Provider 返回的模型列表不是有效 JSON");
  }
  const data = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) throw new CustomProviderError(502, "Provider 模型列表缺少 data 数组");
  const ids = [...new Set(data.flatMap((entry) =>
    entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string" ? [(entry as { id: string }).id.trim()] : []).filter(Boolean))];
  const embeddings = ids.filter((id) => /embed|bge|e5-|gte-|m3e/i.test(id));
  return (embeddings.length > 0 ? embeddings : ids).sort().map((id) => ({ id }));
}
