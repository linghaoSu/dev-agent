/**
 * Pure helpers for the skill packages pages (redesign brief §4–§10): owner
 * labels, the list's marketplace grouping and filters, each package's state,
 * and links to the settings page a binding lives on.
 */
import {
  relativeTime,
} from "../../components/shared.ts";
import {
  shortVersion,
  type SkillBindingScope,
  type SkillPackage,
  type SkillPackageReferenceDetail,
  type SkillPackageScope,
} from "../../api.ts";

/** "new" is both a valid package name and the registration route. */
export function skillPackagePath(name: string): string {
  return name === "new" ? "/skills/package/new" : `/skills/${encodeURIComponent(name)}`;
}

/** Who a package belongs to, as the list, search results and binding picker show it. */
export function skillOwnerLabel(item: { scope: SkillPackageScope; owner: string; ownerGroupPath: string | null }): string {
  if (item.scope === "global") return "全局";
  if (item.scope === "group") return `group ${item.ownerGroupPath ?? ""}`;
  return `@${item.owner}`;
}

/** One list entry: a package on its own, or every package of one marketplace registration. */
export type ListRow = { kind: "package"; item: SkillPackage } | { kind: "group"; groupId: string; members: SkillPackage[] };

/** Folds the packages of each marketplace registration into one group, at the place of its first package. */
export function listRows(packages: readonly SkillPackage[]): ListRow[] {
  const rows: ListRow[] = [];
  const groups = new Map<string, SkillPackage[]>();
  for (const item of packages) {
    const groupId = item.marketplace?.groupId;
    if (!groupId) {
      rows.push({ kind: "package", item });
      continue;
    }
    const members = groups.get(groupId);
    if (members) {
      members.push(item);
      continue;
    }
    const created = [item];
    groups.set(groupId, created);
    rows.push({ kind: "group", groupId, members: created });
  }
  for (const row of rows) {
    if (row.kind === "group") row.members.sort((a, b) => a.name.localeCompare(b.name));
  }
  return rows;
}

/** The list's ownership filter (brief §4.3); "mine" is anything the caller may manage. */
export type OwnerFilter = "all" | "manage" | "group" | "global" | "imported";

export const OWNER_FILTERS: ReadonlyArray<{ id: OwnerFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "manage", label: "我管理的" },
  { id: "group", label: "group" },
  { id: "global", label: "全局" },
  { id: "imported", label: "已引入" },
];

/**
 * Whether a package passes the filter. A personal package the caller cannot
 * manage is on the list only because it was imported.
 */
export function matchesOwner(item: SkillPackage, filter: OwnerFilter): boolean {
  switch (filter) {
    case "all": return true;
    case "manage": return item.canManage;
    case "group": return item.scope === "group";
    case "global": return item.scope === "global";
    case "imported": return item.scope === "personal" && !item.canManage;
  }
}

/** Case-insensitive match on the package name, description, and its skills' names and descriptions. */
export function matchesText(item: SkillPackage, text: string): boolean {
  const needle = text.trim().toLowerCase();
  if (!needle) return true;
  return [item.name, item.description ?? "", item.marketplace?.name ?? "", ...item.skills.flatMap((skill) => [skill.name, skill.description ?? ""])]
    .some((value) => value.toLowerCase().includes(needle));
}

/** A package the caller should act on: a failed sync, a pin behind the current version, or delisted while still bound. */
export function needsAttention(item: SkillPackage): boolean {
  return Boolean(item.lastError) ||
    (item.outdatedPinCount ?? 0) > 0 ||
    (item.status === "delisted" && (item.referenceCount ?? 0) > 0);
}

export type PackageTone = "synced" | "syncing" | "sync_failed" | "pending" | "delisted" | "upgrade" | "deleted";

/** The status chip and its one-line explanation (brief §10). */
export function packageState(item: SkillPackage, options: { syncing?: boolean; now?: number } = {}): { tone: PackageTone; label: string; detail: string } {
  const now = options.now ?? Date.now();
  if (item.deletedAt) {
    return { tone: "deleted", label: "已删除", detail: `包名保留到 ${reservedUntil(item.deletedAt).toLocaleDateString("zh-CN")}` };
  }
  if (options.syncing) return { tone: "syncing", label: "同步中", detail: "由你刚刚发起" };
  if (item.status === "delisted") {
    const bound = item.referenceCount ?? 0;
    return { tone: "delisted", label: "已下架", detail: bound > 0 ? `仍被 ${bound} 处绑定` : "技能不再加载" };
  }
  if (item.lastError) {
    return {
      tone: "sync_failed",
      label: "同步失败",
      detail: item.currentSha ? `仍在使用 ${shortVersion(item.currentSha)}` : firstLine(item.lastError),
    };
  }
  if (!item.currentSha) return { tone: "pending", label: "待同步", detail: "同步后才能绑定" };
  if ((item.outdatedPinCount ?? 0) > 0) {
    return { tone: "upgrade", label: "有新版本", detail: `${item.outdatedPinCount} 处锁定在旧版本` };
  }
  return { tone: "synced", label: "已同步", detail: item.lastSyncedAt ? `${relativeTime(item.lastSyncedAt, now)}同步` : "已同步" };
}

/** A soft-deleted package's name is free again 30 days after the delete (D10). */
export function reservedUntil(deletedAt: string): Date {
  return new Date(new Date(deletedAt).getTime() + 30 * 24 * 60 * 60 * 1000);
}

/** Share of the 30-day reservation already used, 0–1. */
export function reservationProgress(deletedAt: string, now: number = Date.now()): number {
  const total = 30 * 24 * 60 * 60 * 1000;
  return Math.min(1, Math.max(0, (now - new Date(deletedAt).getTime()) / total));
}

export function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim() !== "")?.trim() ?? text.trim();
}

/** How a package follows its source (D15). */
export function versionRule(item: SkillPackage): string {
  if (item.kind === "npm" && item.ref && /^\d+\.\d+\.\d+/.test(item.ref)) return "固定版本";
  if (item.scope === "personal" && !item.canManage) return "别人的包：绑定时锁定";
  return item.ref ? `跟随 ${item.ref}` : "跟随默认分支";
}

/**
 * A source address for one line: scheme dropped, the middle of a long path
 * folded into `…` so the host and the last two segments stay readable.
 */
export function compactLocation(item: Pick<SkillPackage, "kind" | "location">): string {
  if (item.kind === "npm") return item.location;
  const bare = item.location.replace(/^https?:\/\//, "");
  const parts = bare.split("/");
  if (parts.length <= 4) return bare;
  return [parts[0], "…", ...parts.slice(-2)].join("/");
}

/** "评审 · group fe" style label of a binding scope. */
export function scopeLabel(reference: Pick<SkillPackageReferenceDetail, "scopeKind" | "scopeRef" | "projectPath">): string {
  if (reference.scopeKind === "system") return "系统层";
  if (reference.scopeKind === "group") return `group ${reference.scopeRef ?? ""}`;
  return `项目 ${reference.projectPath || reference.scopeRef || ""}`;
}

export function bindingScopeOf(reference: Pick<SkillPackageReferenceDetail, "scopeKind" | "scopeRef">): SkillBindingScope {
  if (reference.scopeKind === "system") return { kind: "system" };
  return { kind: reference.scopeKind, ref: reference.scopeRef ?? "" };
}

/**
 * The settings page holding a scope's slot bindings, focused on one slot and
 * optionally pre-filling a skill there as an unsaved draft (brief §9).
 */
export function settingsLink(
  scope: SkillBindingScope,
  options: { label?: string; slot?: string; skill?: string } = {},
): string {
  const params = new URLSearchParams();
  if (scope.kind !== "system") {
    params.set("scope", `${scope.kind}:${scope.ref}`);
    if (options.label) params.set("label", options.label);
  }
  if (options.slot) params.set("slot", options.slot);
  if (options.skill) params.set("skill", options.skill);
  const query = params.toString();
  return `/settings/${scope.kind === "system" ? "system" : "project"}${query ? `?${query}` : ""}#skill-binding`;
}

export const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short", timeZone: "Asia/Shanghai" });

/** Fields of the source settings form; absent means the user has not touched it. */
export type SourceEdits = Partial<Record<"location" | "ref" | "subdir" | "description", string>>;

/** What the source settings form shows for a field: the user's edit, else the package's current value. */
export function sourceFieldValue(item: Pick<SkillPackage, "location" | "ref" | "subdir" | "description">, edits: SourceEdits, field: keyof SourceEdits): string {
  return edits[field] ?? item[field] ?? "";
}

/**
 * The PATCH for the source settings form: only fields the user edited and
 * that differ from the package as it is now. Untouched fields are never sent,
 * so a branch changed elsewhere meanwhile (the 改分支 dialog) is not written
 * back to its old value. A marketplace package edits its description only.
 */
export function sourcePatch(
  item: Pick<SkillPackage, "location" | "ref" | "subdir" | "description" | "marketplace">,
  edits: SourceEdits,
): { location?: string; ref?: string | null; subdir?: string | null; description?: string | null } {
  const patch: { location?: string; ref?: string | null; subdir?: string | null; description?: string | null } = {};
  const changed = (field: keyof SourceEdits) => edits[field] !== undefined && edits[field]!.trim() !== (item[field] ?? "");
  if (!item.marketplace) {
    if (changed("location")) patch.location = edits.location!.trim();
    if (changed("ref")) patch.ref = edits.ref!.trim() || null;
    if (changed("subdir")) patch.subdir = edits.subdir!.trim() || null;
  }
  if (changed("description")) patch.description = edits.description!.trim() || null;
  return patch;
}
