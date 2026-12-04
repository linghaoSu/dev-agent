/**
 * Skill package registry (prompt-skill-separation-plan §2.3d, D10).
 *
 * - Administrators register **global** packages (`owner = "system"`); any
 *   signed-in user registers **personal** packages (`owner = <username>`);
 *   a group's Maintainers register **group** packages (`ownerGroupPath`, D14).
 * - Package names are globally unique; a deleted package's name stays
 *   reserved for 30 days so nobody can re-register it to impersonate it.
 * - Every package is public. Listing defaults to global packages, the
 *   caller's own, and the packages of the scope's group chain; everything
 *   else is reachable through search and imports.
 * - Only the owner (or an administrator) edits, syncs, or deletes a personal
 *   package; a group package needs Maintainer on its group (or an
 *   administrator). Only an administrator delists one.
 */
import { skillSourceNameReleased, type SkillRegistryStore } from "../store.ts";
import { SKILL_ROLES, skillRoleById } from "../skill-roles.ts";
import { parseQualifiedSkill, SkillPackageError, validatePackageName, validatePackageSubdir, type SkillManifestEntry } from "./package.ts";
import {
  MARKETPLACE_MANIFEST_PATH,
  marketplacePackageName,
  marketplacePrefixOf,
  type MarketplacePlugin,
  type SkillMarketplace,
} from "./marketplace.ts";
import { groupOwnsScope, mergeSkillBindings } from "./resolver.ts";
import {
  assertNpmPackageName,
  assertNpmRef,
  isSkillVersionId,
  type OpenedSkillSource,
  type SkillStore,
  type SkillSyncResult,
} from "./store.ts";
import {
  DELETED_NAME_RESERVATION_MS,
  isSkillRef,
  isSlotTextPrompt,
  marketplaceGroupKey,
  SLOT_TEXT_PROMPT_MAX_LENGTH,
  skillSourceScope,
  SYSTEM_SKILL_OWNER,
  type CreateSkillSourceInput,
  type SkillBindingInput,
  type SkillBindingRecord,
  type SkillBindingScope,
  type SkillImportScope,
  type SkillRef,
  type SkillSourceKind,
  type SkillSourceRecord,
  type SlotBindingValue,
} from "./types.ts";

export interface SkillActor {
  userId: number;
  username: string;
  isAdmin: boolean;
  /**
   * The actor's GitLab access level in a group (inherited membership
   * included). Needed only for group packages; absent means no group access.
   */
  groupAccessLevel?: (groupPath: string) => Promise<number | "unavailable">;
}

/** GitLab Maintainer: manages a group's packages (D14). Binding writes need only Developer (D19). */
export const GROUP_PACKAGE_MANAGER_ACCESS = 40;
/** GitLab Developer: sees a group's packages on the packages page. */
const GROUP_PACKAGE_MEMBER_ACCESS = 30;

/**
 * Ownership is the immutable GitLab user id. `owner` is the username at
 * registration time and is for display only: usernames can be renamed and
 * then re-claimed by someone else.
 */
export function ownsSkillSource(
  actor: Pick<SkillActor, "userId">,
  source: Pick<SkillSourceRecord, "owner" | "ownerUserId" | "ownerGroupPath">,
): boolean {
  return skillSourceScope(source) === "personal" && source.ownerUserId !== undefined && source.ownerUserId === actor.userId;
}

export class SkillRegistryError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly code: string,
    /** Extra fields for the response body, e.g. the scopes that block a purge. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SkillRegistryError";
  }
}

/** A binding row that still names a package, by slot and by extra skill. */
export interface SkillSourceReference extends SkillBindingScope {
  slots: string[];
  extraSkills: string[];
}

/** One slot or on-demand skill entry naming a package, with the version it is pinned to. */
export interface SkillReferenceEntry {
  /** A role slot id; absent for an on-demand (extra) skill. */
  role?: string;
  skill: string;
  pinnedSha?: string;
}

/** A binding row that names a package, entry by entry (the packages page's "where bound"). */
export interface SkillSourceReferenceDetail extends SkillBindingScope {
  slots: SkillReferenceEntry[];
  extraSkills: SkillReferenceEntry[];
}

/** Who holds a package name, as the registration preview shows it. */
export interface SkillNameHolder {
  name: string;
  scope: "global" | "personal" | "group";
  owner: string;
  ownerGroupPath?: string;
}

/**
 * Whether a package name can be registered now. `restorable` is this same
 * marketplace registration's own soft-deleted package, which registering
 * again brings back; `reserved` is someone's soft delete inside its 30 days.
 */
export type SkillNameStatus =
  | { state: "available" }
  | { state: "restorable" }
  | { state: "invalid"; message: string }
  | { state: "duplicate" }
  | { state: "taken"; holder: SkillNameHolder }
  | { state: "reserved"; holder: SkillNameHolder; reservedUntil: string; canPurge: boolean };

/** One plugin of an inspected marketplace, or the single package of a plain source. */
export interface InspectedPackage {
  /** marketplace.json's plugin name; absent for a single package. */
  plugin?: string;
  description?: string;
  subdir?: string;
  /** The package name it would register as; absent when none can be formed. */
  packageName?: string;
  /** False for a reference-only plugin (no `skills/`): it is never registered. */
  hasSkills: boolean;
  skills: SkillManifestEntry[];
  warnings: string[];
  /** Why the subtree would not publish (layout or frontmatter); registering still records the error. */
  error?: string;
  nameStatus?: SkillNameStatus;
}

/** A dry run of a registration: what would be registered, without fetching into the store. */
export interface SkillSourceInspection {
  kind: "marketplace" | "package";
  /** The fetched commit sha or npm version. */
  fetchedVersion: string;
  /** The name the user typed, or one suggested from the source: the package name, or a marketplace's prefix. */
  name: string;
  marketplace?: {
    name: string;
    warnings: string[];
    /** Set when this owner already registered the same marketplace; it is synced instead. */
    registeredAs?: string;
  };
  packages: InspectedPackage[];
  /** Registering as-is would succeed: every name that would be created is free. */
  registrable: boolean;
}

/** Inspecting a source gives up after this long; the fetch is cleaned up when it finishes. */
export const SKILL_INSPECT_TIMEOUT_MS = 30_000;

export interface RegisterSkillSourceInput {
  name: string;
  scope: "global" | "personal" | "group";
  /** Required for `scope: "group"`: the owning group's `full_path`. */
  groupPath?: string;
  kind: SkillSourceKind;
  location: string;
  ref?: string;
  subdir?: string;
  description?: string;
}

/** Who a package belongs to; enough to pick the credential it may clone with. */
type SkillSourceOwner = Pick<SkillSourceRecord, "owner" | "ownerUserId" | "ownerGroupPath">;
/** Where a package is fetched from, and by whom; shared by every package of one marketplace. */
type SkillSourceOrigin = SkillSourceOwner & Pick<SkillSourceRecord, "kind" | "location" | "ref">;

/** One registration of a marketplace source (D18). */
export interface MarketplaceRegistration {
  marketplaceName: string;
  prefix: string;
  /** One package per usable plugin; a plugin whose first publish failed carries `lastError`. */
  sources: SkillSourceRecord[];
  /** Plugins left out (no `skills/`, unusable name) and why. */
  warnings: string[];
}

/** What a marketplace sync did to each plugin package. */
export interface MarketplaceSyncSummary {
  marketplaceName: string;
  synced: string[];
  /** New plugins registered (or removed ones that came back) on this sync. */
  added: string[];
  /** Packages soft-deleted because their plugin left marketplace.json. */
  removed: string[];
  failed: Array<{ name: string; error: string }>;
  warnings: string[];
}

export type RegisteredSkillSource = SkillSourceRecord & { marketplace?: MarketplaceRegistration };
export type SyncedSkillSource = SkillSourceRecord & { marketplaceSync?: MarketplaceSyncSummary };

export interface SkillSearchHit {
  source: SkillSourceRecord;
  skill: SkillManifestEntry;
}

export interface SkillRegistryDeps {
  store: Pick<
    SkillRegistryStore,
    | "getSkillSource"
    | "listSkillSources"
    | "createSkillSource"
    | "updateSkillSource"
    | "deleteSkillSource"
    | "listAllSkillBindings"
    | "listSkillImports"
    | "addSkillImport"
    | "removeSkillImport"
  >;
  skillStore: Pick<SkillStore, "sync" | "open" | "assertAllowedGitUrl" | "removePackage">;
  /**
   * Git credential for a sync. Global and group packages may use the bot
   * token (they belong to no single person); a personal package may only use
   * its owner's own token (credential isolation, D10). `undefined` means an
   * unauthenticated clone.
   */
  gitAuthFor: (source: SkillSourceOwner) => Promise<{ token: string } | undefined>;
  /** Whether `dir` sources are allowed at all; production keeps them admin-only. */
  allowDirSources?: boolean;
}

export class SkillRegistry {
  constructor(private readonly deps: SkillRegistryDeps) {}

  /**
   * Global packages, the caller's own, any the given scopes imported, and the
   * packages of every group among the scopes. Callers pass a scope's whole
   * group chain, so a group package is visible in its group and everything
   * below it, and nowhere else until imported (D14).
   *
   * `memberGroups` also lists the group packages of groups the actor belongs
   * to (all of them for an admin): the packages page has no scope, and a
   * group's members need to find and manage its packages there.
   */
  async listVisible(
    actor: SkillActor | undefined,
    importScopes: readonly SkillImportScope[] = [],
    options: { memberGroups?: boolean } = {},
  ): Promise<SkillSourceRecord[]> {
    const [sources, imports] = await Promise.all([
      this.deps.store.listSkillSources(),
      this.deps.store.listSkillImports(importScopes),
    ]);
    const imported = new Set(imports.map((entry) => entry.sourceName));
    const scopeGroups = importScopes.filter((scope) => scope.scopeKind === "group").map((scope) => scope.scopeRef);
    const visible: SkillSourceRecord[] = [];
    for (const source of sources) {
      const scope = skillSourceScope(source);
      if (
        scope === "global" ||
        (actor !== undefined && ownsSkillSource(actor, source)) ||
        imported.has(source.name) ||
        (scope === "group" && scopeGroups.some((groupPath) => groupOwnsScope(source.ownerGroupPath!, groupPath))) ||
        (scope === "group" && options.memberGroups && actor !== undefined &&
          (actor.isAdmin || await groupLevelAtLeast(actor, source.ownerGroupPath!, GROUP_PACKAGE_MEMBER_ACCESS)))
      ) {
        visible.push(source);
      }
    }
    return visible;
  }

  /** Edit, sync and delete rights; delisting stays admin-only. */
  async canManage(actor: SkillActor, source: SkillSourceRecord): Promise<boolean> {
    if (actor.isAdmin || ownsSkillSource(actor, source)) return true;
    return skillSourceScope(source) === "group" &&
      await groupLevelAtLeast(actor, source.ownerGroupPath!, GROUP_PACKAGE_MANAGER_ACCESS);
  }

  /**
   * Searches every public package's skills by package name, skill name and
   * description. Delisted packages are excluded.
   */
  async search(query: string, options: { limit?: number } = {}): Promise<SkillSearchHit[]> {
    const needle = query.trim().toLowerCase();
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const hits: SkillSearchHit[] = [];
    for (const source of await this.deps.store.listSkillSources()) {
      if (source.status !== "active" || !source.manifest) continue;
      for (const skill of source.manifest.skills) {
        const haystack = [source.name, skill.name, skill.description ?? "", source.description ?? ""]
          .join("\n").toLowerCase();
        if (needle === "" || haystack.includes(needle)) {
          hits.push({ source, skill });
          if (hits.length >= limit) return hits;
        }
      }
    }
    return hits;
  }

  async get(name: string, options: { includeDeleted?: boolean } = {}): Promise<SkillSourceRecord> {
    const source = await this.deps.store.getSkillSource(name, options);
    if (!source) throw new SkillRegistryError(404, `技能包 ${name} 不存在`, "not_found");
    return source;
  }

  /**
   * Registers a package and publishes its first version from one fetch: a
   * source that cannot be fetched or validated is refused and its name stays
   * free. Registered without a subdir, a source whose root has
   * `.claude-plugin/marketplace.json` becomes one package per plugin, named
   * `<name>-<plugin>`, managed as a group (D18).
   */
  async register(actor: SkillActor, input: RegisterSkillSourceInput): Promise<RegisteredSkillSource> {
    const name = input.name.trim();
    let subdir: string | undefined;
    try {
      validatePackageName(name);
      this.validateLocation(actor, input.kind, input.location);
      if (input.kind === "npm" && input.ref?.trim()) assertNpmRef(input.ref.trim());
      if (input.subdir?.trim()) subdir = validatePackageSubdir(input.subdir);
    } catch (error) {
      throw asRegistryError(error);
    }
    if (input.scope === "global" && !actor.isAdmin) {
      throw new SkillRegistryError(403, "只有管理员可以登记全局技能包", "forbidden");
    }
    const groupPath = input.scope === "group" ? input.groupPath?.trim().replace(/^\/+|\/+$/g, "") : undefined;
    if (input.scope === "group") {
      if (!groupPath) throw new SkillRegistryError(400, "登记 group 技能包需要填写 group 路径", "invalid_request");
      await this.assertGroupManager(actor, groupPath);
    }
    const origin: SkillSourceOrigin = {
      // A group package records its registrant for display; it is owned by
      // the group, so no single user id grants rights over it.
      owner: input.scope === "global" ? SYSTEM_SKILL_OWNER : actor.username,
      ...(input.scope === "personal" ? { ownerUserId: actor.userId } : {}),
      ...(groupPath ? { ownerGroupPath: groupPath } : {}),
      kind: input.kind,
      location: input.location.trim(),
      ...(input.kind !== "dir" && input.ref?.trim() ? { ref: input.ref.trim() } : {}),
    };
    const description = input.description?.trim() ? input.description.trim().slice(0, 500) : undefined;
    const opened = await this.openSource(origin);
    try {
      const marketplace = subdir ? undefined : await readMarketplaceOf(opened);
      if (marketplace) {
        const registration = await this.registerMarketplace(origin, name, marketplace, opened, description);
        return { ...registration.sources[0]!, marketplace: registration };
      }
      await this.assertNameFree(name);
      let result;
      try {
        result = await opened.publish(name, subdir);
      } catch (error) {
        throw asPublishError(error);
      }
      const created = await this.create({ name, ...origin, ...(subdir ? { subdir } : {}), ...(description ? { description } : {}) });
      return await this.recordPublished(created, result) ?? created;
    } finally {
      await opened.dispose();
    }
  }

  /**
   * One package per plugin that has `skills/`; all of them or none: a taken
   * name refuses the whole registration so the user can pick another prefix.
   * A plugin whose first publish fails is still registered, with the error.
   */
  private async registerMarketplace(
    origin: SkillSourceOrigin,
    prefix: string,
    marketplace: SkillMarketplace,
    opened: OpenedSkillSource,
    description: string | undefined,
  ): Promise<MarketplaceRegistration> {
    const groupKey = marketplaceGroupKey({ ...origin, marketplaceName: marketplace.name })!;
    const all = await this.deps.store.listSkillSources({ includeDeleted: true });
    const registered = all.find((source) => !source.deletedAt && marketplaceGroupKey(source) === groupKey);
    if (registered) {
      throw new SkillRegistryError(
        409,
        `marketplace ${marketplace.name} 已经以同样的归属登记过（如 ${registered.name}），请在列表中同步或改分支`,
        "marketplace_registered",
      );
    }
    const { entries, warnings } = planMarketplace(prefix, marketplace);
    if (entries.length === 0) {
      throw new SkillRegistryError(422, ["marketplace 中没有包含 skills/ 的插件", ...warnings].join("；").slice(0, 500), "invalid_package");
    }
    const conflicts = entries.filter((entry) => !nameAvailable(all, entry.name, groupKey)).map((entry) => entry.name);
    if (conflicts.length > 0) {
      throw new SkillRegistryError(409, `包名已被占用：${conflicts.join("、")}，请换一个前缀`, "name_taken", { conflicts });
    }
    const sources: SkillSourceRecord[] = [];
    for (const entry of entries) {
      const record = await this.ensureMember(origin, marketplace.name, entry, all, groupKey, description);
      sources.push((await this.publishMember(opened, record)).record);
    }
    return { marketplaceName: marketplace.name, prefix, sources, warnings };
  }

  /**
   * Creates a plugin's package, or restores it when the same registration
   * soft-deleted it earlier (its plugin left marketplace.json, or the group
   * was deleted and registered again): bindings and imports work again.
   */
  private async ensureMember(
    origin: SkillSourceOrigin,
    marketplaceName: string,
    entry: { name: string; plugin: MarketplacePlugin },
    all: readonly SkillSourceRecord[],
    groupKey: string,
    fallbackDescription: string | undefined,
  ): Promise<SkillSourceRecord> {
    const description = entry.plugin.description ?? fallbackDescription;
    const previous = all.find((source) => source.name === entry.name && source.deletedAt && marketplaceGroupKey(source) === groupKey);
    if (previous) {
      const restored = await this.deps.store.updateSkillSource(entry.name, {
        ...(origin.ref ? { ref: origin.ref } : {}),
        ...(entry.plugin.subdir ? { subdir: entry.plugin.subdir } : {}),
        ...(description ? { description } : {}),
        clear: ["deletedAt", ...(origin.ref ? [] : ["ref" as const]), ...(entry.plugin.subdir ? [] : ["subdir" as const])],
      });
      if (restored) return restored;
    }
    return this.create({
      name: entry.name,
      ...origin,
      marketplaceName,
      pluginName: entry.plugin.name,
      ...(entry.plugin.subdir ? { subdir: entry.plugin.subdir } : {}),
      ...(description ? { description } : {}),
    });
  }

  /**
   * Publishes one plugin package from a shared fetch; a failure stays on that
   * package only. `stale` means the package's source changed since `record`
   * was read (CAS on its generation), so nothing was recorded on it.
   */
  private async publishMember(
    opened: OpenedSkillSource,
    record: SkillSourceRecord,
  ): Promise<{ record: SkillSourceRecord; error?: string; stale?: true }> {
    let result;
    try {
      result = await opened.publish(record.name, record.subdir);
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
      const failed = await this.deps.store.updateSkillSource(record.name, { lastError: message, expectGeneration: record.generation });
      return failed ? { record: failed, error: message } : { record, error: message, stale: true };
    }
    const published = await this.recordPublished(record, result);
    return published ? { record: published } : { record, stale: true };
  }

  /** CAS on the generation the fetch started from; undefined when the source changed meanwhile. */
  private recordPublished(record: SkillSourceRecord, result: SkillSyncResult): Promise<SkillSourceRecord | undefined> {
    return this.deps.store.updateSkillSource(record.name, {
      currentSha: result.sha,
      manifest: result.manifest,
      lastSyncedAt: new Date().toISOString(),
      clear: ["lastError"],
      expectGeneration: record.generation,
    });
  }

  private async openSource(origin: SkillSourceOrigin): Promise<OpenedSkillSource> {
    try {
      return await this.deps.skillStore.open(origin, await this.deps.gitAuthFor(origin));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SkillRegistryError(422, `无法拉取来源：${message}`.slice(0, 500), "fetch_failed");
    }
  }

  private async assertNameFree(name: string): Promise<void> {
    const existing = await this.deps.store.getSkillSource(name, { includeDeleted: true });
    if (existing && !skillSourceNameReleased(existing)) {
      throw new SkillRegistryError(409, `包名 ${name} 已被占用`, "name_taken");
    }
  }

  private async create(input: CreateSkillSourceInput): Promise<SkillSourceRecord> {
    try {
      return await this.deps.store.createSkillSource(input);
    } catch (error) {
      if (error instanceof Error && error.name === "SkillSourceConflictError") {
        throw new SkillRegistryError(409, error.message, "name_taken");
      }
      throw error;
    }
  }

  /**
   * Registration preview (redesign brief B1): the same checks and fetch as
   * `register`, but nothing is created or published. Reports marketplace or
   * single package, each plugin's skills and warnings, and whether each name
   * it would register is free (and who holds it when not). Gives up after
   * `timeoutMs`; the fetched copy is disposed either way.
   */
  async inspect(
    actor: SkillActor,
    input: Omit<RegisterSkillSourceInput, "name"> & { name?: string },
    options: { timeoutMs?: number } = {},
  ): Promise<SkillSourceInspection> {
    const typed = input.name?.trim() ?? "";
    let subdir: string | undefined;
    try {
      if (typed) validatePackageName(typed);
      this.validateLocation(actor, input.kind, input.location);
      if (input.kind === "npm" && input.ref?.trim()) assertNpmRef(input.ref.trim());
      if (input.subdir?.trim()) subdir = validatePackageSubdir(input.subdir);
    } catch (error) {
      throw asRegistryError(error);
    }
    if (input.scope === "global" && !actor.isAdmin) {
      throw new SkillRegistryError(403, "只有管理员可以登记全局技能包", "forbidden");
    }
    const groupPath = input.scope === "group" ? input.groupPath?.trim().replace(/^\/+|\/+$/g, "") : undefined;
    if (input.scope === "group") {
      if (!groupPath) throw new SkillRegistryError(400, "登记 group 技能包需要填写 group 路径", "invalid_request");
      await this.assertGroupManager(actor, groupPath);
    }
    const origin: SkillSourceOrigin = {
      owner: input.scope === "global" ? SYSTEM_SKILL_OWNER : actor.username,
      ...(input.scope === "personal" ? { ownerUserId: actor.userId } : {}),
      ...(groupPath ? { ownerGroupPath: groupPath } : {}),
      kind: input.kind,
      location: input.location.trim(),
      ...(input.kind !== "dir" && input.ref?.trim() ? { ref: input.ref.trim() } : {}),
    };
    const timeoutMs = options.timeoutMs ?? SKILL_INSPECT_TIMEOUT_MS;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const opening = this.openSource(origin);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new SkillRegistryError(504, `拉取来源超过 ${Math.round(timeoutMs / 1000)} 秒，已放弃；请检查地址或稍后再试`, "inspect_timeout"));
      }, timeoutMs);
    });
    // A fetch that finishes after the timeout is disposed, never leaked.
    opening.then((late) => { if (timedOut) void late.dispose(); }, () => undefined);
    let opened: OpenedSkillSource;
    try {
      opened = await Promise.race([opening, timeout]);
    } finally {
      clearTimeout(timer);
    }
    try {
      return await Promise.race([this.inspectOpened(actor, opened, origin, typed, subdir), timeout]);
    } finally {
      clearTimeout(timer);
      await opened.dispose();
    }
  }

  private async inspectOpened(
    actor: SkillActor,
    opened: OpenedSkillSource,
    origin: SkillSourceOrigin,
    typed: string,
    subdir: string | undefined,
  ): Promise<SkillSourceInspection> {
    const all = await this.deps.store.listSkillSources({ includeDeleted: true });
    const describe = async (path?: string): Promise<Pick<InspectedPackage, "skills" | "warnings" | "error">> => {
      try {
        const manifest = await opened.inspect(path);
        return { skills: manifest.skills, warnings: manifest.warnings };
      } catch (error) {
        if (!(error instanceof SkillPackageError)) throw error;
        return { skills: [], warnings: [], error: error.message };
      }
    };
    const marketplace = subdir ? undefined : await readMarketplaceOf(opened);
    if (marketplace) {
      const groupKey = marketplaceGroupKey({ ...origin, marketplaceName: marketplace.name })!;
      const prefix = typed || suggestedPackageName(marketplace.name);
      const registeredAs = all.find((source) => !source.deletedAt && marketplaceGroupKey(source) === groupKey)?.name;
      const packages: InspectedPackage[] = [];
      const seen = new Set<string>();
      for (const plugin of marketplace.plugins) {
        const base = {
          plugin: plugin.name,
          ...(plugin.description ? { description: plugin.description } : {}),
          ...(plugin.subdir ? { subdir: plugin.subdir } : {}),
          hasSkills: plugin.hasSkills,
        };
        if (!plugin.hasSkills) {
          packages.push({ ...base, skills: [], warnings: [] });
          continue;
        }
        const packageName = marketplacePackageName(prefix, plugin.name);
        const status: SkillNameStatus = !packageName
          ? { state: "invalid", message: `${prefix}-${plugin.name} 不是合法的包名` }
          : seen.has(packageName) ? { state: "duplicate" } : await this.nameStatus(actor, all, packageName, groupKey);
        if (packageName) seen.add(packageName);
        packages.push({ ...base, ...(packageName ? { packageName } : {}), ...(await describe(plugin.subdir)), nameStatus: status });
      }
      const candidates = packages.filter((entry) => entry.hasSkills);
      return {
        kind: "marketplace",
        fetchedVersion: opened.fetchedSha,
        name: prefix,
        marketplace: { name: marketplace.name, warnings: marketplace.warnings, ...(registeredAs ? { registeredAs } : {}) },
        packages,
        registrable: !registeredAs && candidates.length > 0 &&
          candidates.every((entry) => entry.nameStatus?.state === "available" || entry.nameStatus?.state === "restorable"),
      };
    }
    const name = typed || suggestedPackageName(origin.kind === "npm" ? origin.location.replace(/^@[^/]+\//, "") : origin.location.replace(/\.git$/, "").split("/").pop() ?? "");
    const status = await this.nameStatus(actor, all, name, undefined);
    const described = await describe(subdir);
    return {
      kind: "package",
      fetchedVersion: opened.fetchedSha,
      name,
      packages: [{ ...(subdir ? { subdir } : {}), packageName: name, hasSkills: described.error === undefined, ...described, nameStatus: status }],
      registrable: status.state === "available" && described.error === undefined,
    };
  }

  /** Whether `name` can be registered by this registration (`groupKey` for a marketplace), and who holds it if not. */
  private async nameStatus(
    actor: SkillActor,
    all: readonly SkillSourceRecord[],
    name: string,
    groupKey: string | undefined,
  ): Promise<SkillNameStatus> {
    try {
      validatePackageName(name);
    } catch (error) {
      return { state: "invalid", message: error instanceof Error ? error.message : String(error) };
    }
    const taken = all.find((source) => source.name === name);
    if (!taken || skillSourceNameReleased(taken)) return { state: "available" };
    if (taken.deletedAt && groupKey && marketplaceGroupKey(taken) === groupKey) return { state: "restorable" };
    const scope = skillSourceScope(taken);
    const holder: SkillNameHolder = {
      name: taken.name,
      scope,
      owner: taken.owner,
      ...(taken.ownerGroupPath ? { ownerGroupPath: taken.ownerGroupPath } : {}),
    };
    if (!taken.deletedAt) return { state: "taken", holder };
    return {
      state: "reserved",
      holder,
      reservedUntil: new Date(new Date(taken.deletedAt).getTime() + DELETED_NAME_RESERVATION_MS).toISOString(),
      canPurge: await this.canManage(actor, taken),
    };
  }

  async update(
    actor: SkillActor,
    name: string,
    patch: { location?: string; ref?: string | null; subdir?: string | null; description?: string | null },
  ): Promise<SkillSourceRecord> {
    const source = await this.requireManageable(actor, name);
    if (source.marketplaceName && patch.subdir !== undefined) {
      throw new SkillRegistryError(400, `技能包 ${name} 的子目录由 marketplace ${source.marketplaceName} 的 marketplace.json 决定，不能单独修改`, "marketplace_member");
    }
    const clearSubdir = patch.subdir === null || (typeof patch.subdir === "string" && !patch.subdir.trim());
    let subdir: string | undefined;
    try {
      if (patch.location !== undefined) this.validateLocation(actor, source.kind, patch.location);
      if (source.kind === "npm" && typeof patch.ref === "string" && patch.ref.trim()) assertNpmRef(patch.ref.trim());
      if (typeof patch.subdir === "string" && patch.subdir.trim()) subdir = validatePackageSubdir(patch.subdir);
    } catch (error) {
      throw asRegistryError(error);
    }
    const clearRef = patch.ref === null || (typeof patch.ref === "string" && !patch.ref.trim());
    // Location and branch belong to the whole marketplace registration (D18).
    const shared = {
      ...(patch.location !== undefined ? { location: patch.location.trim() } : {}),
      ...(typeof patch.ref === "string" && patch.ref.trim() ? { ref: patch.ref.trim() } : {}),
    };
    const updated = await this.deps.store.updateSkillSource(name, {
      ...shared,
      ...(subdir ? { subdir } : {}),
      ...(typeof patch.description === "string" && patch.description.trim()
        ? { description: patch.description.trim().slice(0, 500) }
        : {}),
      clear: [
        ...(clearRef ? ["ref" as const] : []),
        ...(clearSubdir ? ["subdir" as const] : []),
        ...(patch.description === null || (typeof patch.description === "string" && !patch.description.trim())
          ? ["description" as const]
          : []),
      ],
    });
    if (source.marketplaceName && (Object.keys(shared).length > 0 || clearRef)) {
      for (const member of await this.marketplaceMembers(source)) {
        if (member.name === name || member.deletedAt) continue;
        await this.deps.store.updateSkillSource(member.name, { ...shared, clear: clearRef ? ["ref"] : [] });
      }
    }
    return updated ?? source;
  }

  /**
   * Fetches, validates and publishes the package. A failure is recorded on the
   * package (`lastError`) and the previous version stays current.
   */
  async sync(actor: SkillActor, name: string): Promise<SyncedSkillSource> {
    const source = await this.requireManageable(actor, name);
    if (source.status === "delisted") {
      throw new SkillRegistryError(409, "已下架的技能包不能同步", "delisted");
    }
    if (source.marketplaceName) return this.syncMarketplace(source);
    let result;
    try {
      result = await this.deps.skillStore.sync(source, await this.deps.gitAuthFor(source));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.deps.store.updateSkillSource(name, { lastError: message.slice(0, 1000), expectGeneration: source.generation });
      throw new SkillRegistryError(422, `同步失败：${message}`.slice(0, 500), "sync_failed");
    }
    // CAS on the generation this sync started from: if the owner changed the
    // location / ref / subdir meanwhile (e.g. to revoke a bad source), a slow
    // sync of the old source must not become current.
    const updated = await this.deps.store.updateSkillSource(name, {
      currentSha: result.sha,
      manifest: result.manifest,
      lastSyncedAt: new Date().toISOString(),
      clear: ["lastError"],
      expectGeneration: source.generation,
    });
    if (!updated) {
      throw new SkillRegistryError(409, "同步期间技能包的来源已被修改，本次结果已丢弃，请重新同步", "source_changed");
    }
    return updated;
  }

  /**
   * Syncs every package of a marketplace registration from one fetch (D18):
   * plugins new in marketplace.json are registered, plugins gone from it are
   * soft-deleted (their names stay reserved), and a failing plugin keeps its
   * previous version without affecting the others. Delisted plugins are left
   * alone. Only a failed fetch or an unreadable marketplace.json fails the
   * whole sync.
   */
  private async syncMarketplace(source: SkillSourceRecord): Promise<SyncedSkillSource> {
    const groupKey = marketplaceGroupKey(source)!;
    const all = await this.deps.store.listSkillSources({ includeDeleted: true });
    const members = all.filter((candidate) => marketplaceGroupKey(candidate) === groupKey);
    const live = members.filter((member) => !member.deletedAt);
    // The generation of every member when the fetch starts. Every write this
    // sync makes (directory moves, soft deletes, publishes) is a CAS on it:
    // if the group's location / branch changed meanwhile, the fetched tree is
    // of the old source and must not touch the packages (it would be recorded
    // under the new branch and run as if it were).
    const expected = new Map(live.map((member) => [member.name, member.generation]));
    const sourceChanged = async (): Promise<never> => {
      const message = "来源已变更，本次同步放弃";
      for (const member of live) {
        await this.deps.store.updateSkillSource(member.name, { lastError: message });
      }
      throw new SkillRegistryError(409, `同步期间 marketplace ${source.marketplaceName} 的来源已被修改，本次结果已丢弃，请重新同步`, "source_changed");
    };
    const stillCurrent = async (): Promise<boolean> => {
      const now = await this.deps.store.listSkillSources({ includeDeleted: true });
      return [...expected].every(([name, generation]) => now.find((candidate) => candidate.name === name)?.generation === generation);
    };
    const failAll = async (message: string): Promise<never> => {
      for (const member of live) {
        await this.deps.store.updateSkillSource(member.name, { lastError: message.slice(0, 1000), expectGeneration: member.generation });
      }
      throw new SkillRegistryError(422, `同步失败：${message}`.slice(0, 500), "sync_failed");
    };
    let opened: OpenedSkillSource;
    try {
      opened = await this.deps.skillStore.open(source, await this.deps.gitAuthFor(source));
    } catch (error) {
      return failAll(error instanceof Error ? error.message : String(error));
    }
    try {
      let marketplace: SkillMarketplace | undefined;
      try {
        marketplace = await opened.readMarketplace();
      } catch (error) {
        return await failAll(error instanceof Error ? error.message : String(error));
      }
      if (!marketplace) return await failAll(`仓库根目录已没有 ${MARKETPLACE_MANIFEST_PATH}`);
      const summary: MarketplaceSyncSummary = {
        marketplaceName: source.marketplaceName!,
        synced: [],
        added: [],
        removed: [],
        failed: [],
        warnings: [...marketplace.warnings],
      };
      const record = (name: string, outcome: { error?: string }, into: string[]) => {
        if (outcome.error) summary.failed.push({ name, error: outcome.error });
        else into.push(name);
      };
      const listed = new Map(marketplace.plugins.map((plugin) => [plugin.name, plugin]));
      // In marketplace.json order, so the summary reads like the file.
      const order = (member: SkillSourceRecord) => {
        const index = marketplace!.plugins.findIndex((plugin) => plugin.name === member.pluginName);
        return index === -1 ? Number.MAX_SAFE_INTEGER : index;
      };
      for (const member of [...live].sort((a, b) => order(a) - order(b))) {
        const plugin = listed.get(member.pluginName ?? "");
        if (!plugin) {
          const removed = await this.deps.store.updateSkillSource(member.name, {
            deletedAt: new Date().toISOString(),
            expectGeneration: expected.get(member.name)!,
          });
          if (!removed) return await sourceChanged();
          summary.removed.push(member.name);
          continue;
        }
        if (member.status === "delisted") {
          summary.warnings.push(`${member.name} 已下架，未同步`);
          continue;
        }
        // The plugin may have moved; its directory is marketplace.json's call.
        let current = member;
        if (plugin.subdir !== member.subdir) {
          const moved = await this.deps.store.updateSkillSource(member.name, {
            ...(plugin.subdir ? { subdir: plugin.subdir } : { clear: ["subdir"] }),
            expectGeneration: expected.get(member.name)!,
          });
          if (!moved) return await sourceChanged();
          // This sync's own write bumped the generation; later CAS follow it.
          expected.set(member.name, moved.generation);
          current = moved;
        }
        const outcome = await this.publishMember(opened, current);
        if (outcome.stale) return await sourceChanged();
        if (outcome.record.generation !== undefined) expected.set(member.name, outcome.record.generation);
        record(member.name, outcome, summary.synced);
      }
      // New plugins are registered from this fetch's origin: only while the group is unchanged.
      if (!(await stillCurrent())) return await sourceChanged();
      const prefix = [...live, ...members].map(marketplacePrefixOf).find((candidate) => candidate !== undefined);
      const known = new Set(live.map((member) => member.pluginName));
      const taken = new Set(live.map((member) => member.name));
      for (const plugin of marketplace.plugins) {
        if (known.has(plugin.name)) continue;
        if (!plugin.hasSkills) {
          summary.warnings.push(`插件 ${plugin.name} 没有 skills/ 目录，已跳过`);
          continue;
        }
        const name = prefix ? marketplacePackageName(prefix, plugin.name) : undefined;
        if (!name || taken.has(name)) {
          summary.warnings.push(`插件 ${plugin.name} 无法生成可用的包名，未登记`);
          continue;
        }
        if (!nameAvailable(all, name, groupKey)) {
          summary.warnings.push(`包名 ${name} 已被占用，插件 ${plugin.name} 未登记`);
          continue;
        }
        taken.add(name);
        let member: SkillSourceRecord;
        try {
          member = await this.ensureMember(originOf(source), source.marketplaceName!, { name, plugin }, all, groupKey, undefined);
        } catch (error) {
          if (!(error instanceof SkillRegistryError)) throw error;
          summary.warnings.push(`插件 ${plugin.name} 未登记：${error.message}`);
          continue;
        }
        record(name, await this.publishMember(opened, member), summary.added);
      }
      const current = await this.deps.store.getSkillSource(source.name);
      return { ...(current ?? source), marketplaceSync: summary };
    } finally {
      await opened.dispose();
    }
  }

  /** Every package of the source's marketplace registration, soft-deleted ones included. */
  async marketplaceMembers(source: SkillSourceRecord): Promise<SkillSourceRecord[]> {
    const groupKey = marketplaceGroupKey(source);
    if (!groupKey) return [source];
    return (await this.deps.store.listSkillSources({ includeDeleted: true }))
      .filter((candidate) => marketplaceGroupKey(candidate) === groupKey);
  }

  async delist(actor: SkillActor, name: string, delisted: boolean): Promise<SkillSourceRecord> {
    if (!actor.isAdmin) {
      throw new SkillRegistryError(403, "只有管理员可以下架技能包", "forbidden");
    }
    await this.get(name);
    return (await this.deps.store.updateSkillSource(name, { status: delisted ? "delisted" : "active" }))!;
  }

  /**
   * Soft delete: the name stays reserved for 30 days (D10). A marketplace
   * package is deleted with its whole registration and only when asked for
   * (`group`): deleting one plugin alone would be undone by the next sync.
   */
  async remove(actor: SkillActor, name: string, options: { group?: boolean } = {}): Promise<SkillSourceRecord[]> {
    const source = await this.requireManageable(actor, name);
    if (source.marketplaceName && !options.group) {
      throw new SkillRegistryError(409, `技能包 ${name} 属于 marketplace ${source.marketplaceName}，删除会作用于整组`, "marketplace_member");
    }
    const deletedAt = new Date().toISOString();
    const removed: SkillSourceRecord[] = [];
    for (const member of await this.marketplaceMembers(source)) {
      if (member.deletedAt) continue;
      const updated = await this.deps.store.updateSkillSource(member.name, { deletedAt });
      if (updated) removed.push(updated);
    }
    return removed;
  }

  /** Soft-deleted packages the actor may purge, so their names can be freed early. */
  async listDeleted(actor: SkillActor): Promise<SkillSourceRecord[]> {
    const deleted: SkillSourceRecord[] = [];
    for (const source of await this.deps.store.listSkillSources({ includeDeleted: true })) {
      if (source.deletedAt && await this.canManage(actor, source)) deleted.push(source);
    }
    return deleted;
  }

  /** Binding rows whose slots or extra skills name any of these packages. */
  async referencesTo(names: readonly string[]): Promise<SkillSourceReference[]> {
    return (await this.referenceDetails(names)).map((reference) => ({
      scopeKind: reference.scopeKind,
      ...(reference.scopeRef !== undefined ? { scopeRef: reference.scopeRef } : {}),
      slots: reference.slots.map((entry) => entry.role!),
      extraSkills: reference.extraSkills.map((entry) => entry.skill),
    }));
  }

  /** The same rows as `referencesTo`, entry by entry with each one's pinned version. */
  async referenceDetails(names: readonly string[]): Promise<SkillSourceReferenceDetail[]> {
    const wanted = new Set(names);
    const named = (skill: string) => wanted.has(parseQualifiedSkill(skill)?.packageName ?? "");
    const entry = (ref: SkillRef, role?: string): SkillReferenceEntry => ({
      ...(role ? { role } : {}),
      skill: ref.skill,
      ...(ref.pinnedSha ? { pinnedSha: ref.pinnedSha } : {}),
    });
    const references: SkillSourceReferenceDetail[] = [];
    for (const binding of await this.deps.store.listAllSkillBindings()) {
      const slots = Object.entries(binding.roles)
        .filter((pair): pair is [string, SkillRef] => isSkillRef(pair[1]) && named(pair[1].skill))
        .map(([role, value]) => entry(value, role));
      const extraSkills = binding.extraSkills
        .filter((value): value is SkillRef => "skill" in value && named(value.skill))
        .map((value) => entry(value));
      if (slots.length > 0 || extraSkills.length > 0) {
        references.push({
          scopeKind: binding.scopeKind,
          ...(binding.scopeRef !== undefined ? { scopeRef: binding.scopeRef } : {}),
          slots,
          extraSkills,
        });
      }
    }
    return references;
  }

  /**
   * Per package: how many binding scopes name it, and how many of its
   * references are pinned to a version other than its current one (the list's
   * "绑定" column and "有新版本" badge, B4). One pass over every binding.
   */
  async referenceCounts(): Promise<Map<string, { scopes: number; outdatedPins: number }>> {
    const sources = new Map((await this.deps.store.listSkillSources()).map((source) => [source.name, source]));
    const counts = new Map<string, { scopes: number; outdatedPins: number }>();
    for (const binding of await this.deps.store.listAllSkillBindings()) {
      const refs = [
        ...Object.values(binding.roles).filter(isSkillRef),
        ...binding.extraSkills.filter((value): value is SkillRef => "skill" in value),
      ];
      const inScope = new Set<string>();
      for (const ref of refs) {
        const packageName = parseQualifiedSkill(ref.skill)?.packageName;
        if (!packageName) continue;
        const count = counts.get(packageName) ?? { scopes: 0, outdatedPins: 0 };
        if (!inScope.has(packageName)) {
          inScope.add(packageName);
          count.scopes += 1;
        }
        const current = sources.get(packageName)?.currentSha;
        if (ref.pinnedSha && current && ref.pinnedSha !== current) count.outdatedPins += 1;
        counts.set(packageName, count);
      }
    }
    return counts;
  }

  /**
   * Permanent delete (D10 purge): the row, its imports and every published
   * version go at once and the name is free immediately, also for a package
   * already soft-deleted. Same rights as a soft delete, plus the caller echoes
   * the name. A package any binding still names is refused (409, with the
   * scopes) unless `force`; forced, those bindings resolve as stale.
   */
  async purge(
    actor: SkillActor,
    name: string,
    options: { confirmName?: string; force?: boolean; group?: boolean },
  ): Promise<{ purged: SkillSourceRecord[]; references: SkillSourceReference[] }> {
    const source = await this.requireManageable(actor, name, { includeDeleted: true });
    // A live marketplace package goes with its whole registration (D18),
    // confirmed by the marketplace name; a soft-deleted one (its plugin left
    // marketplace.json) may be purged alone to free its name.
    const whole = source.marketplaceName !== undefined && options.group === true;
    if (source.marketplaceName && !whole && !source.deletedAt) {
      throw new SkillRegistryError(409, `技能包 ${name} 属于 marketplace ${source.marketplaceName}，永久删除会作用于整组`, "marketplace_member");
    }
    const expected = whole ? source.marketplaceName! : source.name;
    if (options.confirmName?.trim() !== expected) {
      throw new SkillRegistryError(400, `请输入${whole ? " marketplace 名" : "包名"} ${expected} 确认永久删除`, "confirm_mismatch");
    }
    const targets = whole ? await this.marketplaceMembers(source) : [source];
    const references = await this.referencesTo(targets.map((target) => target.name));
    if (references.length > 0 && !options.force) {
      throw new SkillRegistryError(409, `${whole ? `marketplace ${expected} 的包` : `技能包 ${expected}`}仍被 ${references.length} 处绑定引用`, "referenced", { references });
    }
    for (const target of targets) {
      // Versions first: if removing them fails the row stays, and a retry
      // finds the package; the reverse order could orphan published trees.
      await this.deps.skillStore.removePackage(target.name);
      await this.deps.store.deleteSkillSource(target.name);
    }
    return { purged: targets, references };
  }

  async importInto(actor: SkillActor, scope: SkillImportScope, name: string): Promise<void> {
    const source = await this.get(name);
    if (source.status === "delisted") {
      throw new SkillRegistryError(409, "已下架的技能包不能引入", "delisted");
    }
    await this.deps.store.addSkillImport(scope, name, actor.userId);
  }

  async removeImport(scope: SkillImportScope, name: string): Promise<boolean> {
    return this.deps.store.removeSkillImport(scope, name);
  }

  private async requireManageable(
    actor: SkillActor,
    name: string,
    options: { includeDeleted?: boolean } = {},
  ): Promise<SkillSourceRecord> {
    const source = await this.get(name, options);
    if (skillSourceScope(source) === "group" && !actor.isAdmin) {
      await this.assertGroupManager(actor, source.ownerGroupPath!);
      return source;
    }
    if (!actor.isAdmin && !ownsSkillSource(actor, source)) {
      throw new SkillRegistryError(403, "只有登记者本人或管理员可以修改这个技能包", "forbidden");
    }
    return source;
  }

  /** Maintainer (or above) on the group, or a system admin (D14). */
  private async assertGroupManager(actor: SkillActor, groupPath: string): Promise<void> {
    if (actor.isAdmin) return;
    const level = actor.groupAccessLevel ? await actor.groupAccessLevel(groupPath) : 0;
    if (level === "unavailable") {
      throw new SkillRegistryError(503, "暂时无法向 GitLab 确认你的权限，请稍后重试", "access_check_unavailable");
    }
    if (level < GROUP_PACKAGE_MANAGER_ACCESS) {
      throw new SkillRegistryError(403, `需要 group ${groupPath} 的 Maintainer 及以上权限`, "forbidden");
    }
  }

  private validateLocation(actor: SkillActor, kind: SkillSourceKind, location: string): void {
    if (kind === "git") {
      this.deps.skillStore.assertAllowedGitUrl(location.trim());
      return;
    }
    if (kind === "npm") {
      // Fetched only from the deployment's SKILL_NPM_REGISTRY, so the name is
      // all a user controls; it must not be a path, URL or npm option.
      assertNpmPackageName(location.trim());
      return;
    }
    if (kind !== "dir") {
      throw new SkillPackageError("来源类型只能是 git、npm 或 dir");
    }
    // A dir source reads the SERVER's filesystem, so only admins, and only
    // when the deployment opts in.
    if (!this.deps.allowDirSources || !actor.isAdmin) {
      throw new SkillRegistryError(403, "目录来源仅限管理员在开启 SKILL_DIR_SOURCES_ENABLED 的部署中使用", "forbidden");
    }
  }
}

/**
 * The packages a marketplace registers under `prefix`: plugins with `skills/`
 * and a usable `<prefix>-<plugin>` name. Everything else becomes a warning,
 * not a failure: reference-only plugins (legacy-skill-pack' `common`) are expected.
 */
function planMarketplace(
  prefix: string,
  marketplace: SkillMarketplace,
): { entries: Array<{ name: string; plugin: MarketplacePlugin }>; warnings: string[] } {
  const entries: Array<{ name: string; plugin: MarketplacePlugin }> = [];
  const warnings = [...marketplace.warnings];
  const names = new Set<string>();
  for (const plugin of marketplace.plugins) {
    if (!plugin.hasSkills) {
      warnings.push(`插件 ${plugin.name} 没有 skills/ 目录，已跳过`);
      continue;
    }
    const name = marketplacePackageName(prefix, plugin.name);
    if (!name || names.has(name)) {
      warnings.push(`插件 ${plugin.name} 无法生成可用的包名（${prefix}-${plugin.name}），已跳过`);
      continue;
    }
    names.add(name);
    entries.push({ name, plugin });
  }
  return { entries, warnings };
}

/**
 * A package name (or marketplace prefix) suggested from a source: lowercase,
 * other characters folded to `-`, cut to fit, `skills` when nothing is left.
 */
export function suggestedPackageName(raw: string): string {
  const slug = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  const name = slug.length >= 2 ? slug : "skills";
  try {
    validatePackageName(name);
    return name;
  } catch {
    return `${name}-skills`.slice(0, 63);
  }
}

/** Free, released, or held by this same registration's soft-deleted package (restorable). */
function nameAvailable(all: readonly SkillSourceRecord[], name: string, groupKey: string): boolean {
  const taken = all.find((source) => source.name === name);
  return !taken || skillSourceNameReleased(taken) || (taken.deletedAt !== undefined && marketplaceGroupKey(taken) === groupKey);
}

function originOf(source: SkillSourceRecord): SkillSourceOrigin {
  return {
    owner: source.owner,
    ...(source.ownerUserId !== undefined ? { ownerUserId: source.ownerUserId } : {}),
    ...(source.ownerGroupPath ? { ownerGroupPath: source.ownerGroupPath } : {}),
    kind: source.kind,
    location: source.location,
    ...(source.ref ? { ref: source.ref } : {}),
  };
}

async function readMarketplaceOf(opened: OpenedSkillSource): Promise<SkillMarketplace | undefined> {
  try {
    return await opened.readMarketplace();
  } catch (error) {
    throw asPublishError(error);
  }
}

/** A source that fetched but does not validate: refused, nothing registered. */
function asPublishError(error: unknown): unknown {
  if (error instanceof SkillPackageError) {
    return new SkillRegistryError(422, `校验失败：${error.message}`.slice(0, 500), "invalid_package");
  }
  return error;
}

async function groupLevelAtLeast(actor: SkillActor, groupPath: string, needed: number): Promise<boolean> {
  const level = actor.groupAccessLevel ? await actor.groupAccessLevel(groupPath) : 0;
  return level !== "unavailable" && level >= needed;
}

function asRegistryError(error: unknown): SkillRegistryError {
  if (error instanceof SkillRegistryError) return error;
  if (error instanceof SkillPackageError) return new SkillRegistryError(400, error.message, "invalid_request");
  throw error;
}

// ---------------------------------------------------------------------------
// Role-slot bindings (stage 4b)
// ---------------------------------------------------------------------------

export interface SkillBindingSlotView {
  role: string;
  /**
   * This scope's own entry: a skill ref, a text methodology (`{ text }`), an
   * explicit unbind (null), or absent (inherit).
   */
  own?: SlotBindingValue | null;
  /** What tasks in this scope actually get (skill or text), and which layer it came from. */
  effective?: SlotBindingValue & { scopeKind: SkillBindingScope["scopeKind"]; scopeRef?: string };
  /** Set when the effective skill is pinned and its package has a newer sync. */
  upgradeAvailable?: { from: string; to: string };
  /** This scope's own ref names a package that was deleted or re-registered since binding. */
  stale?: true;
}

/**
 * Validates and normalizes a binding write (D2/D4/D10).
 *
 * - Every referenced skill must exist in an active package. Any skill may
 *   fill any slot: skills declare nothing for ci-agent, and the prompt wraps
 *   the bound skill with the slot's environment and contract.
 * - Referencing someone else's PERSONAL package pins its current sha (Q14,
 *   D15): the owner's later syncs must not silently change what this scope
 *   runs. Global and group packages are maintained by admins / the group's
 *   Maintainers and follow the package's ref, as does the caller's own.
 *   An explicit `pinnedSha` may still lock any package.
 * - A slot may instead hold a text methodology `{ text }` (D17): non-empty
 *   after trimming, at most SLOT_TEXT_PROMPT_MAX_LENGTH characters, no NUL.
 * - A slot's skill may carry supplementary text `{ skill, text }` (D19),
 *   validated the same way. The text is this save's choice: an unchanged
 *   skill reference keeps its stored form, but takes the submitted text.
 */
export async function normalizeSkillBinding(
  store: Pick<SkillRegistryStore, "getSkillSource">,
  actor: SkillActor,
  input: { roles: Record<string, unknown>; extraSkills: unknown[] },
  skillStore?: Pick<SkillStore, "readVersionManifest">,
  /** The scope's stored binding; references submitted unchanged are kept verbatim. */
  previous?: Pick<SkillBindingRecord, "roles" | "extraSkills">,
): Promise<SkillBindingInput> {
  // Unchanged is judged per position: a slot against the same slot's stored
  // ref, an extra skill against the stored extras. A ref moved to another
  // slot is a new choice and is fully re-validated for that slot.
  const storedExtras = (previous?.extraSkills ?? []).filter((ref): ref is SkillRef => "skill" in ref);
  /**
   * A reference identical to a stored one (skill, incarnation, sha) keeps its
   * stored form: saving another slot must not re-validate it against a newer
   * sync. A stale
   * one stays stale and the resolver reports it; rebinding is a new choice.
   */
  const unchanged = (value: unknown, role: string | undefined): SkillRef | undefined => {
    if (!value || typeof value !== "object") return undefined;
    const ref = value as Partial<SkillRef>;
    const candidates = role ? [previous?.roles?.[role]].filter(isSkillRef) : storedExtras;
    const kept = candidates.find((stored) =>
      stored.skill === ref.skill && stored.incarnation === ref.incarnation && stored.pinnedSha === ref.pinnedSha);
    if (!kept) return undefined;
    // The stored supplementary text is not part of the reference.
    const { text: _text, ...reference } = kept;
    return reference;
  };
  const manifestAt = async (source: SkillSourceRecord, sha: string | undefined) =>
    sha && sha !== source.currentSha && skillStore ? await skillStore.readVersionManifest(source.name, sha) : source.manifest;
  const pinFor = async (value: unknown, where: string, role?: string): Promise<SkillRef> => {
    const kept = unchanged(value, role);
    if (kept) return kept;
    const ref = typeof value === "string" ? { skill: value } : value as Partial<SkillRef> | undefined;
    const parsed = typeof ref?.skill === "string" ? parseQualifiedSkill(ref.skill) : undefined;
    if (!parsed) throw new SkillRegistryError(400, `${where}：技能必须写成 <包名>:<技能名>`, "invalid_request");
    const source = await store.getSkillSource(parsed.packageName);
    if (!source) throw new SkillRegistryError(400, `${where}：技能包 ${parsed.packageName} 不存在`, "invalid_request");
    if (source.status === "delisted") throw new SkillRegistryError(400, `${where}：技能包 ${parsed.packageName} 已被下架`, "invalid_request");
    // Validate against the version the binding will actually run: a kept pin
    // is checked against that sha's manifest, not the package's latest sync.
    const foreignPersonal = skillSourceScope(source) === "personal" && !ownsSkillSource(actor, source);
    // A new choice (or an upgrade) binds the package as registered now: its
    // current incarnation, and at most its current sha. Older shas may belong
    // to a previous registrant of the name, so they are reachable only through
    // an unchanged stored reference.
    const requested = typeof ref?.pinnedSha === "string" && isSkillVersionId(ref.pinnedSha) ? ref.pinnedSha : undefined;
    if (requested && requested !== source.currentSha) {
      throw new SkillRegistryError(400, `${where}：只能锁定技能包 ${parsed.packageName} 的当前版本，请重新选择`, "invalid_request");
    }
    const pinnedSha = requested ?? (foreignPersonal ? source.currentSha : undefined);
    if (foreignPersonal && !pinnedSha) {
      throw new SkillRegistryError(400, `${where}：别人的个人技能包必须先同步出版本才能引用`, "invalid_request");
    }
    const manifest = await manifestAt(source, pinnedSha);
    if (!manifest) throw new SkillRegistryError(400, `${where}：版本 ${pinnedSha?.slice(0, 12)} 的清单不可读，请重新同步`, "invalid_request");
    const entry = manifest.skills.find((skill) => skill.name === parsed.skill);
    if (!entry) throw new SkillRegistryError(400, `${where}：技能包 ${parsed.packageName} 中没有技能 ${parsed.skill}`, "invalid_request");
    return {
      skill: `${source.name}:${entry.name}`,
      incarnation: source.incarnation,
      ...(pinnedSha ? { pinnedSha } : {}),
    };
  };

  const roles: SkillBindingInput["roles"] = {};
  for (const [role, value] of Object.entries(input.roles ?? {})) {
    if (!skillRoleById(role)) throw new SkillRegistryError(400, `未知的槽位 ${role}`, "invalid_request");
    const where = `槽位 ${role}`;
    if (value === null) {
      roles[role] = null;
    } else if (value && typeof value === "object" && !("skill" in value) && "text" in value) {
      roles[role] = { text: slotText((value as { text?: unknown }).text, where, "自定义文本") };
    } else {
      const ref = await pinFor(value, where, role);
      const supplement = value && typeof value === "object" ? (value as { text?: unknown }).text : undefined;
      roles[role] = supplement === undefined || supplement === null
        ? ref
        : { ...ref, text: slotText(supplement, where, "补充说明") };
    }
  }
  const extraSkills: SkillBindingInput["extraSkills"] = [];
  const seen = new Set<string>();
  for (const value of input.extraSkills ?? []) {
    if (value && typeof value === "object" && "remove" in value) {
      const target = String((value as { remove: unknown }).remove);
      if (!parseQualifiedSkill(target)) throw new SkillRegistryError(400, `移除项 ${target} 必须写成 <包名>:<技能名>`, "invalid_request");
      extraSkills.push({ remove: target });
      continue;
    }
    const ref = await pinFor(value, "按需技能");
    if (seen.has(ref.skill)) continue;
    seen.add(ref.skill);
    extraSkills.push(ref);
  }
  return { roles, extraSkills };
}

/**
 * Validates a slot's text: a text methodology (D17) or a skill's
 * supplementary text (D19). Stored trimmed, inner text verbatim.
 */
function slotText(raw: unknown, where: string, noun: "自定义文本" | "补充说明"): string {
  if (typeof raw !== "string") throw new SkillRegistryError(400, `${where}：${noun}必须是字符串`, "invalid_request");
  const text = raw.trim();
  if (text === "") throw new SkillRegistryError(400, `${where}：${noun}不能为空`, "invalid_request");
  if (text.length > SLOT_TEXT_PROMPT_MAX_LENGTH) {
    throw new SkillRegistryError(400, `${where}：${noun}不能超过 ${SLOT_TEXT_PROMPT_MAX_LENGTH} 个字符`, "invalid_request");
  }
  if (text.includes("\0")) throw new SkillRegistryError(400, `${where}：${noun}不能包含空字符`, "invalid_request");
  return text;
}

/** Effective per-slot view for a scope, with the layer each value came from. */
export async function describeSkillBindings(
  store: Pick<SkillRegistryStore, "listSkillBindings" | "getSkillSource">,
  chain: readonly SkillBindingScope[],
): Promise<{ own?: SkillBindingRecord; slots: SkillBindingSlotView[]; extraSkills: SkillRef[]; staleExtraSkills: string[] }> {
  const rows = await store.listSkillBindings(chain);
  const keyOf = (scope: SkillBindingScope) => `${scope.scopeKind}:${scope.scopeKind === "system" ? "" : scope.scopeRef ?? ""}`;
  const byKey = new Map(rows.map((row) => [keyOf(row), row]));
  const own = byKey.get(keyOf(chain[0]!));
  const merged = mergeSkillBindings(chain, rows);
  const slots: SkillBindingSlotView[] = [];
  for (const role of SKILL_ROLES) {
    const view: SkillBindingSlotView = { role: role.id };
    if (own && role.id in own.roles) {
      view.own = own.roles[role.id] ?? null;
      if (isSkillRef(view.own) && await isStaleRef(store, view.own)) view.stale = true;
    }
    const value = merged.roles[role.id];
    const layer = merged.roleScopes[role.id];
    if (value && layer) {
      view.effective = { ...value, ...layer };
      // A text methodology has no package: nothing to upgrade.
      if (!isSlotTextPrompt(value)) {
        const parsed = parseQualifiedSkill(value.skill);
        const source = parsed ? await store.getSkillSource(parsed.packageName) : undefined;
        if (value.pinnedSha && source?.currentSha && source.currentSha !== value.pinnedSha) {
          view.upgradeAvailable = { from: value.pinnedSha, to: source.currentSha };
        }
      }
    }
    slots.push(view);
  }
  const staleExtraSkills: string[] = [];
  for (const entry of own?.extraSkills ?? []) {
    if ("skill" in entry && await isStaleRef(store, entry)) staleExtraSkills.push(entry.skill);
  }
  return { ...(own ? { own } : {}), slots, extraSkills: merged.extraSkills, staleExtraSkills };
}

async function isStaleRef(store: Pick<SkillRegistryStore, "getSkillSource">, ref: SkillRef): Promise<boolean> {
  const parsed = parseQualifiedSkill(ref.skill);
  const source = parsed ? await store.getSkillSource(parsed.packageName) : undefined;
  return !source || (ref.incarnation !== undefined && ref.incarnation !== source.incarnation);
}
