/**
 * Project profile phase 3 (design §2.5.1, §2.5.2, §2.6.2): pure parsing and
 * resolution of dependency manifests. No I/O here: the scanner
 * (`modules/project-profile/dependency-scan.ts`) reads files through the GitLab API and hands
 * their text in; tests drive these functions directly.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import type { DependencyEcosystem, PublishedPackage, RawManifestDependency } from "@ci-agent/shared";

/** Files whose change on the default branch warrants a manifest rescan (push trigger, §2.5.2). */
export const MANIFEST_FILE_NAMES = new Set(["package.json", "pnpm-workspace.yaml", "go.mod", "go.work"]);

/** Directories never walked when looking for nested manifests. */
const SKIPPED_DIRS = new Set(["node_modules", "vendor", "third_party", "testdata", ".git"]);

export interface ParsedPackageJson {
  name?: string;
  version?: string;
  private: boolean;
  /** `workspaces` (npm / yarn) patterns. */
  workspaces: string[];
  dependencies: RawManifestDependency[];
}

const NPM_DEP_KINDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

/** Parses a package.json; undefined when it is not a JSON object. */
export function parsePackageJson(text: string, manifestPath: string): ParsedPackageJson | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const json = data as Record<string, unknown>;
  const dependencies: RawManifestDependency[] = [];
  for (const depKind of NPM_DEP_KINDS) {
    const map = json[depKind];
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    for (const [name, spec] of Object.entries(map as Record<string, unknown>)) {
      if (typeof spec !== "string" || !name) continue;
      dependencies.push({ ecosystem: "npm", name, spec, manifestPath, depKind });
    }
  }
  const rawWorkspaces = json.workspaces;
  const workspaces = Array.isArray(rawWorkspaces)
    ? rawWorkspaces
    : rawWorkspaces && typeof rawWorkspaces === "object" && Array.isArray((rawWorkspaces as { packages?: unknown }).packages)
      ? ((rawWorkspaces as { packages: unknown[] }).packages)
      : [];
  return {
    ...(typeof json.name === "string" && json.name ? { name: json.name } : {}),
    ...(typeof json.version === "string" && json.version ? { version: json.version } : {}),
    private: json.private === true,
    workspaces: workspaces.filter((entry): entry is string => typeof entry === "string"),
    dependencies,
  };
}

/**
 * The `packages:` list of a pnpm-workspace.yaml. A tiny reader instead of a
 * YAML library: the key only ever holds a flat list of quoted or bare globs.
 */
/** `'a', "libs/{ui,core}"` → items; commas inside quotes or braces do not split. */
function splitInlineList(body: string): string[] {
  const items: string[] = [];
  let quote = "";
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i]!;
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "{") depth += 1;
    else if (char === "}") depth = Math.max(0, depth - 1);
    else if (char === "," && depth === 0) {
      items.push(body.slice(start, i));
      start = i + 1;
    }
  }
  items.push(body.slice(start));
  return items;
}

export function parsePnpmWorkspace(text: string): string[] {
  const out: string[] = [];
  let inPackages = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    if (/^\S/.test(line)) {
      inPackages = /^packages\s*:\s*$/.test(line);
      const inline = /^packages\s*:\s*\[(.*)\]\s*$/.exec(line);
      if (inline) {
        for (const item of splitInlineList(inline[1]!)) {
          const value = unquote(item.trim());
          if (value) out.push(value);
        }
      }
      continue;
    }
    if (!inPackages) continue;
    const item = /^\s*-\s*(.+?)\s*$/.exec(line);
    if (item) {
      const value = unquote(item[1]!);
      if (value) out.push(value);
    }
  }
  return out;
}

function unquote(value: string): string {
  return value.replace(/^(['"])(.*)\1$/, "$2");
}

export interface ParsedGoMod {
  module?: string;
  /** `require` entries, `replace` applied (see RawManifestDependency.replaceTarget). */
  dependencies: RawManifestDependency[];
  /** Directories (repo-relative, normalized) a local `replace X => ./dir` points at, with the replaced module. */
  localReplaces: Array<{ module: string; dir: string }>;
}

/** Parses a go.mod; `manifestPath` is repo-relative (used to resolve local replaces). */
export function parseGoMod(text: string, manifestPath: string): ParsedGoMod {
  const lines = stripGoComments(text).split(/\r?\n/);
  let module: string | undefined;
  const requires: Array<{ name: string; version: string }> = [];
  const replaces: Array<{ from: string; fromVersion?: string; to: string; toVersion?: string }> = [];
  let block: "require" | "replace" | undefined;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (block) {
      if (line === ")") {
        block = undefined;
        continue;
      }
      if (block === "require") pushRequire(line, requires);
      else pushReplace(line, replaces);
      continue;
    }
    const moduleMatch = /^module\s+(\S+)/.exec(line);
    if (moduleMatch) {
      module = unquote(moduleMatch[1]!);
      continue;
    }
    const open = /^(require|replace)\s*\($/.exec(line);
    if (open) {
      block = open[1] as "require" | "replace";
      continue;
    }
    const single = /^(require|replace)\s+(.+)$/.exec(line);
    if (single) {
      if (single[1] === "require") pushRequire(single[2]!, requires);
      else pushReplace(single[2]!, replaces);
    }
  }
  const dir = path.posix.dirname(manifestPath);
  const localReplaces: ParsedGoMod["localReplaces"] = [];
  const isLocal = (to: string) => to.startsWith("./") || to.startsWith("../") || to === ".";
  for (const replace of replaces) {
    if (!isLocal(replace.to)) continue;
    const target = path.posix.normalize(path.posix.join(dir, replace.to));
    if (!target.startsWith("..")) localReplaces.push({ module: replace.from, dir: target === "." ? "" : target });
  }
  // Go's rule: a replace naming a version applies to that version only and wins over an unversioned one.
  const replacementFor = (name: string, version: string): { to: string; toVersion?: string } | undefined => {
    const rule = replaces.find((candidate) => candidate.from === name && candidate.fromVersion === version)
      ?? replaces.find((candidate) => candidate.from === name && !candidate.fromVersion);
    if (!rule) return undefined;
    return isLocal(rule.to) ? { to: "" } : { to: rule.to, ...(rule.toVersion ? { toVersion: rule.toVersion } : {}) };
  };
  const dependencies: RawManifestDependency[] = [];
  for (const require of requires) {
    const replacement = replacementFor(require.name, require.version);
    if (replacement && replacement.to === "") continue; // local: the same repository
    dependencies.push({
      ecosystem: "go",
      name: require.name,
      spec: replacement?.toVersion ?? require.version,
      manifestPath,
      depKind: "require",
      ...(replacement ? { replaceTarget: replacement.to } : {}),
    });
  }
  return { ...(module ? { module } : {}), dependencies, localReplaces };
}

function stripGoComments(text: string): string {
  return text.replace(/\/\/.*$/gm, "");
}

function pushRequire(body: string, out: Array<{ name: string; version: string }>): void {
  const parts = body.split(/\s+/);
  if (parts.length >= 2 && parts[0]) out.push({ name: unquote(parts[0]), version: parts[1]! });
}

function pushReplace(
  body: string,
  out: Array<{ from: string; fromVersion?: string; to: string; toVersion?: string }>,
): void {
  const [left, right] = body.split("=>").map((side) => side?.trim().split(/\s+/) ?? []);
  if (!left?.[0] || !right?.[0]) return;
  out.push({
    from: unquote(left[0]),
    ...(left[1] ? { fromVersion: left[1] } : {}),
    to: unquote(right[0]),
    ...(right[1] ? { toVersion: right[1] } : {}),
  });
}

/** `use` directories of a go.work, repo-relative. */
export function parseGoWork(text: string, manifestPath: string): string[] {
  const dir = path.posix.dirname(manifestPath);
  const out: string[] = [];
  let inBlock = false;
  for (const raw of stripGoComments(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (inBlock) {
      if (line === ")") inBlock = false;
      else out.push(line);
      continue;
    }
    if (/^use\s*\($/.test(line)) inBlock = true;
    else {
      const single = /^use\s+(\S+)/.exec(line);
      if (single) out.push(single[1]!);
    }
  }
  return out
    .map((entry) => path.posix.normalize(path.posix.join(dir, unquote(entry))))
    .filter((entry) => !entry.startsWith(".."))
    .map((entry) => (entry === "." ? "" : entry));
}

/**
 * Directories a workspace glob may match, given the directories that exist
 * one level below its fixed prefix. Only `prefix/*` and `prefix/**` (capped
 * by the caller's depth) are expanded; a plain path matches itself.
 */
export function workspaceGlobPrefix(pattern: string): { prefix: string; depth: number } | undefined {
  const clean = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  // Over-long patterns are not walked at all.
  if (!clean || clean.length > MAX_WORKSPACE_PATTERN || clean.startsWith("!") || clean.startsWith("..")) return undefined;
  const star = clean.search(/[*?[{]/);
  if (star < 0) return { prefix: clean, depth: 0 };
  // The walk starts at the last whole directory before the wildcard: `apps/app-*` lists `apps`.
  const slash = clean.lastIndexOf("/", star);
  const prefix = slash < 0 ? "" : clean.slice(0, slash);
  const rest = clean.slice(slash + 1);
  return { prefix, depth: rest.includes("**") ? 3 : rest.split("/").length };
}

/**
 * Whether a directory matches the whole workspace pattern, not only its
 * prefix: `packages/<name>/src` (a star in the middle) takes `packages/a/src`, not `packages/a/fixtures`
 *. `*` is one segment, `**` any number, `?` one character;
 * `[...]` a character class, `{a,b}` alternatives.
 */
export function matchesWorkspaceGlob(pattern: string, dir: string): boolean {
  // Length first, then a bounded expansion: no repository pattern can exhaust the stack.
  if (pattern.length > MAX_WORKSPACE_PATTERN) return false;
  // Braces within one segment are matched in place, however many combinations they spell;
  // only alternatives spanning `/` are expanded, within the bound.
  if (/\{[^}]*\/[^}]*\}/.test(pattern)) return expandBraces(pattern).some((one) => !one.includes("{") && matchesWorkspaceGlob(one, dir));
  const clean = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  // Bounded input, linear matchers, no regex: a repository's pattern cannot stall the server.
  if (clean.length > 200) return false;
  const globs = clean.split("/");
  const parts = dir.split("/");
  if (globs.length > 20 || parts.length > 40) return false;
  // `**` segments: at most one of them is expanded (the walk is 3 levels deep anyway).
  const memo = new Map<number, boolean>();
  const match = (g: number, p: number): boolean => {
    const key = g * 64 + p;
    const known = memo.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (g === globs.length) result = p === parts.length;
    else if (globs[g] === "**") result = match(g + 1, p) || (p < parts.length && match(g, p + 1));
    else result = p < parts.length && wildcardSegment(globs[g]!, parts[p]!) && match(g + 1, p + 1);
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

type GlobToken =
  | { kind: "star" }
  | { kind: "any" }
  | { kind: "char"; char: string }
  | { kind: "class"; negate: boolean; ranges: Array<[string, string]> };

/** `app-[12]*` → tokens; an unclosed `[` is a literal. */
function globTokens(glob: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i]!;
    if (char === "*") tokens.push({ kind: "star" });
    else if (char === "?") tokens.push({ kind: "any" });
    else if (char === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close < 0) {
        tokens.push({ kind: "char", char });
        continue;
      }
      let body = glob.slice(i + 1, close);
      const negate = body.startsWith("!") || body.startsWith("^");
      if (negate) body = body.slice(1);
      const ranges: Array<[string, string]> = [];
      for (let j = 0; j < body.length; j += 1) {
        if (body[j + 1] === "-" && j + 2 < body.length) {
          ranges.push([body[j]!, body[j + 2]!]);
          j += 2;
        } else ranges.push([body[j]!, body[j]!]);
      }
      tokens.push({ kind: "class", negate, ranges });
      i = close;
    } else tokens.push({ kind: "char", char });
  }
  return tokens;
}

function tokenMatches(token: GlobToken, char: string): boolean {
  if (token.kind === "any") return true;
  if (token.kind === "char") return token.char === char;
  if (token.kind === "class") return token.ranges.some(([from, to]) => char >= from && char <= to) !== token.negate;
  return false;
}

/**
 * One path segment against `*`, `?`, `[...]` and `{a,b}` (expanded per segment, each option keeping its wildcards):
 * memoized over (token, position), so at most tokens × (length + 1) states —
 * bounded however the pattern is written.
 */
function wildcardSegment(glob: string, name: string): boolean {
  if (name.length > 255) return false;
  // Braces within one segment: its own expansion, each option keeping its wildcards (`{ui-*,core}`),
  // capped far above what a segment spells in practice.
  if (glob.includes("{")) {
    const options = expandBraces(glob, { maxGroups: 8, maxPatterns: 256 });
    return options.some((option) => !option.includes("{") && wildcardSegment(option, name));
  }
  const tokens = globTokens(glob);
  const memo = new Map<number, boolean>();
  const width = name.length + 1;
  const match = (t: number, n: number): boolean => {
    const key = t * width + n;
    const known = memo.get(key);
    if (known !== undefined) return known;
    let result = false;
    const token = tokens[t];
    if (!token) result = n === name.length;
    else if (token.kind === "star") {
      for (let next = n; next <= name.length && !result; next += 1) result = match(t + 1, next);
    } else result = n < name.length && tokenMatches(token, name[n]!) && match(t + 1, n + 1);
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

const MAX_WORKSPACE_PATTERN = 200;

/** `{a,b}` alternatives expanded (not nested), iteratively: at most 6 groups and 32 patterns; past that, no expansion. */
export function expandBraces(pattern: string, limits: { maxGroups: number; maxPatterns: number } = { maxGroups: 6, maxPatterns: 32 }): string[] {
  let current = [pattern];
  for (let group = 0; group < limits.maxGroups; group += 1) {
    const next: string[] = [];
    let expanded = false;
    for (const item of current) {
      const open = item.indexOf("{");
      const close = open < 0 ? -1 : item.indexOf("}", open);
      if (open < 0 || close < 0) {
        next.push(item);
        continue;
      }
      expanded = true;
      for (const option of item.slice(open + 1, close).split(",")) {
        next.push(`${item.slice(0, open)}${option}${item.slice(close + 1)}`);
        if (next.length > limits.maxPatterns) return [];
      }
    }
    current = next;
    if (!expanded) return current;
  }
  return current.filter((item) => !item.includes("{"));
}

/** Whether a tree walk should descend into `name`. */
export function walkableDir(name: string): boolean {
  return !SKIPPED_DIRS.has(name) && !name.startsWith(".");
}

/** What one project publishes and depends on, from its manifests. */
export interface ProjectManifests {
  published: PublishedPackage[];
  rawDeps: RawManifestDependency[];
  /** Nested Go modules reached by a local `replace` / `go.work` `use`, by directory. */
  nestedGoModules: Array<{ dir: string; module: string }>;
  /** Directories under a nested Go module holding `.proto` files (API roots, §2.6.2). */
  protoRoots: string[];
}

/**
 * Hash of the package catalog (§2.5.2 `catalogVersion`): every (ecosystem,
 * name, project) a scan knows. A project parsed against an older catalog is
 * re-resolved from its raw dependencies without refetching anything.
 */
export function catalogVersion(
  entries: ReadonlyArray<{ ecosystem: DependencyEcosystem; packageName: string; projectId: number; primary?: boolean; sourceProjectId?: number | null }>,
): string {
  // Flags too: a provider that only became primary / a mirror changes resolution.
  const lines = entries
    .map((entry) => `${entry.ecosystem}\t${entry.packageName}\t${entry.projectId}\t${entry.primary === false ? 0 : 1}\t${entry.sourceProjectId ?? ""}`)
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 24);
}

export interface CatalogEntry {
  ecosystem: DependencyEcosystem;
  packageName: string;
  projectId: number;
  /** Mirrors resolve to their source (§2.6.2). */
  sourceProjectId?: number | null;
  primary: boolean;
}

export interface ResolvedDependency {
  ecosystem: DependencyEcosystem;
  packageName: string;
  providerProjectId: number;
  versionSpec: string;
  manifestPath: string;
  depKind: RawManifestDependency["depKind"];
}

/**
 * Raw dependencies → internal ones (§2.5.1): a dependency is internal when an
 * already-scanned project publishes it. Go `replace => <module>` resolves
 * through the replacement module first (a mirror repo), then the required
 * path; mirrors resolve to their source project. Self-dependencies and
 * external packages are dropped.
 */
export function resolveDependencies(
  consumerProjectId: number,
  rawDeps: readonly RawManifestDependency[],
  catalog: readonly CatalogEntry[],
  /**
   * Scanned projects by GitLab path (`group/sub/repo`), with their mirror
   * source: a `replace` onto a fork that keeps the module name resolves to
   * that fork, not to the original.
   */
  projectsByPath?: ReadonlyMap<string, { projectId: number; sourceProjectId?: number | null }>,
): ResolvedDependency[] {
  const index = new Map<string, CatalogEntry[]>();
  for (const entry of catalog) {
    const key = `${entry.ecosystem}\t${entry.packageName}`;
    const list = index.get(key);
    if (list) list.push(entry);
    else index.set(key, [entry]);
  }
  const pick = (ecosystem: DependencyEcosystem, name: string): CatalogEntry | undefined => {
    const entries = index.get(`${ecosystem}\t${name}`);
    if (!entries?.length) return undefined;
    return entries.find((entry) => entry.primary) ?? entries[0];
  };
  const out: ResolvedDependency[] = [];
  const seen = new Set<string>();
  for (const dep of rawDeps) {
    let entry: CatalogEntry | undefined;
    let provider: number | undefined;
    if (dep.ecosystem === "go" && dep.replaceTarget) {
      const target = goModuleFromReplaceTarget(dep.replaceTarget);
      // `<host>/<group>/<repo>[/vN]`: the scanned project at that path wins over the module name.
      const byPath = projectsByPath && [...projectPathCandidates(target)].map((candidate) => projectsByPath.get(candidate)).find(Boolean);
      if (byPath) provider = byPath.sourceProjectId ?? byPath.projectId;
      else entry = pick("go", target) ?? pick("go", dep.name);
    } else {
      entry = pick(dep.ecosystem, dep.name);
    }
    if (entry) provider = entry.sourceProjectId ?? entry.projectId;
    if (provider === undefined) continue;
    if (provider === consumerProjectId) continue;
    const key = `${dep.ecosystem}\t${dep.name}\t${dep.manifestPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ecosystem: dep.ecosystem,
      packageName: dep.name,
      providerProjectId: provider,
      versionSpec: dep.replaceTarget ? `${dep.replaceTarget} ${dep.spec}`.trim() : dep.spec,
      manifestPath: dep.manifestPath,
      depKind: dep.depKind,
    });
  }
  return out;
}

/**
 * `gitlab.example.com/acme/x-api/v2` → `gitlab.example.com/acme/x-api/v2`, `gitlab.example.com/acme/x-api`
 * (with and without a major suffix). Keys of `projectsByPath` carry the GitLab host, so a
 * `replace` onto another host (`github.com/team/lib`) never matches a project here.
 */
function projectPathCandidates(target: string): Set<string> {
  // `…/repo.git` names the same project as `…/repo` (a replace onto a clone URL).
  const bare = target.replace(/\.git$/, "");
  return new Set([target, bare, bare.replace(/\/v\d+$/, "")].filter(Boolean));
}

/** `gitlab.example.com/acme/x-api` stays as is; a trailing `/vN` major suffix is kept (it is part of the module path). */
export function goModuleFromReplaceTarget(target: string): string {
  return target.replace(/\/+$/, "");
}

/**
 * Same-name packages published by several projects (§2.5.1): non-fork
 * first, then the earliest-created project; mirrors never win over a source.
 * Returns the project id that keeps `primary` for each (ecosystem, name).
 */
export function choosePrimaryPublishers(
  entries: ReadonlyArray<{ ecosystem: DependencyEcosystem; packageName: string; projectId: number; fork: boolean; mirror: boolean }>,
): Map<string, number> {
  const groups = new Map<string, typeof entries[number][]>();
  for (const entry of entries) {
    const key = `${entry.ecosystem}\t${entry.packageName}`;
    const list = groups.get(key);
    if (list) list.push(entry);
    else groups.set(key, [entry]);
  }
  const out = new Map<string, number>();
  for (const [key, list] of groups) {
    const sorted = [...list].sort((a, b) => Number(a.mirror) - Number(b.mirror) || Number(a.fork) - Number(b.fork) || a.projectId - b.projectId);
    out.set(key, sorted[0]!.projectId);
  }
  return out;
}

const BOT_AUTHOR = /(?:^|[\W_])(?:bot|robot|sync|ci|automation|gitlab[-_ ]?ci)(?:$|[\W_])|bot$/i;

/**
 * Mirror detection (§2.6.2): project B mirrors project A when B's root Go
 * module is the module of a nested directory A replaces locally, and B's
 * recent history is mostly sync commits — titles saying so, or one author
 * whose name says it is a bot. One busy human maintainer is not a sync job
 *.
 */
export function looksLikeMirrorHistory(commits: ReadonlyArray<{ authorName: string; title: string }>): boolean {
  if (commits.length === 0) return false;
  const byAuthor = new Map<string, number>();
  let syncTitles = 0;
  for (const commit of commits) {
    byAuthor.set(commit.authorName, (byAuthor.get(commit.authorName) ?? 0) + 1);
    if (/\bsync\b/i.test(commit.title)) syncTitles += 1;
  }
  const [topAuthor, top] = [...byAuthor.entries()].sort((a, b) => b[1] - a[1])[0]!;
  return (top / commits.length >= 0.8 && BOT_AUTHOR.test(topAuthor)) || syncTitles / commits.length >= 0.8;
}

/** Top-level group of a project path (personal namespaces: the project itself). */
export function topLevelGroup(pathWithNamespace: string): string {
  return pathWithNamespace.split("/")[0] ?? pathWithNamespace;
}

/** `https://gitlab.example.com/gitlab/` → `gitlab.example.com/gitlab`: how Go module paths name this GitLab. */
export function gitlabModulePrefix(gitlabUrl: string): string {
  const url = new URL(gitlabUrl);
  return `${url.host}${url.pathname.replace(/\/+$/, "")}`;
}
