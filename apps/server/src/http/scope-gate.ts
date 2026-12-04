/**
 * Scope parsing and the manager allowlist, shared by every route family that
 * addresses a project / group / system scope. Keeping one copy matters because
 * the values produced here are matched by exact string equality at resolution
 * time (P2-1), so a divergence between two routes is silent until a binding or
 * preference mysteriously stops applying.
 */

import { isUsernameInList } from "./credentials.ts";
import { DEVELOPER_ACCESS } from "./gitlab-project-connect.ts";

/**
 * Access floor for credential bindings, run preferences and the scope picker.
 * Developer, not Maintainer: these settings only decide which of the caller's
 * OWN credentials a scope's tasks may use and how they run — nothing about the
 * project itself changes. Repository onboarding (adding the bot, editing
 * hooks) mutates the project and keeps its own Maintainer gate in
 * gitlab-project-connect.ts.
 */
export const SCOPE_SETTINGS_ACCESS = DEVELOPER_ACCESS;
export const SCOPE_SETTINGS_ACCESS_LABEL = "Developer";

export class ScopeGateError extends Error {
  constructor(readonly statusCode: number, message: string, readonly code: string) {
    super(message);
  }
}

/**
 * `String(Number(raw))` rather than the raw text: P2-1 builds its project
 * candidate as `String(projectId)`, and a `"007"` written verbatim would match
 * nothing at resolution time while every write and list still looked healthy.
 */
export function parseProjectId(raw: string | undefined): string {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ScopeGateError(400, "项目 id 必须是正整数", "invalid_request");
  }
  return String(parsed);
}

/**
 * Kept byte-identical to GitLab's own `path_with_namespace` (no lowercasing):
 * P2-1 matches candidates by exact string equality against values read from the
 * GitLab API, and a typo'd path is caught at write time by the membership gate.
 */
export function parseGroupPath(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/^\/+|\/+$/g, "");
  const invalid = trimmed === ""
    || trimmed.includes("//")
    || trimmed.includes("\\")
    || trimmed.split("/").some((segment) => segment.trim() === "");
  if (invalid) throw new ScopeGateError(400, "group 路径无效", "invalid_request");
  return trimmed;
}

export function isAgentAuthManager(username: string, managers: readonly string[] | undefined): boolean {
  return isUsernameInList(username, managers);
}
