import type { SkillPackageManifest } from "./package.ts";

export type SkillSourceKind = "git" | "dir" | "npm";
export type SkillSourceStatus = "active" | "delisted";
/** Owner of a global package; personal and group packages use the registrant's GitLab username. */
export const SYSTEM_SKILL_OWNER = "system";
/** Who a package belongs to (D10, D14). */
export type SkillSourceScope = "global" | "group" | "personal";
/** How long a deleted package's name stays reserved (D10). */
export const DELETED_NAME_RESERVATION_MS = 30 * 24 * 60 * 60 * 1000;

export interface SkillSourceRecord {
  name: string;
  /** Minted at registration; changes when a released name is re-registered. */
  incarnation: string;
  /** Bumped on every location / ref / subdir change. */
  generation: number;
  owner: string;
  /** Set for personal packages only: the owner's immutable GitLab user id. */
  ownerUserId?: number;
  /** Set for group packages only: the GitLab group `full_path` that owns the package (D14). */
  ownerGroupPath?: string;
  /**
   * Set when the package is one plugin of a marketplace source (D18): the
   * `name` of the repository's `.claude-plugin/marketplace.json`.
   */
  marketplaceName?: string;
  /** The plugin's `name` in marketplace.json; set together with `marketplaceName`. */
  pluginName?: string;
  kind: SkillSourceKind;
  /** git: clone URL; dir: absolute server path; npm: package name. */
  location: string;
  /** git: branch or tag; npm: dist-tag or exact version (default `latest`); absent for dir. */
  ref?: string;
  /** Package root inside the source, e.g. `gitlab-helper`; absent means the source root. */
  subdir?: string;
  description?: string;
  visibility: "public";
  status: SkillSourceStatus;
  /** The published version: commit sha (git), content digest (dir), or exact version (npm). */
  currentSha?: string;
  manifest?: SkillPackageManifest;
  lastSyncedAt?: string;
  lastError?: string;
  deletedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type CreateSkillSourceInput = Pick<
  SkillSourceRecord,
  | "name"
  | "owner"
  | "ownerUserId"
  | "ownerGroupPath"
  | "marketplaceName"
  | "pluginName"
  | "kind"
  | "location"
  | "ref"
  | "subdir"
  | "description"
>;

export type SkillSourcePatch = Partial<Pick<
  SkillSourceRecord,
  "location" | "ref" | "subdir" | "description" | "status" | "currentSha" | "manifest" | "lastSyncedAt" | "lastError" | "deletedAt"
>> & {
  /** Only apply the patch if the source is still at this generation (sync results). */
  expectGeneration?: number;
  /** Explicitly clear these optional fields (a patch value of undefined means "unchanged"). */
  clear?: readonly ("ref" | "subdir" | "description" | "lastError" | "deletedAt")[];
};

/** Group packages first: their `owner` is the registrant, not "system". */
export function skillSourceScope(source: Pick<SkillSourceRecord, "owner" | "ownerGroupPath">): SkillSourceScope {
  if (source.ownerGroupPath) return "group";
  return source.owner === SYSTEM_SKILL_OWNER ? "global" : "personal";
}

/**
 * The packages of one marketplace registration (D18) share kind, location,
 * owner and marketplace name; this key groups them. The ref is left out so a
 * branch change applied member by member never splits the group.
 */
export function marketplaceGroupKey(
  source: Pick<SkillSourceRecord, "kind" | "location" | "owner" | "ownerUserId" | "ownerGroupPath" | "marketplaceName">,
): string | undefined {
  if (!source.marketplaceName) return undefined;
  const scope = skillSourceScope(source);
  const owner = scope === "global"
    ? "global"
    : scope === "group" ? `group:${source.ownerGroupPath!.toLowerCase()}` : `user:${source.ownerUserId ?? source.owner}`;
  return JSON.stringify([source.kind, source.location, owner, source.marketplaceName]);
}

export type SkillImportScopeKind = "project" | "group" | "user";

export interface SkillImportScope {
  scopeKind: SkillImportScopeKind;
  scopeRef: string;
}

export interface SkillImportRecord extends SkillImportScope {
  id: string;
  sourceName: string;
  importedByUserId?: number;
  createdAt: string;
}

export class SkillSourceConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillSourceConflictError";
  }
}

/** A skill reference with an optional version pin (D10/Q14). */
export interface SkillRef {
  /** `<package>:<skill>` */
  skill: string;
  /** The package incarnation at bind time; a re-registered name no longer matches. */
  incarnation?: string;
  /** Set when bound to someone else's personal package; absent follows the package's ref. */
  pinnedSha?: string;
  /**
   * Role slots only: guidance the binder adds on top of the skill (D19). Same
   * limits as a slot's text methodology. It belongs to this layer's binding,
   * so a nearer layer's value replaces skill and text together.
   */
  text?: string;
}

/**
 * A methodology written for a role slot instead of binding a skill
 * (D17). It replaces the slot's generic methodology exactly as a bound skill
 * does; the slot's contract still follows it and wins on conflict.
 */
export interface SlotTextPrompt {
  text: string;
}

/** Upper bound on a slot's text methodology, in characters. */
export const SLOT_TEXT_PROMPT_MAX_LENGTH = 8192;

/**
 * What one layer puts in a role slot: a skill (optionally with supplementary
 * text, D19) or a text methodology on its own.
 */
export type SlotBindingValue = SkillRef | SlotTextPrompt;

/** A text methodology on its own; a skill carrying supplementary text is a SkillRef. */
export function isSlotTextPrompt(value: unknown): value is SlotTextPrompt {
  return Boolean(value) && typeof value === "object" &&
    typeof (value as { text?: unknown }).text === "string" &&
    typeof (value as { skill?: unknown }).skill !== "string";
}

export function isSkillRef(value: unknown): value is SkillRef {
  return Boolean(value) && typeof value === "object" && typeof (value as { skill?: unknown }).skill === "string";
}

export type SkillBindingScopeKind = "project" | "group" | "system";

export interface SkillBindingScope {
  scopeKind: SkillBindingScopeKind;
  /** Absent for system. */
  scopeRef?: string;
}

export type ExtraSkillEntry = SkillRef | { remove: string };

export interface SkillBindingRecord extends SkillBindingScope {
  id: string;
  /**
   * Role slot id → bound skill or text methodology. Explicit `null` means
   * "unbound at this layer, stop inheriting".
   */
  roles: Record<string, SlotBindingValue | null>;
  extraSkills: ExtraSkillEntry[];
  updatedByUserId?: number;
  createdAt: string;
  updatedAt: string;
}

export type SkillBindingInput = Pick<SkillBindingRecord, "roles" | "extraSkills">;
