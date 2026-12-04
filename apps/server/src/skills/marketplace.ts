/**
 * Marketplace sources (prompt-skill-separation-plan D18).
 *
 * A repository laid out as a Claude Code plugin marketplace lists its plugins
 * in `.claude-plugin/marketplace.json`:
 *
 *   { "name": "sample-marketplace", "owner": {...},
 *     "plugins": [{ "name": "gitlab-helper", "description": "...", "source": "./gitlab-helper" }] }
 *
 * Registered without a subdir, such a source becomes one package per plugin,
 * named `<prefix>-<plugin>` where the prefix is the name the user typed. Each
 * plugin is published from its own directory exactly as a package registered
 * with that subdir would be, so `../../references/...` resolves inside it.
 */
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

import { SkillPackageError, validatePackageName, validatePackageSubdir } from "./package.ts";

export const MARKETPLACE_MANIFEST_PATH = ".claude-plugin/marketplace.json";
const MAX_MARKETPLACE_BYTES = 256 * 1024;
const MAX_MARKETPLACE_PLUGINS = 100;

export interface MarketplacePlugin {
  /** The plugin's `name` as marketplace.json writes it. */
  name: string;
  description?: string;
  /** Plugin directory inside the source; absent for a plugin at the root. */
  subdir?: string;
  /** Whether the plugin directory has a `skills/` directory; reference-only plugins do not. */
  hasSkills: boolean;
}

export interface SkillMarketplace {
  name: string;
  plugins: MarketplacePlugin[];
  /** Plugins that were listed but cannot be used, and why. */
  warnings: string[];
}

/**
 * Reads `.claude-plugin/marketplace.json` from a fetched source. Undefined
 * when there is none; a file that is present but malformed is an error, so a
 * broken marketplace never silently registers as a single package.
 */
export async function readMarketplace(root: string): Promise<SkillMarketplace | undefined> {
  const file = path.join(root, MARKETPLACE_MANIFEST_PATH);
  let info;
  try {
    info = await lstat(file);
  } catch {
    return undefined;
  }
  if (!info.isFile()) throw new SkillPackageError(`${MARKETPLACE_MANIFEST_PATH} 不是普通文件`);
  if (info.size > MAX_MARKETPLACE_BYTES) throw new SkillPackageError(`${MARKETPLACE_MANIFEST_PATH} 超过 ${MAX_MARKETPLACE_BYTES} 字节`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new SkillPackageError(`${MARKETPLACE_MANIFEST_PATH} 不是合法的 JSON`);
  }
  const manifest = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  const name = typeof manifest.name === "string" ? manifest.name.trim() : "";
  if (!name || name.length > 100) throw new SkillPackageError(`${MARKETPLACE_MANIFEST_PATH} 缺少 name，或 name 超过 100 个字符`);
  if (!Array.isArray(manifest.plugins)) throw new SkillPackageError(`${MARKETPLACE_MANIFEST_PATH} 缺少 plugins 列表`);
  if (manifest.plugins.length > MAX_MARKETPLACE_PLUGINS) {
    throw new SkillPackageError(`${MARKETPLACE_MANIFEST_PATH} 的插件数超过上限 ${MAX_MARKETPLACE_PLUGINS}`);
  }
  const plugins: MarketplacePlugin[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of manifest.plugins.entries()) {
    const plugin = entry && typeof entry === "object" && !Array.isArray(entry) ? entry as Record<string, unknown> : {};
    const pluginName = typeof plugin.name === "string" ? plugin.name.trim() : "";
    if (!pluginName) {
      warnings.push(`plugins[${index}] 缺少 name，已跳过`);
      continue;
    }
    if (seen.has(pluginName)) {
      warnings.push(`插件 ${pluginName} 重复出现，只用第一个`);
      continue;
    }
    // Only plugins inside this repository; Claude Code also allows
    // `{ source: "github", ... }` objects pointing elsewhere.
    if (typeof plugin.source !== "string") {
      warnings.push(`插件 ${pluginName} 的 source 不是仓库内的相对目录，已跳过`);
      continue;
    }
    let subdir: string | undefined;
    const source = plugin.source.trim();
    if (!["", ".", "./"].includes(source)) {
      try {
        subdir = validatePackageSubdir(source);
      } catch {
        warnings.push(`插件 ${pluginName} 的 source ${source} 不是仓库内的相对目录，已跳过`);
        continue;
      }
    }
    seen.add(pluginName);
    plugins.push({
      name: pluginName,
      ...(typeof plugin.description === "string" && plugin.description.trim()
        ? { description: plugin.description.trim().slice(0, 500) }
        : {}),
      ...(subdir ? { subdir } : {}),
      hasSkills: await isDirectory(path.join(root, subdir ?? "", "skills")),
    });
  }
  return { name, plugins, warnings };
}

/** A plugin name as a package-name segment: lowercase, runs of other characters become `-`. */
export function pluginNameSlug(pluginName: string): string {
  return pluginName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * `<prefix>-<plugin>`, or undefined when that is not a valid package name
 * (too long, reserved, or the plugin name has no usable characters).
 */
export function marketplacePackageName(prefix: string, pluginName: string): string | undefined {
  const slug = pluginNameSlug(pluginName);
  if (!slug) return undefined;
  const name = `${prefix}-${slug}`;
  try {
    validatePackageName(name);
    return name;
  } catch {
    return undefined;
  }
}

/** The prefix a member was registered under, recovered from its name and plugin. */
export function marketplacePrefixOf(source: { name: string; pluginName?: string }): string | undefined {
  if (!source.pluginName) return undefined;
  const suffix = `-${pluginNameSlug(source.pluginName)}`;
  return source.name.endsWith(suffix) && source.name.length > suffix.length ? source.name.slice(0, -suffix.length) : undefined;
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isDirectory();
  } catch {
    return false;
  }
}
