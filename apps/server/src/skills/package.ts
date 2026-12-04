/**
 * Skill package layout and manifest (prompt-skill-separation-plan §2.3d).
 *
 * A package is a directory tree:
 *
 *   <root>/skills/<skill>/SKILL.md   one directory per skill
 *   <root>/skills/<skill>/**         the skill's private files
 *   <root>/references/**             package-wide shared references
 *
 * Skills stay plain: ci-agent reads only the standard `name` and
 * `description` frontmatter fields and asks nothing else of a skill. Which
 * slot a skill fills is the binding's decision, and every ci-agent contract
 * (environment, output format, permissions) is stated by the system prompt
 * around the skill, never inside it.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

export const SKILL_PACKAGE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;
export const RESERVED_SKILL_PACKAGE_NAMES: readonly string[] = ["ci-agent", "system", "global"];
const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const QUALIFIED_SKILL_PATTERN = /^([a-z0-9][a-z0-9-]{1,62}):([a-z0-9][a-z0-9._-]{0,63})$/i;
/** Guards against a package that is really a monorepo or a mistaken path. */
const MAX_SKILLS_PER_PACKAGE = 200;
const MAX_SKILL_FILE_BYTES = 256 * 1024;

export interface SkillManifestEntry {
  name: string;
  description?: string;
  /** Path of SKILL.md relative to the package root. */
  path: string;
}

export interface SkillPackageManifest {
  skills: SkillManifestEntry[];
  /** Problems that do not invalidate the package. */
  warnings: string[];
}

export class SkillPackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillPackageError";
  }
}

export function validatePackageName(name: string): void {
  if (!SKILL_PACKAGE_NAME_PATTERN.test(name)) {
    throw new SkillPackageError("包名只能使用小写字母、数字和连字符，2–63 个字符，且以字母或数字开头");
  }
  if (RESERVED_SKILL_PACKAGE_NAMES.includes(name)) {
    throw new SkillPackageError(`包名 ${name} 是保留名`);
  }
}

/** A relative package root inside a source: no absolute path, no `..`, no empty segment. */
export function validatePackageSubdir(subdir: string): string {
  const trimmed = subdir.trim().replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (
    trimmed === "" ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    trimmed.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new SkillPackageError("子目录必须是源内的相对路径，不能包含 .. 或空段");
  }
  return trimmed;
}

export function parseQualifiedSkill(value: string): { packageName: string; skill: string } | undefined {
  const match = QUALIFIED_SKILL_PATTERN.exec(value.trim());
  return match ? { packageName: match[1]!.toLowerCase(), skill: match[2]! } : undefined;
}

interface Frontmatter {
  scalars: Map<string, string>;
  lists: Map<string, string[]>;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  const quoted = /^(['"])(.*)\1$/.exec(trimmed);
  return quoted ? quoted[2]! : trimmed.replace(/\s+#.*$/, "");
}

/** Parses the leading `---` block; returns undefined when there is none. */
export function parseFrontmatter(content: string): Frontmatter | undefined {
  const text = content.replace(/^﻿/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) {
    return undefined;
  }
  const scalars = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const lines = match[1]!.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const field = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(lines[index]!);
    if (!field) {
      continue;
    }
    const key = field[1]!;
    const raw = field[2]!.trim();
    if (raw.startsWith("[")) {
      const inner = raw.replace(/^\[/, "").replace(/\].*$/, "");
      lists.set(key, inner.split(",").map(unquote).filter((item) => item !== ""));
    } else if (raw === "") {
      const items: string[] = [];
      while (index + 1 < lines.length) {
        const item = /^[ \t]+-[ \t]+(.+)$/.exec(lines[index + 1]!);
        if (!item) {
          break;
        }
        items.push(unquote(item[1]!));
        index += 1;
      }
      if (items.length > 0) {
        lists.set(key, items);
      }
    } else {
      scalars.set(key, unquote(raw));
    }
  }
  return { scalars, lists };
}

/** Builds one manifest entry from a SKILL.md; pure, for tests and sync alike. */
export function manifestEntryFromSkill(
  directoryName: string,
  relativePath: string,
  content: string,
): SkillManifestEntry {
  const frontmatter = parseFrontmatter(content);
  const name = frontmatter?.scalars.get("name") ?? directoryName;
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new SkillPackageError(`${relativePath}: 技能名 "${name}" 不合法`);
  }
  return {
    name,
    ...(frontmatter?.scalars.get("description") ? { description: frontmatter.scalars.get("description")! } : {}),
    path: relativePath,
  };
}

/**
 * Reads and validates a checked-out package. Throws `SkillPackageError` for a
 * package that must not be published; everything else lands in `warnings`.
 */
export async function readSkillPackage(root: string): Promise<SkillPackageManifest> {
  const skillsDir = path.join(root, "skills");
  let entries;
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch {
    throw new SkillPackageError("技能包根目录下缺少 skills/ 目录");
  }
  const warnings: string[] = [];
  const skills: SkillManifestEntry[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }
    const relativePath = path.posix.join("skills", entry.name, "SKILL.md");
    const filePath = path.join(root, relativePath);
    let size: number;
    try {
      size = (await stat(filePath)).size;
    } catch {
      warnings.push(`${relativePath} 不存在，已忽略目录 skills/${entry.name}`);
      continue;
    }
    if (size > MAX_SKILL_FILE_BYTES) {
      throw new SkillPackageError(`${relativePath} 超过 ${MAX_SKILL_FILE_BYTES} 字节`);
    }
    skills.push(manifestEntryFromSkill(entry.name, relativePath, await readFile(filePath, "utf8")));
    if (skills.length > MAX_SKILLS_PER_PACKAGE) {
      throw new SkillPackageError(`技能数量超过上限 ${MAX_SKILLS_PER_PACKAGE}`);
    }
  }
  if (skills.length === 0) {
    throw new SkillPackageError("skills/ 下没有任何包含 SKILL.md 的技能目录");
  }
  const seen = new Set<string>();
  for (const skill of skills) {
    if (seen.has(skill.name)) {
      throw new SkillPackageError(`技能名 ${skill.name} 在包内重复`);
    }
    seen.add(skill.name);
  }
  return { skills, warnings };
}
