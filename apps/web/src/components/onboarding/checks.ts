import { isCodingAgentAddon } from "@ci-agent/shared";
import type { ConsoleAddon, ProjectConnectConfig, ProjectConnectPreviewItem, ProjectEffectiveSettings } from "../../api.ts";
import { projectIdValid } from "../../views/settings/scope-links.ts";
import type { TaskLocale } from "../task-i18n.ts";

export type Permission = "connect" | "binding" | "view" | "bot";

/** Copy one exact project reference only, never a search term, URL credentials or query string. */
export function projectReference(input: string, gitlabUrl?: string) {
  let path = input.trim();
  if (projectIdValid(path)) return "#" + path;
  if (path.includes("://")) {
    if (!gitlabUrl) return;
    try {
      const url = new URL(path);
      const base = new URL(gitlabUrl);
      const prefix = base.pathname.replace(/\/+$/, "") + "/";
      if (url.origin !== base.origin || url.username || url.password || !url.pathname.startsWith(prefix)) return;
      path = url.pathname.slice(prefix.length);
    } catch { return; }
  }
  const parts = path.replace(/\/$/, "").replace(/\.git$/, "").split("/");
  if (parts.length >= 2 && parts.every(part => /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(part))) return parts.join("/");
}

export function accessRequest(project: string, permission: Permission, locale: TaskLocale) {
  const en = locale === "en";
  switch (permission) {
    case "connect": return en ? `Please have a Maintainer check the connection for ${project}.` : `请由 Maintainer 核对并接入项目 ${project}。`;
    case "binding": return en ? `Please grant Developer access to bind a credential to ${project}.` : `请授予项目 ${project} 的 Developer 权限，以便绑定凭证。`;
    case "view": return en ? `Please grant Reporter access to view reviews for ${project}.` : `请授予项目 ${project} 的 Reporter 权限，以便查看审查结果。`;
    case "bot": return en ? `Please grant the review bot Developer access to ${project}.` : `请授予审查机器人项目 ${project} 的 Developer 权限。`;
  }
}

/** Same absolute path used by GitLabUserAuth.callbackUrl. The registration itself is not readable. */
export function siteCheck(config: ProjectConnectConfig | undefined, origin: string) {
  if (!config) return;
  try {
    const callback = new URL("/api/auth/gitlab/callback", config.publicBaseUrl);
    if (!["http:", "https:"].includes(callback.protocol) || callback.username || callback.password) return;
    return { callback: callback.href, originDiffers: callback.origin !== origin };
  } catch { return; }
}

export function connectionIssue(connection?: ProjectConnectPreviewItem | null, code = connection?.code) {
  if (code === "insufficient_permission") return "permission";
  if (code === "project_not_found") return "visibility";
  if (code === "oauth_required") return "oauth";
  if (code?.startsWith("bot_")) return "identity";
  if (!connection || connection.status === "unknown") return "unconfirmed";
  if (connection.missing.includes("bot_access")) return "bot";
  if (connection.missing.length) return "webhook";
}

export function addonReview(agent: unknown, addons: ConsoleAddon[], backend: ProjectEffectiveSettings["addonReviewBackend"], locale: TaskLocale) {
  if (!isCodingAgentAddon(agent)) return;
  const en = locale === "en";
  const addon = addons.find(item => item.id === agent);
  const operations = backend && addon?.capabilities?.[backend];
  if (!addon || !operations) return {
    ready: false,
    note: en ? "The project route or Agent capabilities could not be confirmed. Check the default Agent and ask an administrator to confirm the route."
      : "当前项目的首评后端或 Agent 能力暂无法确认。请核对默认 Agent，并联系平台管理员检查项目路由。",
  };
  const name = backend === "docker" ? "Docker" : "Substrate";
  if (!operations.includes("review")) return {
    ready: false,
    note: en ? `${name} does not offer reviews for ${addon.displayName}. Change the default Agent or ask an administrator to check the review image and allowed operations.`
      : `${name} 未为 ${addon.displayName} 开启审查。请更换默认 Agent，或联系管理员检查评审镜像和允许的操作。`,
  };
  const unavailable = [
    !operations.includes("implementation") && (en ? "implementation" : "实施"),
    !operations.includes("session") && (en ? "sessions" : "会话"),
  ].filter(Boolean).join(en ? " or " : "、");
  return {
    ready: true,
    note: (en ? `${name} supports assigned first reviews and /review.` : `${name} 支持指派首评和 /review。`)
      + (unavailable ? (en ? ` This Agent cannot run ${unavailable} on this backend.` : `此 Agent 在该后端未开启${unavailable}。`) : ""),
  };
}
