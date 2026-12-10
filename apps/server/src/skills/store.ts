/**
 * Skill package sync and immutable storage (prompt-skill-separation-plan §2.3d).
 *
 * Every successful sync publishes the package tree to
 * `<storeRoot>/<package>/<sha>/`, a directory that is never modified again
 * (`<sha>` is a commit for git, a content digest for dir, and the exact
 * version for npm, D16). A task pins one version at launch and mounts that directory read-only, so the
 * version it ran is exactly recoverable — the property the old mutable
 * `the legacy skill mount` bind could not give (a replaced directory kept serving the
 * old inode to retained containers).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { MARKETPLACE_MANIFEST_PATH, readMarketplace, type SkillMarketplace } from "./marketplace.ts";
import { extractNpmTarball } from "./npm-tarball.ts";
import {
  readSkillPackage,
  SKILL_PACKAGE_NAME_PATTERN,
  SkillPackageError,
  validatePackageSubdir,
  type SkillPackageManifest,
} from "./package.ts";
import type { SkillSourceRecord } from "./types.ts";

/** The manifest of one published version, written inside its immutable tree. */
export const VERSION_MANIFEST_FILE = ".ci-agent-manifest.json";

export interface SkillSyncResult {
  sha: string;
  manifest: SkillPackageManifest;
  /** Absolute path of the immutable published tree. */
  path: string;
}

/** One fetched source, ready to publish package subtrees from. */
export interface OpenedSkillSource {
  /** Commit sha (git), content digest (dir) or exact version (npm) of the fetch. */
  fetchedSha: string;
  /** `.claude-plugin/marketplace.json` at the source root, if any (D18). */
  readMarketplace(): Promise<SkillMarketplace | undefined>;
  /** Validates and publishes one package subtree under `<root>/<packageName>/<version>/`. */
  publish(packageName: string, subdir?: string): Promise<SkillSyncResult>;
  /**
   * Validates one package subtree exactly as `publish` would and returns its
   * manifest, without writing anything to the store (registration preview).
   */
  inspect(subdir?: string): Promise<SkillPackageManifest>;
  /** Removes the staging copy; call once done. */
  dispose(): Promise<void>;
}

export interface GitRunner {
  (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number }): Promise<string>;
}

/** Runs `npm` with the given args; resolves stdout. Same shape as the git runner. */
export type NpmRunner = GitRunner;

export interface SkillStoreOptions {
  root: string;
  /**
   * Hosts git sources may be fetched from (exact hostnames). Required: a
   * registry open to every signed-in user must not become a way to make the
   * server reach loopback or internal services. Production passes
   * `skillSourceGitHosts()`.
   */
  allowedGitHosts: readonly string[];
  /** The only host the GitLab token is ever sent to. */
  gitlabHost?: string;
  /** Hard cap on one git operation; a hung remote must not wedge the sync. */
  gitTimeoutMs?: number;
  /** Caps on one published version. */
  maxPackageBytes?: number;
  maxPackageFiles?: number;
  git?: GitRunner;
  /** Registry npm sources are fetched from (`SKILL_NPM_REGISTRY`). */
  npmRegistry?: string;
  npm?: NpmRunner;
}

/** Same mirror the images install from (`NPM_REGISTRY` in docker/*.Dockerfile). */
export const DEFAULT_SKILL_NPM_REGISTRY = "https://registry.npmjs.org";

const NPM_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const NPM_REF_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/;
/** An exact semver version as npm publishes it (build metadata is stripped on publish). */
const NPM_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** An npm package name, optionally scoped (`@demo/legacy-skill-pack`). Never a path, URL or option. */
export function assertNpmPackageName(name: string): void {
  if (name.length > 214 || !NPM_PACKAGE_NAME_PATTERN.test(name)) {
    throw new SkillPackageError("npm 包名不合法，应为 name 或 @scope/name（小写）");
  }
}

/** A dist-tag (`latest`, `next`) or an exact version (`1.2.3`); never a range, path or URL. */
export function assertNpmRef(ref: string): void {
  if (!NPM_REF_PATTERN.test(ref)) {
    throw new SkillPackageError("npm 版本只能是 dist-tag（如 latest）或精确版本（如 1.2.3）");
  }
}

/** Public hosts allowed besides the GitLab host. Cloned anonymously, so only public repositories sync. */
export const DEFAULT_SKILL_SOURCE_HOSTS: readonly string[] = ["github.com"];

/** The GitLab host, the public defaults, and `SKILL_SOURCE_ALLOWED_HOSTS`. */
export function skillSourceGitHosts(gitlabHost: string, extraHosts: readonly string[] = []): string[] {
  return [...new Set([gitlabHost, ...DEFAULT_SKILL_SOURCE_HOSTS, ...extraHosts].map((host) => host.toLowerCase()))];
}

const SHA_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
/** npm version keys: the exact version, plus `+<digest>` when published from a subdir. */
const NPM_VERSION_KEY_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9a-f]{12})?$/;

/** A published version id: a git sha / dir digest, or an npm version key. Safe as one path segment. */
export function isSkillVersionId(value: string): boolean {
  return SHA_PATTERN.test(value) || NPM_VERSION_KEY_PATTERN.test(value);
}
const DEFAULT_GIT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_PACKAGE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_PACKAGE_FILES = 2_000;

export class SkillStore {
  private readonly root: string;
  private readonly gitTimeoutMs: number;
  private readonly git: GitRunner;
  private readonly allowedGitHosts: ReadonlySet<string>;
  private readonly gitlabHost: string | undefined;
  private readonly maxPackageBytes: number;
  private readonly maxPackageFiles: number;
  private readonly npmRegistry: string;
  private readonly npm: NpmRunner;

  constructor(options: SkillStoreOptions) {
    this.root = options.root;
    this.gitTimeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    this.git = options.git ?? runGit;
    this.allowedGitHosts = new Set(options.allowedGitHosts.map((host) => host.toLowerCase()));
    this.gitlabHost = options.gitlabHost?.toLowerCase();
    this.maxPackageBytes = options.maxPackageBytes ?? DEFAULT_MAX_PACKAGE_BYTES;
    this.maxPackageFiles = options.maxPackageFiles ?? DEFAULT_MAX_PACKAGE_FILES;
    this.npmRegistry = options.npmRegistry?.trim() || DEFAULT_SKILL_NPM_REGISTRY;
    this.npm = options.npm ?? runNpm;
  }

  /** Throws unless `url` is https, credential-free, and on an allowed host. */
  assertAllowedGitUrl(url: string): void {
    const host = assertSafeGitUrl(url);
    if (!this.allowedGitHosts.has(host)) {
      throw new SkillPackageError(`git 主机 ${host} 不在允许列表中（SKILL_SOURCE_ALLOWED_HOSTS）`);
    }
  }

  /** Absolute path of a published version; the caller checks it exists. */
  versionPath(packageName: string, sha: string): string {
    if (!isSkillVersionId(sha)) {
      throw new SkillPackageError(`版本号 ${sha} 不合法`);
    }
    return path.join(this.root, packageName, sha);
  }

  /**
   * The manifest of exactly this published version. A binding pinned to an
   * older sha must be validated, enumerated and dependency-resolved against
   * that version, never the package's current one.
   */
  async readVersionManifest(packageName: string, sha: string): Promise<SkillPackageManifest | undefined> {
    try {
      return JSON.parse(await readFile(path.join(this.versionPath(packageName, sha), VERSION_MANIFEST_FILE), "utf8")) as SkillPackageManifest;
    } catch {
      return undefined;
    }
  }

  /** Reads only a skill file named in this immutable published version's manifest. */
  async readVersionSkillFile(packageName: string, sha: string, skillName: string): Promise<string | undefined> {
    const manifest = await this.readVersionManifest(packageName, sha);
    const entry = manifest?.skills.find((skill) => skill.name === skillName);
    if (!entry) return undefined;
    try {
      return await readFile(path.join(this.versionPath(packageName, sha), entry.path), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /**
   * Deletes every published version of a package (purge, D10). The name must
   * be a plain package name, so the target is exactly one direct child of the
   * store root and never the root itself or anything outside it.
   */
  async removePackage(packageName: string): Promise<void> {
    if (!SKILL_PACKAGE_NAME_PATTERN.test(packageName)) {
      throw new SkillPackageError(`包名 ${packageName} 不合法`);
    }
    const root = path.resolve(this.root);
    const target = path.resolve(root, packageName);
    if (path.dirname(target) !== root) {
      throw new SkillPackageError("技能包目录解析到了技能库之外");
    }
    await rm(target, { recursive: true, force: true });
  }

  async hasVersion(packageName: string, sha: string): Promise<boolean> {
    try {
      return (await stat(this.versionPath(packageName, sha))).isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Fetches the source, validates it, and publishes it under its sha. A sha
   * that is already published is not rewritten: the tree is immutable.
   */
  async sync(
    source: Pick<SkillSourceRecord, "name" | "kind" | "location" | "ref" | "subdir">,
    auth?: { token: string },
  ): Promise<SkillSyncResult> {
    const opened = await this.open(source, auth);
    try {
      return await opened.publish(source.name, source.subdir);
    } catch (error) {
      // A marketplace repository registered as one package has no skills/
      // at its root; say what it is instead of only that skills/ is missing.
      if (error instanceof SkillPackageError && !source.subdir && await opened.readMarketplace().catch(() => undefined)) {
        throw new SkillPackageError(`${error.message}。根目录有 ${MARKETPLACE_MANIFEST_PATH}，这是 marketplace 仓库：不填子目录重新登记会按插件登记成多个包，或填子目录只登记其中一个`);
      }
      throw error;
    } finally {
      await opened.dispose();
    }
  }

  /**
   * Fetches the source once into a private staging directory. The handle can
   * publish any number of package subtrees from that one fetch (all plugins
   * of a marketplace, D18) and must be disposed.
   */
  async open(
    source: Pick<SkillSourceRecord, "kind" | "location" | "ref">,
    auth?: { token: string },
  ): Promise<OpenedSkillSource> {
    const staging = await mkdtemp(path.join(tmpdir(), "ci-agent-skill-sync-"));
    try {
      const fetched = path.join(staging, "source");
      const fetchedSha = source.kind === "git"
        ? await this.fetchGit(source.location, source.ref, fetched, auth)
        : source.kind === "npm"
          ? await this.fetchNpm(source.location, source.ref, staging, fetched)
          : await this.copyDirectory(source.location, fetched);
      await rm(path.join(fetched, ".git"), { recursive: true, force: true });
      let published = 0;
      return {
        fetchedSha,
        readMarketplace: () => readMarketplace(fetched),
        publish: (packageName, subdir) =>
          this.publish(source.kind, fetched, fetchedSha, packageName, subdir, path.join(staging, `publish-${published++}`)),
        inspect: async (subdir) => {
          const checkout = subdir ? path.join(fetched, validatePackageSubdir(subdir)) : fetched;
          await this.assertContainedTree(fetched, checkout, subdir);
          return readSkillPackage(checkout);
        },
        dispose: () => rm(staging, { recursive: true, force: true }),
      };
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  private async publish(
    kind: SkillSourceRecord["kind"],
    fetched: string,
    fetchedSha: string,
    packageName: string,
    subdir: string | undefined,
    scratch: string,
  ): Promise<SkillSyncResult> {
    // A version is keyed by what is published, not only by the source
    // commit: the same commit published from another subdir is a different
    // tree and must not land on (or be served from) the first one's directory.
    // npm keeps its readable version and appends a digest of the subdir.
    const subdirDigest = subdir
      ? createHash("sha256").update(`${fetchedSha}:${validatePackageSubdir(subdir)}`).digest("hex")
      : undefined;
    const sha = !subdirDigest ? fetchedSha : kind === "npm" ? `${fetchedSha}+${subdirDigest.slice(0, 12)}` : subdirDigest;
    // Only the package subtree is published: one plugin of a multi-plugin
    // repository becomes one package, and its relative references
    // (`../../references/...`) still resolve inside the published tree.
    const checkout = subdir ? path.join(fetched, validatePackageSubdir(subdir)) : fetched;
    await this.assertContainedTree(fetched, checkout, subdir);
    const target = this.versionPath(packageName, sha);
    if (await this.hasVersion(packageName, sha)) {
      // Already published: report the manifest of the tree tasks will load.
      const published = await this.readVersionManifest(packageName, sha);
      if (published) return { sha, manifest: published, path: target };
    }
    const manifest = await readSkillPackage(checkout);
    // Copied, never moved: the same fetch may publish other plugins, and one
    // plugin's tree may contain another's.
    await cp(checkout, scratch, { recursive: true });
    await writeFile(path.join(scratch, VERSION_MANIFEST_FILE), JSON.stringify(manifest));
    if (!(await this.hasVersion(packageName, sha))) {
      await mkdir(path.dirname(target), { recursive: true });
      try {
        await rename(scratch, target);
      } catch {
        // Cross-device staging: fall back to a copy into a sibling temp dir,
        // then an atomic rename within the store.
        const sibling = `${target}.tmp-${process.pid}-${Date.now()}`;
        await cp(scratch, sibling, { recursive: true });
        await rename(sibling, target);
      }
    }
    return { sha, manifest, path: target };
  }

  /**
   * The package root must be a real directory inside the fetched tree, and
   * the tree must hold no symlinks at all: a symlinked SKILL.md or subdir
   * could point at `/dev/zero` or at server directories. Size and file-count
   * caps apply to the published subtree only, before anything is read: the
   * rest of a monorepo is discarded and must not count against a small plugin.
   */
  private async assertContainedTree(fetched: string, checkout: string, subdir: string | undefined): Promise<void> {
    let info;
    try {
      info = await lstat(checkout);
    } catch {
      throw new SkillPackageError(`源中不存在子目录 ${subdir}`);
    }
    if (!info.isDirectory()) {
      throw new SkillPackageError(subdir ? `子目录 ${subdir} 不是普通目录（不允许符号链接）` : "技能包根目录不是普通目录");
    }
    const realRoot = await realpath(fetched);
    const realCheckout = await realpath(checkout);
    if (realCheckout !== realRoot && !realCheckout.startsWith(`${realRoot}${path.sep}`)) {
      throw new SkillPackageError("子目录解析到了源目录之外");
    }
    let bytes = 0;
    let files = 0;
    const walk = async (directory: string, count: boolean): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          throw new SkillPackageError(`技能包中不允许符号链接：${path.relative(fetched, full)}`);
        }
        if (entry.isDirectory()) {
          await walk(full, count || full === checkout);
        } else if (entry.isFile()) {
          if (!count) continue;
          files += 1;
          bytes += (await lstat(full)).size;
          if (files > this.maxPackageFiles) throw new SkillPackageError(`技能包文件数超过上限 ${this.maxPackageFiles}`);
          if (bytes > this.maxPackageBytes) throw new SkillPackageError(`技能包大小超过上限 ${this.maxPackageBytes} 字节`);
        } else {
          throw new SkillPackageError(`技能包中不允许特殊文件：${path.relative(fetched, full)}`);
        }
      }
    };
    await walk(fetched, checkout === fetched);
  }

  private async fetchGit(url: string, ref: string | undefined, checkout: string, auth?: { token: string }): Promise<string> {
    this.assertAllowedGitUrl(url);
    // The GitLab token goes only to the GitLab host itself, scoped to it in
    // git config so a redirect elsewhere cannot carry it. Other hosts clone
    // anonymously.
    const host = new URL(url).hostname.toLowerCase();
    const sendToken = auth !== undefined && this.gitlabHost !== undefined && host === this.gitlabHost;
    const env: NodeJS.ProcessEnv = {
      GIT_TERMINAL_PROMPT: "0",
      // GitLab's git-over-HTTPS takes OAuth and personal tokens as Basic auth
      // with the `oauth2` username. Passed via env so the token never lands in
      // argv, the clone URL, or the checkout's .git/config.
      ...(sendToken
        ? {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `http.https://${host}/.extraHeader`,
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`oauth2:${auth!.token}`).toString("base64")}`,
        }
        : {}),
    };
    const args = [
      "-c", "core.hooksPath=/dev/null",
      "-c", "credential.helper=",
      // Never follow a redirect to another host, and never fetch submodules or LFS.
      "-c", "http.followRedirects=initial",
      "-c", "protocol.allow=never",
      "-c", "protocol.https.allow=always",
      "clone", "--depth", "1", "--no-tags", "--single-branch",
    ];
    if (ref) {
      args.push("--branch", ref);
    }
    args.push("--", url, checkout);
    await this.git(args, { env, timeoutMs: this.gitTimeoutMs });
    const sha = (await this.git(["rev-parse", "HEAD"], { cwd: checkout, env, timeoutMs: this.gitTimeoutMs })).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      throw new SkillPackageError(`无法解析提交号：${sha.slice(0, 80)}`);
    }
    return sha;
  }

  /**
   * `npm pack <name>@<ref>` against the configured registry, then a checked
   * unpack (see npm-tarball.ts). Returns the exact version npm resolved, which
   * becomes the version directory name. npm runs with a throwaway HOME, cache
   * and config so a deployment's ~/.npmrc (tokens included) is never read,
   * and with scripts disabled.
   */
  private async fetchNpm(name: string, ref: string | undefined, staging: string, checkout: string): Promise<string> {
    assertNpmPackageName(name);
    const tag = ref?.trim() || "latest";
    assertNpmRef(tag);
    const packDir = path.join(staging, "pack");
    const home = path.join(staging, "npm-home");
    await mkdir(packDir, { recursive: true });
    await mkdir(home, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      npm_config_cache: path.join(home, "cache"),
      npm_config_userconfig: path.join(home, "npmrc"),
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
      npm_config_audit: "false",
    };
    const stdout = await this.npm(
      ["pack", `${name}@${tag}`, "--pack-destination", packDir, "--registry", this.npmRegistry, "--json", "--ignore-scripts"],
      { cwd: staging, env, timeoutMs: this.gitTimeoutMs },
    );
    let packed: { name?: unknown; version?: unknown; filename?: unknown } | undefined;
    try {
      const parsed = JSON.parse(stdout.slice(stdout.indexOf("["))) as unknown;
      packed = Array.isArray(parsed) ? parsed[0] as typeof packed : undefined;
    } catch {
      packed = undefined;
    }
    if (!packed || packed.name !== name || typeof packed.version !== "string" || !NPM_VERSION_PATTERN.test(packed.version)) {
      throw new SkillPackageError(`npm pack 的输出无法识别：${stdout.trim().slice(0, 200)}`);
    }
    const tarballs = (await readdir(packDir)).filter((file) => file.endsWith(".tgz"));
    if (tarballs.length !== 1) throw new SkillPackageError("npm pack 没有产出唯一的压缩包");
    // Extraction is capped a little above the published-tree caps: the whole
    // npm package is unpacked before a subdir is picked, and the subtree caps
    // still apply afterwards.
    await extractNpmTarball(path.join(packDir, tarballs[0]!), checkout, {
      maxBytes: this.maxPackageBytes * 2,
      maxFiles: this.maxPackageFiles * 2,
    });
    return packed.version;
  }

  /** `dir` sources get a content digest as their version, so an unchanged tree maps to the same directory. */
  private async copyDirectory(location: string, checkout: string): Promise<string> {
    if (!path.isAbsolute(location)) {
      throw new SkillPackageError("目录来源必须是绝对路径");
    }
    // verbatimSymlinks: copy links as links so the containment walk rejects
    // them, instead of silently dereferencing a link out of the source dir.
    await cp(location, checkout, { recursive: true, verbatimSymlinks: true, filter: (source) => path.basename(source) !== ".git" });
    return digestTree(checkout);
  }
}

export function assertSafeGitUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SkillPackageError("git 地址必须是 https:// 形式的 URL");
  }
  if (parsed.protocol !== "https:") {
    throw new SkillPackageError("git 地址只支持 https://");
  }
  if (parsed.username || parsed.password) {
    throw new SkillPackageError("git 地址不能内嵌账号或凭证");
  }
  return parsed.hostname.toLowerCase();
}

async function digestTree(root: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (directory: string): Promise<void> => {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      const relative = path.relative(root, full).split(path.sep).join("/");
      if (entry.isDirectory()) {
        hash.update(`d:${relative}\n`);
        await walk(full);
      } else if (entry.isFile()) {
        hash.update(`f:${relative}\n`);
        hash.update(await readFile(full));
        hash.update("\n");
      }
    }
  };
  await walk(root);
  return hash.digest("hex");
}

const runGit: GitRunner = (args, options) => runTool("git", args, options);
const runNpm: NpmRunner = (args, options) => runTool("npm", args, options);

const runTool = (tool: "git" | "npm", args: string[], options: Parameters<GitRunner>[1]): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(tool, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...options.env },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
        return;
      }
      const command = args.includes("clone") ? "clone" : args[0];
      const reason = signal === "SIGKILL" ? "超时" : stderr.trim().split("\n").slice(-3).join(" ");
      reject(new SkillPackageError(`${tool} ${command} 失败：${reason}`.slice(0, 500)));
    });
  });
