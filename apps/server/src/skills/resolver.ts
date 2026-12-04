/**
 * Resolves which skills a task loads (prompt-skill-separation-plan §2.3b–d).
 *
 * 1. Bindings are read along project → nearest group … root group → system.
 *    A role slot takes the NEAREST layer that mentions it (an explicit `null`
 *    stops inheritance); extra skills UNION across layers, and a nearer
 *    `{ remove }` drops an inherited one (D4).
 * 2. Each bound skill is pinned: a `pinnedSha` on the binding wins, otherwise
 *    the package's current synced sha. Delisted, deleted, never-synced, or
 *    unpublished packages are skipped with a warning.
 * 3. Skills declare nothing for ci-agent, so there are no implicit
 *    cross-package dependencies: a skill that needs another package's skill
 *    gets it as an extra skill binding.
 * 4. Every skill of every loaded package is snapshotted: the whole package is
 *    mounted, so same-package skills are always reachable, and the prompt
 *    indexes them all (the user chose index-only, no inlined bodies).
 * 5. A slot may hold a text methodology instead of a skill (D17). It takes
 *    part in nearest-wins like a skill but touches no package: nothing to
 *    look up, pin, or mount.
 * 6. A slot's skill may carry supplementary text (D19). It travels with the
 *    skill as one layer's value: a nearer layer replaces both, and texts are
 *    never stacked across layers.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type { SkillSnapshot, TriggerType } from "@ci-agent/shared";

import { groupPathCandidates } from "../preference-resolver.ts";
import { skillRoleForTrigger } from "../skill-roles.ts";
import type { SkillRegistryStore } from "../store.ts";
import { parseQualifiedSkill, type SkillManifestEntry, type SkillPackageManifest } from "./package.ts";
import type { SkillStore } from "./store.ts";
import {
  isSlotTextPrompt,
  type SkillBindingRecord,
  type SkillBindingScope,
  type SkillRef,
  type SkillSourceRecord,
  type SlotBindingValue,
} from "./types.ts";

/**
 * Where the skill store appears inside runner containers. The WHOLE store is
 * mounted read-only here, and a task addresses `<root>/<package>/<sha>`:
 * versions are immutable, so a constant mount serves every binding and
 * version without changing a retained MR container's mount set (which would
 * force a rebuild and drop the agent session).
 */
export const RUNNER_SKILL_ROOT = "/run/ci-agent/skill-store";

export interface ResolvedSkillPackage {
  name: string;
  sha: string;
  /** Host path of the immutable published tree. */
  hostPath: string;
  /** Path the runner sees; listed as the package root in the prompt index. */
  containerPath: string;
}

export interface ResolvedRoleSkill {
  role: string;
  skill: string;
  packageName: string;
  packageSha: string;
  entry: SkillManifestEntry;
  /** The layer whose binding chose the skill. */
  scopeKind: SkillBindingScope["scopeKind"];
  scopeRef?: string;
  /** Supplementary text that layer added to the skill (D19). */
  text?: string;
}

/** A text methodology filling the task's slot (D17), and the layer that set it. */
export interface ResolvedRoleText {
  role: string;
  text: string;
  scopeKind: SkillBindingScope["scopeKind"];
  scopeRef?: string;
}

export interface ResolvedTaskSkills {
  packages: ResolvedSkillPackage[];
  snapshots: SkillSnapshot[];
  /** The skill bound to the task's slot, when one resolved. */
  roleSkill?: ResolvedRoleSkill;
  /** The text methodology set for the task's slot, when the nearest layer wrote one. */
  roleText?: ResolvedRoleText;
  /** Bound but unusable slot skill, for provenance. */
  roleSkillProblem?: { role: string; skill: string; detail: string };
  warnings: string[];
}

export interface SkillResolverDeps {
  store: Pick<SkillRegistryStore, "listSkillBindings" | "getSkillSource">;
  skillStore: Pick<SkillStore, "versionPath" | "hasVersion" | "readVersionManifest">;
  readFileImpl?: (filePath: string) => Promise<string>;
}

/** project → nearest group … root group → system, from the project's `path_with_namespace`. */
export function skillBindingChain(projectId: number | string | undefined, projectPath: string | undefined): SkillBindingScope[] {
  const groupPath = projectPath?.includes("/") ? projectPath.slice(0, projectPath.lastIndexOf("/")) : undefined;
  return skillBindingChainFrom(projectId, groupPath);
}

/** Same chain, starting from a group path directly (used for a group scope, or a project whose group is known). */
export function skillBindingChainFrom(projectId: number | string | undefined, groupPath: string | undefined): SkillBindingScope[] {
  const chain: SkillBindingScope[] = [];
  if (projectId !== undefined && String(projectId).trim() !== "") {
    chain.push({ scopeKind: "project", scopeRef: String(projectId) });
  }
  for (const candidate of groupPathCandidates(groupPath)) {
    chain.push({ scopeKind: "group", scopeRef: candidate });
  }
  chain.push({ scopeKind: "system" });
  return chain;
}

/**
 * Whether a group package owned by `ownerGroupPath` is in scope for
 * `groupPath`: the owning group itself or any group below it (D14). GitLab
 * paths compare case-insensitively.
 */
export function groupOwnsScope(ownerGroupPath: string, groupPath: string | undefined): boolean {
  if (!groupPath) return false;
  const owner = ownerGroupPath.toLowerCase();
  const scope = groupPath.toLowerCase();
  return scope === owner || scope.startsWith(`${owner}/`);
}

/**
 * Nearest-wins for slots, union with nearer removals for extras (D4). Pure.
 * `roleScopes` names the layer each slot's value came from.
 */
export function mergeSkillBindings(
  chain: readonly SkillBindingScope[],
  rows: readonly SkillBindingRecord[],
): { roles: Record<string, SlotBindingValue>; roleScopes: Record<string, SkillBindingScope>; extraSkills: SkillRef[] } {
  const keyOf = (scope: SkillBindingScope) => `${scope.scopeKind}:${scope.scopeKind === "system" ? "" : scope.scopeRef ?? ""}`;
  const byScope = new Map(rows.map((row) => [keyOf(row), row]));
  const ordered = chain.map((scope) => byScope.get(keyOf(scope))).filter((row): row is SkillBindingRecord => row !== undefined);

  const roles: Record<string, SlotBindingValue> = {};
  const roleScopes: Record<string, SkillBindingScope> = {};
  const decided = new Set<string>();
  for (const row of ordered) {
    for (const [role, ref] of Object.entries(row.roles ?? {})) {
      if (decided.has(role)) continue;
      decided.add(role);
      if (!ref) continue;
      roles[role] = ref;
      roleScopes[role] = { scopeKind: row.scopeKind, ...(row.scopeRef ? { scopeRef: row.scopeRef } : {}) };
    }
  }

  // Walk far → near so a nearer removal or re-add wins.
  const extras = new Map<string, SkillRef>();
  for (const row of [...ordered].reverse()) {
    for (const entry of row.extraSkills ?? []) {
      if ("remove" in entry) extras.delete(entry.remove);
      else extras.set(entry.skill, entry);
    }
  }
  return { roles, roleScopes, extraSkills: [...extras.values()] };
}

/**
 * Why a bound skill's package cannot be used, judged from its registry row
 * alone; undefined when the row allows it. The task resolver and the
 * effective settings route share it, so they cannot disagree.
 */
export function skillSourceProblem(ref: Pick<SkillRef, "incarnation">, source: Pick<SkillSourceRecord, "incarnation" | "status"> | undefined): string | undefined {
  if (!source) return "技能包不存在或已删除";
  // The name was released and re-registered by someone else: the binding
  // was made against a different package and must not follow the name.
  if (ref.incarnation && ref.incarnation !== source.incarnation) return "该包名已被重新登记，原绑定失效，请重新绑定";
  if (source.status === "delisted") return "技能包已被管理员下架";
  return undefined;
}

export class SkillResolver {
  private readonly readFileImpl: (filePath: string) => Promise<string>;

  constructor(private readonly deps: SkillResolverDeps) {
    this.readFileImpl = deps.readFileImpl ?? ((filePath) => readFile(filePath, "utf8"));
  }

  async resolve(input: {
    taskId: string;
    trigger: TriggerType;
    projectId?: number | string;
    projectPath?: string;
  }): Promise<ResolvedTaskSkills> {
    const warnings: string[] = [];
    const chain = skillBindingChain(input.projectId, input.projectPath);
    const merged = mergeSkillBindings(chain, await this.deps.store.listSkillBindings(chain));
    const role = skillRoleForTrigger(input.trigger)?.id;
    const roleValue = role ? merged.roles[role] : undefined;
    const roleRef = isSlotTextPrompt(roleValue) ? undefined : roleValue;
    const roleText: ResolvedRoleText | undefined = role && isSlotTextPrompt(roleValue)
      ? { role, text: roleValue.text, ...merged.roleScopes[role]! }
      : undefined;

    // Every package is described by the manifest of the exact version loaded,
    // never by the package's current sync: a binding pinned to an older sha
    // must keep that sha's skills and paths.
    const packages = new Map<string, { source: SkillSourceRecord; sha: string; manifest: SkillPackageManifest }>();
    const pin = async (ref: SkillRef, reason: string): Promise<{ source: SkillSourceRecord; sha: string; entry: SkillManifestEntry; manifest: SkillPackageManifest } | string> => {
      const parsed = parseQualifiedSkill(ref.skill);
      if (!parsed) return `${reason} ${ref.skill}：必须写成 <包名>:<技能名>`;
      const source = await this.deps.store.getSkillSource(parsed.packageName);
      const problem = skillSourceProblem(ref, source);
      if (problem || !source) return `${reason} ${ref.skill}：${problem}`;
      const already = packages.get(source.name);
      // The version this reference expects: its pin, else the current sync.
      // One task mounts one version per package, so a second reference that
      // expects another version is skipped rather than silently served the first.
      const expected = ref.pinnedSha ?? source.currentSha;
      if (already && expected !== already.sha) {
        return `${reason} ${ref.skill}：期望的版本 ${expected?.slice(0, 12) ?? "（未同步）"} 与本任务已加载的 ${source.name}@${already.sha.slice(0, 12)} 不一致，已跳过`;
      }
      const sha = already?.sha ?? expected;
      if (!sha) return `${reason} ${ref.skill}：技能包还没有同步过`;
      if (!(await this.deps.skillStore.hasVersion(source.name, sha))) {
        return `${reason} ${ref.skill}：版本 ${sha.slice(0, 12)} 未发布到技能存储，请重新同步`;
      }
      const manifest = already?.manifest ?? await this.deps.skillStore.readVersionManifest(source.name, sha);
      if (!manifest) return `${reason} ${ref.skill}：版本 ${sha.slice(0, 12)} 缺少版本清单，请重新同步`;
      const entry = manifest.skills.find((skill) => skill.name === parsed.skill);
      if (!entry) return `${reason} ${ref.skill}：版本 ${sha.slice(0, 12)} 中没有这个技能`;
      packages.set(source.name, { source, sha, manifest });
      return { source, sha, entry, manifest };
    };

    let roleSkill: ResolvedRoleSkill | undefined;
    let roleSkillProblem: ResolvedTaskSkills["roleSkillProblem"];
    if (role && roleRef) {
      const pinned = await pin(roleRef, `槽位 ${role} 绑定的技能`);
      if (typeof pinned === "string") {
        warnings.push(pinned);
        roleSkillProblem = { role, skill: roleRef.skill, detail: pinned };
      } else {
        roleSkill = {
          role,
          skill: roleRef.skill,
          packageName: pinned.source.name,
          packageSha: pinned.sha,
          entry: pinned.entry,
          ...merged.roleScopes[role]!,
          ...(roleRef.text ? { text: roleRef.text } : {}),
        };
      }
    }
    for (const extra of merged.extraSkills) {
      const pinned = await pin(extra, "按需技能");
      if (typeof pinned === "string") warnings.push(pinned);
    }

    const resolvedPackages: ResolvedSkillPackage[] = [];
    const snapshots: SkillSnapshot[] = [];
    const createdAt = new Date().toISOString();
    for (const { source, sha, manifest } of packages.values()) {
      const hostPath = this.deps.skillStore.versionPath(source.name, sha);
      const containerPath = path.posix.join(RUNNER_SKILL_ROOT, source.name, sha);
      resolvedPackages.push({ name: source.name, sha, hostPath, containerPath });
      for (const entry of manifest.skills) {
        let content: string;
        try {
          content = await this.readFileImpl(path.join(hostPath, entry.path));
        } catch {
          warnings.push(`${source.name}:${entry.name} 的 ${entry.path} 在版本 ${sha.slice(0, 12)} 中不可读，已跳过`);
          continue;
        }
        const isRoleSkill = roleSkill?.packageName === source.name && roleSkill.entry.name === entry.name;
        snapshots.push({
          id: createHash("sha256").update(`${input.taskId}:${source.name}:${entry.name}`).digest("hex").slice(0, 32),
          taskId: input.taskId,
          name: `${source.name}:${entry.name}`,
          source: "package",
          contentHash: createHash("sha256").update(content).digest("hex"),
          content,
          filePath: path.posix.join(containerPath, entry.path),
          packageName: source.name,
          packageSha: sha,
          ...(isRoleSkill ? { role: roleSkill!.role } : {}),
          createdAt,
        });
      }
    }
    return {
      packages: resolvedPackages,
      snapshots,
      ...(roleSkill ? { roleSkill } : {}),
      ...(roleText ? { roleText } : {}),
      ...(roleSkillProblem ? { roleSkillProblem } : {}),
      warnings,
    };
  }
}
