/**
 * 服务端访问模型上游的出站（consolidation-plan-2026-11 阶段二 2.8 N1）：GitHub 登录与 Copilot 令牌交换、目录、推理转发、
 * embedding，以及之后的 OpenAI 上游，都用这里给出的 fetch。部署设了 SERVER_EGRESS_PROXY 时经 SOCKS5 代理；没设时就是
 * 全局 fetch 本身（同一个引用），与以前逐字节相同。
 *
 * 只给模型上游用：自定义网关的上游（safeFetch，常见为内网地址）、GitLab、数据库与 AX 仍直连，不读这里。
 * 代理地址只在变量里，认证凭据只在私有文件里（SERVER_EGRESS_PROXY_AUTH_FILE，一行 `username:password`），
 * 启动时读一次；文件缺失或格式不对时启动失败，不静默直连。报错不带文件内容，也不带代理地址。
 */
import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { Socks5ProxyAgent } from "undici";

import type { AppConfig } from "./config.ts";

export interface ModelUpstream {
  /** The fetch model-upstream callers use; the global `fetch` itself when no proxy is configured. */
  fetch: typeof fetch;
  /** Values the operator log redactor must hide: the proxy password when an auth file is configured. */
  redactionSecrets: string[];
}

/** SOCKS5 username / password auth (RFC 1929) carries each in at most 255 bytes. */
const SOCKS5_AUTH_FIELD_MAX_BYTES = 255;
const AUTH_FILE_MAX_BYTES = 4096;

/** Reads the auth file without following a symlink; undefined when it does not exist. */
async function readAuthFile(file: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("SERVER_EGRESS_PROXY_AUTH_FILE cannot be safely opened");
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > AUTH_FILE_MAX_BYTES) throw new Error("SERVER_EGRESS_PROXY_AUTH_FILE is not a small regular file");
    return (await handle.readFile()).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** `username:password` on one line (a trailing newline allowed); split at the first colon. */
export function parseEgressProxyAuth(content: string): { username: string; password: string } {
  const line = content.replace(/[\r\n]+$/, "");
  const colon = line.indexOf(":");
  const username = colon > 0 ? line.slice(0, colon) : "";
  const password = colon > 0 ? line.slice(colon + 1) : "";
  if (!username || !password || /[\0\r\n]/.test(line) ||
      Buffer.byteLength(username) > SOCKS5_AUTH_FIELD_MAX_BYTES || Buffer.byteLength(password) > SOCKS5_AUTH_FIELD_MAX_BYTES) {
    throw new Error("SERVER_EGRESS_PROXY_AUTH_FILE must hold one line `username:password` (each at most 255 bytes)");
  }
  return { username, password };
}

export async function createModelUpstream(
  config: Pick<AppConfig, "serverEgressProxy">,
  deps: { readFile?: (file: string) => Promise<string | undefined> } = {},
): Promise<ModelUpstream> {
  const proxy = config.serverEgressProxy;
  if (!proxy) return { fetch, redactionSecrets: [] };
  let auth: { username: string; password: string } | undefined;
  if (proxy.authFile) {
    const content = await (deps.readFile ?? readAuthFile)(proxy.authFile);
    if (content === undefined) throw new Error("SERVER_EGRESS_PROXY_AUTH_FILE does not exist");
    auth = parseEgressProxyAuth(content);
  }
  const dispatcher = new Socks5ProxyAgent(proxy.url, auth ?? {});
  // Same pattern as gateway-proxy.ts safeFetch: the global fetch with an undici dispatcher.
  const proxied: typeof fetch = (input, init) => fetch(input, { ...init, dispatcher } as RequestInit);
  return { fetch: proxied, redactionSecrets: auth ? [auth.password] : [] };
}
