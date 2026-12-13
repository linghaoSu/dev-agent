import type { SkillBindingScope } from "../../api.ts";

export function projectIdValid(ref: string): boolean {
  return /^[1-9]\d*$/.test(ref) && Number(ref) <= 2_147_483_647;
}

export function groupScope(params: URLSearchParams): string | null {
  const raw = params.get("scope");
  const path = raw?.startsWith("group:") ? raw.slice(6).trim() : "";
  return path.split("/").every(part => part && part !== "." && part !== "..") ? path : null;
}

/** Scope names come from the authenticated resource, never from a bookmark. */
export function scopeSettingsLink(scope: SkillBindingScope | null, search = new URLSearchParams(), hash = "") {
  const query = new URLSearchParams(search);
  query.delete("scope");
  query.delete("label");
  let path = "/projects/manage";
  if (scope?.kind === "system") path = "/settings/system";
  if (scope?.kind === "project" && projectIdValid(scope.ref)) path = `/profile/${scope.ref}/settings`;
  if (scope?.kind === "group" && scope.ref) {
    path = "/settings/group";
    query.set("scope", `group:${scope.ref}`);
  }
  return path + (query.size ? `?${query}` : "") + hash;
}

export function legacySettingsLink(search: URLSearchParams, hash: string) {
  const group = groupScope(search);
  const raw = search.get("scope") ?? "";
  // The connection tools have always managed repositories across projects.
  const scope = hash === "#project-connection" ? null
    : group ? { kind: "group", ref: group } as const
      : raw.startsWith("project:") ? { kind: "project", ref: raw.slice(8) } as const : null;
  return scopeSettingsLink(scope, search, hash);
}

export function localSettingsReturn(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const { pathname, search = "", hash = "" } = value as Record<string, unknown>;
  if (typeof pathname !== "string" || !/^\/(tasks|dashboard|projects|profile|approvals|skills|settings)(\/|$)/.test(pathname)
    || /[\\?#\s]/.test(pathname) || pathname.split("/").includes("..") || pathname.startsWith("/settings/project")
    || typeof search !== "string" || search.includes("#") || typeof hash !== "string") return null;
  return { pathname, search, hash };
}
