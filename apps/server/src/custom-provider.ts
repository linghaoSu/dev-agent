import { isIP } from "node:net";

import type { AgentName } from "@ci-agent/shared";
import { decrypt, encrypt } from "./token-cipher.ts";
import type { AgentCredentialRecord, AgentCredentialStore, CredentialMethod } from "./store.ts";

export const CUSTOM_PROVIDER_METHODS = [
  "openai_responses",
  "openai_chat",
  "anthropic_messages",
  // Declares an OpenAI-chat-shaped gateway that should be exposed to
  // Claude/opencode as if it spoke the Anthropic Messages API. The wire
  // translation itself lives in anthropic-openai-bridge.ts; this method value
  // only marks a credential as opting into that bridge.
  "openai_chat_as_anthropic",
] as const;
export type CustomProviderMethod = typeof CUSTOM_PROVIDER_METHODS[number];

export interface CustomProviderSecret {
  baseUrl: string;
  apiKey: string;
  /**
   * Additional model ids to publish in the opencode provider config beyond
   * the one actually launched with (console-configured multi-model profile).
   * Absent/empty is today's single-model behavior.
   */
  models?: Array<{ id: string; name?: string }>;
}

export interface ProviderCatalog {
  models: Array<{ id: string; name?: string }>;
  fetchedAt: string;
}

export class CustomProviderError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = "CustomProviderError";
  }
}

export function isCustomProviderMethod(method: CredentialMethod | unknown): method is CustomProviderMethod {
  return CUSTOM_PROVIDER_METHODS.includes(method as CustomProviderMethod);
}

export function customProviderSupportsRunner(method: CustomProviderMethod, agent: AgentName): boolean {
  // Bridged: the gateway is OpenAI-shaped but exposed to Claude/opencode as
  // Anthropic-compatible via anthropic-openai-bridge.ts, so it supports the
  // same runners as a genuine anthropic_messages gateway.
  if (method === "anthropic_messages" || method === "openai_chat_as_anthropic") return agent === "claude" || agent === "opencode";
  if (method === "openai_chat") return agent === "codex" || agent === "opencode";
  return agent === "codex";
}

export function credentialSupportsRunner(
  credential: Pick<AgentCredentialRecord, "agent" | "method">,
  agent: AgentName,
): boolean {
  if (credential.method === "copilot") return agent === "codex" || agent === "claude";
  if (isCustomProviderMethod(credential.method)) return customProviderSupportsRunner(credential.method, agent);
  return credential.agent === agent;
}

/** Claude Code appends /v1/messages to its base URL. */
export function claudeAnthropicBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

export function normalizeProviderBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new CustomProviderError(400, "端点必须是有效的 http(s) URL");
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) {
    throw new CustomProviderError(400, "端点只能包含 http(s) 地址和路径");
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost") || isBlockedAddress(hostname)) {
    throw new CustomProviderError(400, "端点不能指向本机或链路本地地址");
  }
  return url.toString().replace(/\/$/, "");
}

/**
 * Exported so the request-time SSRF guard (gateway-proxy.ts's safeFetch) can
 * apply the SAME rule to the IP a hostname actually resolves to at connect
 * time — this function alone only catches an address typed in literally;
 * a hostname that resolves to a blocked IP (now, or later via DNS rebinding)
 * needs the resolved IP checked too.
 */
export function isBlockedAddress(hostname: string): boolean {
  if (!isIP(hostname)) return hostname === "metadata.google.internal";
  if (hostname === "::" || hostname === "::1" || /^(fe[89ab])/i.test(hostname)) return true;
  const parts = hostname.split(".").map(Number);
  return parts.length === 4 && (parts[0] === 0 || parts[0] === 127 || (parts[0] === 169 && parts[1] === 254));
}

function normalizeCustomProviderModels(
  models: CustomProviderSecret["models"],
): CustomProviderSecret["models"] {
  if (!models || models.length === 0) return undefined;
  const seen = new Set<string>();
  const normalized = models.flatMap((entry) => {
    const id = entry.id.trim();
    if (!id || seen.has(id)) return [];
    seen.add(id);
    return [{ id, ...(entry.name?.trim() ? { name: entry.name.trim() } : {}) }];
  });
  return normalized.length > 0 ? normalized : undefined;
}

export function encryptCustomProviderSecret(secret: CustomProviderSecret, key: Buffer | undefined): Uint8Array {
  const models = normalizeCustomProviderModels(secret.models);
  return Buffer.from(encrypt(JSON.stringify({
    baseUrl: normalizeProviderBaseUrl(secret.baseUrl),
    apiKey: secret.apiKey.trim(),
    ...(models ? { models } : {}),
  }), key), "utf8");
}

export function decryptCustomProviderSecret(
  credential: Pick<AgentCredentialRecord, "encryptedMaterial" | "method">,
  key: Buffer | undefined,
): CustomProviderSecret {
  if (!isCustomProviderMethod(credential.method) || !credential.encryptedMaterial) {
    throw new CustomProviderError(400, "该凭证不是可用的自定义 Provider");
  }
  try {
    const parsed = JSON.parse(decrypt(Buffer.from(credential.encryptedMaterial).toString("utf8"), key)) as Partial<CustomProviderSecret>;
    if (typeof parsed.baseUrl !== "string" || typeof parsed.apiKey !== "string") throw new Error("invalid shape");
    const models = Array.isArray(parsed.models)
      ? normalizeCustomProviderModels(parsed.models.flatMap((entry) =>
        entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"
          ? [{ id: (entry as { id: string }).id, name: typeof (entry as { name?: unknown }).name === "string" ? (entry as { name: string }).name : undefined }]
          : []))
      : undefined;
    return { baseUrl: normalizeProviderBaseUrl(parsed.baseUrl), apiKey: parsed.apiKey, ...(models ? { models } : {}) };
  } catch (error) {
    if (error instanceof CustomProviderError) throw error;
    throw new CustomProviderError(503, "自定义 Provider 凭证无法解密");
  }
}

export async function discoverCustomProviderModels(
  method: CustomProviderMethod,
  input: CustomProviderSecret,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderCatalog> {
  const baseUrl = normalizeProviderBaseUrl(input.baseUrl);
  const apiKey = input.apiKey.trim();
  if (!apiKey) throw new CustomProviderError(400, "API Key 不能为空");
  const headers: Record<string, string> = method === "anthropic_messages"
    ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
    : { authorization: `Bearer ${apiKey}` };
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/models`, { headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    throw new CustomProviderError(502, `无法连接 Provider：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new CustomProviderError(502, `Provider 返回 HTTP ${response.status}`);
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (contentLength > 2 * 1024 * 1024) throw new CustomProviderError(502, "Provider 模型列表响应过大");
  let raw: unknown;
  try {
    raw = JSON.parse(await readResponseText(response));
  } catch (error) {
    if (error instanceof CustomProviderError) throw error;
    throw new CustomProviderError(502, "Provider 返回的模型列表不是有效 JSON");
  }
  const data = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) throw new CustomProviderError(502, "Provider 模型列表缺少 data 数组");
  const seen = new Set<string>();
  const models = data.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const { id, display_name: displayName } = entry as { id?: unknown; display_name?: unknown };
    if (typeof id !== "string") return [];
    const model = id.trim();
    if (!model || model.length > 128 || /[\s"'\\]/.test(model) || seen.has(model)) return [];
    seen.add(model);
    return [{ id: model, ...(typeof displayName === "string" && displayName.trim() ? { name: displayName.trim() } : {}) }];
  });
  if (models.length === 0) throw new CustomProviderError(502, "Provider 未返回可用模型");
  return { models, fetchedAt: new Date().toISOString() };
}

async function readResponseText(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 2 * 1024 * 1024) {
      await reader.cancel();
      throw new CustomProviderError(502, "Provider 模型列表响应过大");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

/**
 * A minimal (`max_tokens: 1`) real inference call against ONE named model —
 * the thing `discoverCustomProviderModels` cannot tell you. A provider's
 * `/models` listing an id is not proof that id can actually run: permission
 * scoping, deployment routing, or a stale catalog entry can all make the id
 * 404 or 403 on the very endpoint a launch would use. This hits that same
 * endpoint (chat/completions, responses, or messages, matching `method`) so a
 * "验证连接" success means the model is launch-ready, not just listed.
 */
export async function probeCustomProviderModel(
  method: CustomProviderMethod,
  input: CustomProviderSecret,
  model: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const baseUrl = normalizeProviderBaseUrl(input.baseUrl);
  const apiKey = input.apiKey.trim();
  // `openai_chat_as_anthropic`'s upstream IS an OpenAI chat endpoint — the
  // Anthropic shape only exists after our own bridge translates it
  // (anthropic-openai-bridge.ts / gateway-proxy.ts). Probing it must hit the
  // same upstream a real launch does, so it shares the `openai_chat` branch,
  // not the genuine `anthropic_messages` one.
  const { path, headers, body } = method === "anthropic_messages"
    ? {
      path: "/messages",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
    }
    : method === "openai_responses"
      ? {
        path: "/responses",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model, max_output_tokens: 1, input: "ping" }),
      }
      : {
        path: "/chat/completions",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
      };
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}${path}`, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new CustomProviderError(502, `无法连接 Provider：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 500);
    throw new CustomProviderError(502, `模型 ${model} 探测失败：HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
  }
}

export async function loadCustomProvider(
  store: Pick<AgentCredentialStore, "getCredential">,
  credentialId: string,
  key: Buffer | undefined,
): Promise<{ method: CustomProviderMethod; secret: CustomProviderSecret }> {
  const credential = await store.getCredential(credentialId);
  if (!credential || !isCustomProviderMethod(credential.method)) {
    throw new CustomProviderError(404, "自定义 Provider 凭证不存在");
  }
  if (credential.disabledReason !== undefined) {
    throw new CustomProviderError(409, "该凭证已被停用");
  }
  return { method: credential.method, secret: decryptCustomProviderSecret(credential, key) };
}
