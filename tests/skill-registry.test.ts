import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerSkillRoutes, type SkillRoutesDeps } from "../apps/server/src/http/skills-api.ts";
import { fixMethodology, planMethodology, reviewMethodology } from "../apps/server/src/prompt-methodology.ts";
import { SKILL_ROLES } from "../apps/server/src/skill-roles.ts";
import { PROMPT_BLOCKS } from "../packages/shared/src/index.ts";
import {
  manifestEntryFromSkill,
  parseFrontmatter,
  parseQualifiedSkill,
  readSkillPackage,
  SkillPackageError,
  validatePackageName,
} from "../apps/server/src/skills/package.ts";
import { describeSkillBindings, SkillRegistry, SkillRegistryError, type SkillActor } from "../apps/server/src/skills/registry.ts";
import {
  assertNpmPackageName,
  assertNpmRef,
  assertSafeGitUrl,
  isSkillVersionId,
  SkillStore,
  VERSION_MANIFEST_FILE,
  skillSourceGitHosts,
  type NpmRunner,
  type OpenedSkillSource,
  type SkillSyncResult,
} from "../apps/server/src/skills/store.ts";
import {
  marketplacePackageName,
  marketplacePrefixOf,
  pluginNameSlug,
  readMarketplace,
  type SkillMarketplace,
} from "../apps/server/src/skills/marketplace.ts";
import { DELETED_NAME_RESERVATION_MS } from "../apps/server/src/skills/types.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const ADMIN: SkillActor = { userId: 1, username: "root", isAdmin: true };
const ALICE: SkillActor = { userId: 2, username: "alice", isAdmin: false };
const BOB: SkillActor = { userId: 3, username: "bob", isAdmin: false };

async function writePackage(root: string, skills: Record<string, string>, extra: Record<string, string> = {}) {
  for (const [name, content] of Object.entries(skills)) {
    await mkdir(path.join(root, "skills", name), { recursive: true });
    await writeFile(path.join(root, "skills", name, "SKILL.md"), content);
  }
  for (const [file, content] of Object.entries(extra)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
}

const REVIEW_SKILL = [
  "---",
  "name: go-review",
  "description: Review Go services",
  "allowed-tools: [Read, Grep]",
  "---",
  "# Go review",
].join("\n");

describe("skill package layout", () => {
  it("parses flat frontmatter scalars and both list forms", () => {
    const frontmatter = parseFrontmatter(REVIEW_SKILL)!;
    expect(frontmatter.scalars.get("name")).toBe("go-review");
    expect(frontmatter.lists.get("allowed-tools")).toEqual(["Read", "Grep"]);
    expect(parseFrontmatter("# no frontmatter")).toBeUndefined();
  });

  it("builds a manifest entry and defaults the name to the directory", () => {
    expect(manifestEntryFromSkill("x", "skills/x/SKILL.md", REVIEW_SKILL)).toEqual({
      name: "go-review",
      description: "Review Go services",
      path: "skills/x/SKILL.md",
    });
    expect(manifestEntryFromSkill("plain", "skills/plain/SKILL.md", "body").name).toBe("plain");
  });

  it("validates package names, including reserved ones", () => {
    expect(() => validatePackageName("go-skills")).not.toThrow();
    for (const bad of ["Go", "a", "-x", "a_b", "x".repeat(64), "system", "global", "ci-agent"]) {
      expect(() => validatePackageName(bad), bad).toThrow(SkillPackageError);
    }
    expect(parseQualifiedSkill("helpers:gl-fetch")).toEqual({ packageName: "helpers", skill: "gl-fetch" });
    expect(parseQualifiedSkill("gl-fetch")).toBeUndefined();
  });

  it("reads a package tree and rejects empty or duplicate packages", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-pkg-"));
    await writePackage(root, { a: REVIEW_SKILL, b: "---\nname: helper\n---\n" }, { "references/x.md": "ref" });
    const manifest = await readSkillPackage(root);
    expect(manifest.skills.map((skill) => skill.name)).toEqual(["go-review", "helper"]);

    const empty = await mkdtemp(path.join(tmpdir(), "skill-pkg-"));
    await expect(readSkillPackage(empty)).rejects.toThrow("skills/");

    const dup = await mkdtemp(path.join(tmpdir(), "skill-pkg-"));
    await writePackage(dup, { a: "---\nname: same\n---\n", b: "---\nname: same\n---\n" });
    await expect(readSkillPackage(dup)).rejects.toThrow("重复");
  });
});

describe("skill store", () => {
  it("only accepts https git URLs without embedded credentials", () => {
    expect(() => assertSafeGitUrl("https://gitlab.example/g/skills.git")).not.toThrow();
    for (const bad of ["git@gitlab.example:g/s.git", "http://x/y.git", "https://u:p@x/y.git", "file:///tmp/x", "ext::sh"]) {
      expect(() => assertSafeGitUrl(bad), bad).toThrow(SkillPackageError);
    }
  });

  it("publishes a git checkout under its commit sha, immutably", async () => {
    const work = await mkdtemp(path.join(tmpdir(), "skill-git-"));
    await writePackage(work, { r: REVIEW_SKILL });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: work, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("-c", "user.email=a@b", "-c", "user.name=a", "add", ".");
    git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-qm", "init");
    const sha = git("rev-parse", "HEAD").trim();

    const root = await mkdtemp(path.join(tmpdir(), "skill-store-"));
    // Swap only the clone URL for the local repo: the https check is exercised
    // above, and a real network clone does not belong in a unit test.
    const store = new SkillStore({
      root,
      allowedGitHosts: ["gitlab.example"],
      gitlabHost: "gitlab.example",
      // The local stand-in repo is reached over the file protocol, which the
      // production clone forbids; only this test re-allows it.
      git: async (args, options) => execFileSync("git", args.map((arg) =>
        arg === "https://gitlab.example/g/s.git" ? work : arg === "protocol.allow=never" ? "protocol.allow=always" : arg), {
        cwd: options.cwd, encoding: "utf8", env: { ...process.env, ...options.env },
      }),
    });
    const result = await store.sync({ name: "go-skills", kind: "git", location: "https://gitlab.example/g/s.git", ref: "main" });
    expect(result.sha).toBe(sha);
    expect(result.path).toBe(path.join(root, "go-skills", sha));
    expect(await readFile(path.join(result.path, "skills/r/SKILL.md"), "utf8")).toBe(REVIEW_SKILL);
    await expect(readFile(path.join(result.path, ".git/HEAD"), "utf8")).rejects.toThrow();
    // Re-syncing the same sha does not rewrite the published tree.
    await expect(store.sync({ name: "go-skills", kind: "git", location: "https://gitlab.example/g/s.git", ref: "main" }))
      .resolves.toMatchObject({ sha });
    expect(await store.hasVersion("go-skills", sha)).toBe(true);
  });

  it("passes the token as a header, never in argv", async () => {
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const store = new SkillStore({
      root: await mkdtemp(path.join(tmpdir(), "skill-store-")),
      allowedGitHosts: ["gitlab.example"],
      gitlabHost: "gitlab.example",
      git: async (args, options) => {
        calls.push({ args, env: options.env });
        throw new SkillPackageError("stop");
      },
    });
    await expect(store.sync({ name: "p", kind: "git", location: "https://gitlab.example/g/s.git" }, { token: "s3cret" }))
      .rejects.toThrow("stop");
    expect(calls[0]!.args.join(" ")).not.toContain("s3cret");
    expect(calls[0]!.args).toContain("core.hooksPath=/dev/null");
    expect(Buffer.from(String(calls[0]!.env!.GIT_CONFIG_VALUE_0).replace("Authorization: Basic ", ""), "base64").toString())
      .toBe("oauth2:s3cret");
  });

  it("publishes only the package subtree of a multi-plugin source", async () => {
    const src = await mkdtemp(path.join(tmpdir(), "skill-dir-"));
    await writePackage(path.join(src, "merge-helper"), { r: REVIEW_SKILL }, { "references/common/x.md": "ref" });
    await writePackage(path.join(src, "other"), { o: "---\nname: other\n---\n" });
    const store = new SkillStore({ root: await mkdtemp(path.join(tmpdir(), "skill-store-")), allowedGitHosts: [] });
    const result = await store.sync({ name: "gl-helper", kind: "dir", location: src, subdir: "merge-helper" });
    expect(result.manifest.skills.map((skill) => skill.name)).toEqual(["go-review"]);
    expect(await readFile(path.join(result.path, "references/common/x.md"), "utf8")).toBe("ref");
    await expect(readFile(path.join(result.path, "other/skills/o/SKILL.md"), "utf8")).rejects.toThrow();
    await expect(store.sync({ name: "gl-helper", kind: "dir", location: src, subdir: "missing" })).rejects.toThrow("不存在子目录");
    await expect(store.sync({ name: "gl-helper", kind: "dir", location: src, subdir: "../etc" })).rejects.toThrow("不能包含 ..");
  });

  it("rejects symlinked subdirs and symlinks anywhere in the tree, leaving link targets untouched", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "skill-outside-"));
    await writePackage(outside, { r: REVIEW_SKILL });
    await mkdir(path.join(outside, ".git"));
    const src = await mkdtemp(path.join(tmpdir(), "skill-dir-"));
    await symlink(outside, path.join(src, "plugin"));
    const store = new SkillStore({ root: await mkdtemp(path.join(tmpdir(), "skill-store-")), allowedGitHosts: [] });
    await expect(store.sync({ name: "evil", kind: "dir", location: src, subdir: "plugin" })).rejects.toThrow("不允许符号链接");
    expect((await stat(path.join(outside, ".git"))).isDirectory()).toBe(true);

    const linked = await mkdtemp(path.join(tmpdir(), "skill-dir-"));
    await writePackage(linked, { r: REVIEW_SKILL });
    await symlink("/etc/hosts", path.join(linked, "skills/r/extra.md"));
    await expect(store.sync({ name: "evil", kind: "dir", location: linked })).rejects.toThrow("不允许符号链接");
  });

  it("caps package size and file count", async () => {
    const src = await mkdtemp(path.join(tmpdir(), "skill-dir-"));
    await writePackage(src, { r: REVIEW_SKILL }, { "references/big.md": "x".repeat(2048) });
    const root = await mkdtemp(path.join(tmpdir(), "skill-store-"));
    await expect(new SkillStore({ root, allowedGitHosts: [], maxPackageBytes: 1024 }).sync({ name: "big", kind: "dir", location: src }))
      .rejects.toThrow("大小超过上限");
    await expect(new SkillStore({ root, allowedGitHosts: [], maxPackageFiles: 1 }).sync({ name: "big", kind: "dir", location: src }))
      .rejects.toThrow("文件数超过上限");
  });

  it("only fetches allowed hosts, and sends the GitLab token to the GitLab host only", async () => {
    const calls: Array<NodeJS.ProcessEnv | undefined> = [];
    const store = new SkillStore({
      root: await mkdtemp(path.join(tmpdir(), "skill-store-")),
      allowedGitHosts: ["gitlab.example", "github.com"],
      gitlabHost: "gitlab.example",
      git: async (_args, options) => {
        calls.push(options.env);
        throw new SkillPackageError("stop");
      },
    });
    await expect(store.sync({ name: "p", kind: "git", location: "https://127.0.0.1:8443/r.git" }, { token: "s3cret" }))
      .rejects.toThrow("不在允许列表");
    await expect(store.sync({ name: "p", kind: "git", location: "https://github.com/a/b.git" }, { token: "s3cret" })).rejects.toThrow("stop");
    expect(JSON.stringify(calls[0])).not.toContain(Buffer.from("oauth2:s3cret").toString("base64"));
    expect(calls).toHaveLength(1);
  });

  it("allows the GitLab host and github.com by default, plus configured extras only", async () => {
    expect(skillSourceGitHosts("gitlab.example")).toEqual(["gitlab.example", "github.com"]);
    expect(skillSourceGitHosts("gitlab.example", ["git.internal", "GitHub.com"])).toEqual(["gitlab.example", "github.com", "git.internal"]);
    const store = new SkillStore({
      root: await mkdtemp(path.join(tmpdir(), "skill-store-")),
      allowedGitHosts: skillSourceGitHosts("gitlab.example"),
      gitlabHost: "gitlab.example",
    });
    expect(() => store.assertAllowedGitUrl("https://gitlab.example/a/b.git")).not.toThrow();
    expect(() => store.assertAllowedGitUrl("https://github.com/a/b.git")).not.toThrow();
    expect(() => store.assertAllowedGitUrl("https://gitee.com/a/b.git")).toThrow("不在允许列表");
    expect(() => store.assertAllowedGitUrl("https://gist.github.com/a/b.git")).toThrow("不在允许列表");
  });

  it("counts size caps against the published subdir only", async () => {
    const src = await mkdtemp(path.join(tmpdir(), "skill-dir-"));
    await writePackage(path.join(src, "small"), { r: REVIEW_SKILL });
    await mkdir(path.join(src, "huge"), { recursive: true });
    await writeFile(path.join(src, "huge/blob.bin"), "x".repeat(4096));
    const store = new SkillStore({ root: await mkdtemp(path.join(tmpdir(), "skill-store-")), allowedGitHosts: [], maxPackageBytes: 2048 });
    await expect(store.sync({ name: "small", kind: "dir", location: src, subdir: "small" })).resolves.toMatchObject({ manifest: expect.anything() });
  });

  it("publishes the same source commit from another subdir as a separate version", async () => {
    const src = await mkdtemp(path.join(tmpdir(), "skill-dir-"));
    await writePackage(path.join(src, "plugin-a"), { a: "---\nname: skill-a\n---\n" });
    await writePackage(path.join(src, "plugin-b"), { b: "---\nname: skill-b\n---\n" });
    const store = new SkillStore({ root: await mkdtemp(path.join(tmpdir(), "skill-store-")), allowedGitHosts: [] });
    const a = await store.sync({ name: "mono", kind: "dir", location: src, subdir: "plugin-a" });
    const b = await store.sync({ name: "mono", kind: "dir", location: src, subdir: "plugin-b" });
    expect(b.sha).not.toBe(a.sha);
    expect(b.manifest.skills.map((skill) => skill.name)).toEqual(["skill-b"]);
    expect((await store.readVersionManifest("mono", b.sha))?.skills.map((skill) => skill.name)).toEqual(["skill-b"]);
    expect((await store.sync({ name: "mono", kind: "dir", location: src, subdir: "plugin-a" })).sha).toBe(a.sha);
  });

  it("versions dir sources by content digest", async () => {
    const src = await mkdtemp(path.join(tmpdir(), "skill-dir-"));
    await writePackage(src, { r: REVIEW_SKILL });
    const store = new SkillStore({ root: await mkdtemp(path.join(tmpdir(), "skill-store-")), allowedGitHosts: [] });
    const first = await store.sync({ name: "local", kind: "dir", location: src });
    const again = await store.sync({ name: "local", kind: "dir", location: src });
    expect(again.sha).toBe(first.sha);
    await writeFile(path.join(src, "skills/r/SKILL.md"), `${REVIEW_SKILL}\nchanged`);
    expect((await store.sync({ name: "local", kind: "dir", location: src })).sha).not.toBe(first.sha);
  });
});

/** One ustar entry, enough to hand-craft hostile tarballs. */
function tarEntry(name: string, options: { type?: string; body?: string; linkname?: string; mode?: string } = {}): Buffer {
  const header = Buffer.alloc(512);
  const data = Buffer.from(options.body ?? "");
  header.write(name, 0, 100, "utf8");
  header.write(`${options.mode ?? "0000644"}\0`, 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header.write(options.type ?? "0", 156);
  header.write(options.linkname ?? "", 157);
  header.write("ustar\0", 257);
  header.write("00", 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}

const tgz = (...entries: Buffer[]) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

/**
 * An npm runner that answers `npm pack <name>@<ref>` with a prepared tarball
 * instead of a registry download. Records every call.
 */
function fakeNpm(tarball: Buffer, packed: { name: string; version: string }) {
  const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv; cwd?: string }> = [];
  const npm: NpmRunner = async (args, options) => {
    calls.push({ args, env: options.env, cwd: options.cwd });
    const destination = args[args.indexOf("--pack-destination") + 1]!;
    const filename = `${packed.name.replace("@", "").replace("/", "-")}-${packed.version}.tgz`;
    await writeFile(path.join(destination, filename), tarball);
    return JSON.stringify([{ ...packed, filename }]);
  };
  return { npm, calls };
}

describe("npm sources (D16)", () => {
  it("validates package names and refs before anything reaches npm", () => {
    for (const good of ["legacy-skill-pack", "@demo/legacy-skill-pack", "a.b_c~d"]) expect(() => assertNpmPackageName(good), good).not.toThrow();
    for (const bad of ["../x", "-x", "--registry=http://evil", "https://x/y.tgz", "Foo", "@sample-team", "a b", "file:../x", "git+ssh://x"]) {
      expect(() => assertNpmPackageName(bad), bad).toThrow(SkillPackageError);
    }
    for (const good of ["latest", "next", "1.2.3", "1.2.3-beta.1"]) expect(() => assertNpmRef(good), good).not.toThrow();
    for (const bad of ["^1.0.0", "1.x || 2", "../x", "-x", "http://x", ""]) expect(() => assertNpmRef(bad), bad).toThrow(SkillPackageError);
    expect(isSkillVersionId("1.2.3")).toBe(true);
    expect(isSkillVersionId("1.2.3-rc.1+0123456789ab")).toBe(true);
    expect(isSkillVersionId("a".repeat(40))).toBe(true);
    for (const bad of ["../1.2.3", "1.2", "1.2.3/x", "latest"]) expect(isSkillVersionId(bad), bad).toBe(false);
  });

  it("unpacks a real tarball of a package directory and publishes it under its exact version", async () => {
    // A real archive from the system `tar` (what `npm pack` produces: a gzip
    // of the tree under `package/`), handed over by the fake npm. A real
    // `npm pack` would contact the registry and hang on CI runners without
    // egress; the npm argv is asserted below and in the next test.
    const work = await mkdtemp(path.join(tmpdir(), "skill-npm-src-"));
    const pkg = path.join(work, "package");
    await writePackage(pkg, { r: REVIEW_SKILL }, {
      "package.json": JSON.stringify({ name: "@demo/legacy-skill-pack", version: "1.4.0" }),
      "references/x.md": "ref",
      "bin/run.sh": "#!/bin/sh\necho hi\n",
    });
    execFileSync("chmod", ["755", path.join(pkg, "bin/run.sh")]);
    const tarball = path.join(work, "legacy-skill-pack-1.4.0.tgz");
    // COPYFILE_DISABLE keeps macOS bsdtar from adding AppleDouble `._*` entries.
    execFileSync("tar", ["-czf", tarball, "-C", work, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const { npm, calls } = fakeNpm(await readFile(tarball), { name: "@demo/legacy-skill-pack", version: "1.4.0" });
    const root = await mkdtemp(path.join(tmpdir(), "skill-store-"));
    const store = new SkillStore({ root, allowedGitHosts: [], npm });
    const result = await store.sync({ name: "legacy-skill-pack", kind: "npm", location: "@demo/legacy-skill-pack" });
    expect(result.sha).toBe("1.4.0");
    expect(result.path).toBe(path.join(root, "legacy-skill-pack", "1.4.0"));
    expect(result.manifest.skills.map((skill) => skill.name)).toEqual(["go-review"]);
    expect(await readFile(path.join(result.path, "skills/r/SKILL.md"), "utf8")).toBe(REVIEW_SKILL);
    expect(await readFile(path.join(result.path, "references/x.md"), "utf8")).toBe("ref");
    expect((await stat(path.join(result.path, "bin/run.sh"))).mode & 0o111).not.toBe(0);
    expect(await store.hasVersion("legacy-skill-pack", "1.4.0")).toBe(true);
    expect(calls[0]!.args).toEqual([
      "pack", "@demo/legacy-skill-pack@latest", "--pack-destination", expect.any(String),
      "--registry", "https://registry.npmjs.org", "--json", "--ignore-scripts",
    ]);
  });

  it("uses the configured registry, a throwaway npm home, and the given dist-tag", async () => {
    const { npm, calls } = fakeNpm(tgz(tarEntry("package/skills/r/SKILL.md", { body: REVIEW_SKILL })), { name: "legacy-skill-pack", version: "2.0.0-next.3" });
    const store = new SkillStore({ root: await mkdtemp(path.join(tmpdir(), "skill-store-")), allowedGitHosts: [], npm, npmRegistry: "https://npm.example/" });
    expect((await store.sync({ name: "fe", kind: "npm", location: "legacy-skill-pack", ref: "next" })).sha).toBe("2.0.0-next.3");
    expect(calls[0]!.args).toContain("legacy-skill-pack@next");
    expect(calls[0]!.args[calls[0]!.args.indexOf("--registry") + 1]).toBe("https://npm.example/");
    // Never the deployment's own ~/.npmrc (which may hold registry tokens).
    expect(calls[0]!.env?.HOME).not.toBe(process.env.HOME);
    expect(calls[0]!.env?.npm_config_userconfig).toContain(calls[0]!.env!.HOME!);
  });

  it("keys a subdir publish by version plus a subdir digest", async () => {
    const { npm } = fakeNpm(tgz(
      tarEntry("package/plugins/gl/skills/r/SKILL.md", { body: REVIEW_SKILL }),
      tarEntry("package/plugins/other/skills/r/SKILL.md", { body: REVIEW_SKILL }),
    ), { name: "legacy-skill-pack", version: "1.0.0" });
    const store = new SkillStore({ root: await mkdtemp(path.join(tmpdir(), "skill-store-")), allowedGitHosts: [], npm });
    const gl = await store.sync({ name: "fe", kind: "npm", location: "legacy-skill-pack", subdir: "plugins/gl" });
    const other = await store.sync({ name: "fe", kind: "npm", location: "legacy-skill-pack", subdir: "plugins/other" });
    expect(gl.sha).toMatch(/^1\.0\.0\+[0-9a-f]{12}$/);
    expect(other.sha).toMatch(/^1\.0\.0\+[0-9a-f]{12}$/);
    expect(gl.sha).not.toBe(other.sha);
  });

  it("rejects tarballs that escape the package, link anywhere, or lie about the package", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "skill-npm-evil-"));
    const root = path.join(parent, "store");
    const skill = tarEntry("package/skills/r/SKILL.md", { body: REVIEW_SKILL });
    const cases: Array<[string, Buffer, RegExp]> = [
      ["dot-dot", tgz(skill, tarEntry("package/../../../evil.txt", { body: "x" })), /不安全的路径/],
      ["absolute", tgz(skill, tarEntry("/tmp/evil.txt", { body: "x" })), /不安全的路径/],
      ["backslash", tgz(skill, tarEntry("package\\..\\evil.txt", { body: "x" })), /不安全的路径/],
      ["symlink", tgz(skill, tarEntry("package/skills/r/link", { type: "2", linkname: "/etc/passwd" })), /符号链接/],
      ["hardlink", tgz(skill, tarEntry("package/skills/r/hard", { type: "1", linkname: "package/skills/r/SKILL.md" })), /硬链接/],
      ["fifo", tgz(skill, tarEntry("package/skills/r/pipe", { type: "6" })), /特殊文件/],
      ["pax-path", tgz(skill, tarEntry("PaxHeader", { type: "x", body: "27 path=package/../../evil\n" }), tarEntry("package/ok", { body: "x" })), /不安全的路径/],
    ];
    for (const [label, tarball, message] of cases) {
      const { npm } = fakeNpm(tarball, { name: "legacy-skill-pack", version: "1.0.0" });
      const store = new SkillStore({ root, allowedGitHosts: [], npm });
      await expect(store.sync({ name: "fe", kind: "npm", location: "legacy-skill-pack" }), label).rejects.toThrow(message);
      expect(await store.hasVersion("fe", "1.0.0"), label).toBe(false);
    }
    await expect(stat(path.join(parent, "evil.txt"))).rejects.toThrow();
    await expect(stat("/tmp/evil.txt")).rejects.toThrow();

    const renamed = fakeNpm(tgz(skill), { name: "someone-else", version: "1.0.0" });
    await expect(new SkillStore({ root, allowedGitHosts: [], npm: renamed.npm }).sync({ name: "fe", kind: "npm", location: "legacy-skill-pack" }))
      .rejects.toThrow("npm pack 的输出无法识别");
    const badVersion = fakeNpm(tgz(skill), { name: "legacy-skill-pack", version: "../../x" });
    await expect(new SkillStore({ root, allowedGitHosts: [], npm: badVersion.npm }).sync({ name: "fe", kind: "npm", location: "legacy-skill-pack" }))
      .rejects.toThrow("npm pack 的输出无法识别");
  });

  it("caps the unpacked size, so a gzip bomb fails before filling the disk", async () => {
    const { npm } = fakeNpm(tgz(tarEntry("package/big.bin", { body: "0".repeat(64 * 1024) })), { name: "legacy-skill-pack", version: "1.0.0" });
    const store = new SkillStore({ root: await mkdtemp(path.join(tmpdir(), "skill-store-")), allowedGitHosts: [], npm, maxPackageBytes: 1024 });
    await expect(store.sync({ name: "fe", kind: "npm", location: "legacy-skill-pack" })).rejects.toThrow(/上限/);
  });

  it("registers npm packages with a validated name and ref, defaulting nothing at registration", async () => {
    const { registry: r } = registry();
    expect(await r.register(ALICE, { name: "fe", scope: "personal", kind: "npm", location: "@demo/legacy-skill-pack", ref: "next" }))
      .toMatchObject({ kind: "npm", location: "@demo/legacy-skill-pack", ref: "next" });
    await expect(r.register(ALICE, { name: "fe2", scope: "personal", kind: "npm", location: "https://evil/x.tgz" }))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(r.register(ALICE, { name: "fe3", scope: "personal", kind: "npm", location: "legacy-skill-pack", ref: "^1.0.0" }))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(r.update(ALICE, "fe", { ref: "1.x || 2" })).rejects.toMatchObject({ statusCode: 400 });
    expect(await r.update(ALICE, "fe", { ref: "1.2.3" })).toMatchObject({ ref: "1.2.3" });
  });
});

/** A fetch that publishes through `publish`; registration and marketplace syncs go through it. */
function openedVia(
  publish: (name: string, subdir?: string) => Promise<SkillSyncResult>,
  marketplace?: SkillMarketplace,
): OpenedSkillSource {
  return {
    fetchedSha: "a".repeat(40),
    readMarketplace: async () => marketplace,
    publish,
    inspect: async () => ({ skills: [{ name: "go-review", path: "skills/r/SKILL.md" }], warnings: [] }),
    dispose: async () => undefined,
  };
}

function registry(options: { syncResult?: Awaited<ReturnType<SkillStore["sync"]>>; syncError?: Error; allowDirSources?: boolean } = {}) {
  const store = new InMemoryStore();
  const sync = vi.fn(async (_source?: unknown, _auth?: unknown) => {
    if (options.syncError) throw options.syncError;
    return options.syncResult ?? {
      sha: "a".repeat(40),
      path: "/store/x",
      manifest: { skills: [{ name: "go-review", path: "skills/r/SKILL.md" }], warnings: [] },
    };
  });
  const gitAuthFor = vi.fn(async () => undefined);
  const removePackage = vi.fn(async () => undefined);
  const open = vi.fn(async (origin: object, auth?: { token: string }) =>
    openedVia((name, subdir) => sync({ ...origin, name, subdir }, auth)));
  const instance = new SkillRegistry({
    store,
    skillStore: { sync, open, assertAllowedGitUrl: (url: string) => { assertSafeGitUrl(url); }, removePackage },
    gitAuthFor,
    allowDirSources: options.allowDirSources ?? false,
  });
  return { store, registry: instance, sync, open, gitAuthFor, removePackage };
}

const gitInput = (name: string, scope: "global" | "personal" = "personal") => ({
  name, scope, kind: "git" as const, location: "https://gitlab.example/g/s.git", ref: "main",
});

describe("skill registry", () => {
  it("lets admins register global packages and anyone register personal ones", async () => {
    const { registry: r } = registry();
    await expect(r.register(ALICE, gitInput("team", "global"))).rejects.toMatchObject({ statusCode: 403 });
    expect(await r.register(ADMIN, gitInput("team", "global"))).toMatchObject({ owner: "system" });
    expect(await r.register(ALICE, gitInput("alice-tools"))).toMatchObject({ owner: "alice", ownerUserId: 2 });
  });

  it("keeps package names globally unique across global and personal packages", async () => {
    const { registry: r } = registry();
    await r.register(ADMIN, gitInput("shared", "global"));
    await expect(r.register(ALICE, gitInput("shared"))).rejects.toMatchObject({ statusCode: 409, code: "name_taken" });
  });

  it("reserves a deleted name for 30 days", async () => {
    const { registry: r, store } = registry();
    await r.register(ALICE, gitInput("mine"));
    await r.remove(ALICE, "mine");
    await expect(r.register(BOB, gitInput("mine"))).rejects.toMatchObject({ statusCode: 409 });
    await store.updateSkillSource("mine", {
      deletedAt: new Date(Date.now() - DELETED_NAME_RESERVATION_MS - 1000).toISOString(),
    });
    expect(await r.register(BOB, gitInput("mine"))).toMatchObject({ owner: "bob" });
  });

  it("shows global and own packages by default, others only once imported", async () => {
    const { registry: r } = registry();
    await r.register(ADMIN, gitInput("team", "global"));
    await r.register(ALICE, gitInput("alice-tools"));
    await r.register(BOB, gitInput("bob-tools"));
    const names = async (scopes = [] as { scopeKind: "user"; scopeRef: string }[]) =>
      (await r.listVisible(ALICE, scopes)).map((source) => source.name).sort();
    expect(await names()).toEqual(["alice-tools", "team"]);
    await r.importInto(ALICE, { scopeKind: "user", scopeRef: "2" }, "bob-tools");
    expect(await names([{ scopeKind: "user", scopeRef: "2" }])).toEqual(["alice-tools", "bob-tools", "team"]);
  });

  it("searches every public package's skills and skips delisted ones", async () => {
    const { registry: r } = registry();
    await r.register(BOB, gitInput("bob-tools"));
    await r.sync(BOB, "bob-tools");
    expect((await r.search("go-rev")).map((hit) => `${hit.source.name}:${hit.skill.name}`)).toEqual(["bob-tools:go-review"]);
    await r.delist(ADMIN, "bob-tools", true);
    expect(await r.search("go")).toEqual([]);
    await expect(r.importInto(ALICE, { scopeKind: "user", scopeRef: "2" }, "bob-tools")).rejects.toMatchObject({ code: "delisted" });
  });

  it("only lets the owner or an admin manage a package, and only admins delist", async () => {
    const { registry: r } = registry();
    await r.register(BOB, gitInput("bob-tools"));
    await expect(r.sync(ALICE, "bob-tools")).rejects.toMatchObject({ statusCode: 403 });
    await expect(r.remove(ALICE, "bob-tools")).rejects.toMatchObject({ statusCode: 403 });
    await expect(r.delist(BOB, "bob-tools", true)).rejects.toMatchObject({ statusCode: 403 });
    await expect(r.sync(ADMIN, "bob-tools")).resolves.toMatchObject({ currentSha: "a".repeat(40) });
  });

  it("discards a sync whose source was reconfigured while it ran", async () => {
    const { store } = registry();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = new SkillRegistry({
      store,
      skillStore: {
        assertAllowedGitUrl: (url: string) => { assertSafeGitUrl(url); },
        sync: async () => {
          await gate;
          return { sha: "d".repeat(40), path: "/store/x", manifest: { skills: [], warnings: [] } };
        },
        // Registration publishes at once; only the later sync is slow.
        open: async () => openedVia(async () => ({ sha: "c".repeat(40), path: "/store/x", manifest: { skills: [], warnings: [] } })),
        removePackage: async () => undefined,
      },
      gitAuthFor: async () => undefined,
    });
    await slow.register(ALICE, gitInput("pk"));
    const pending = slow.sync(ALICE, "pk");
    await slow.update(ALICE, "pk", { location: "https://gitlab.example/g/other.git" });
    release();
    await expect(pending).rejects.toMatchObject({ statusCode: 409, code: "source_changed" });
    expect((await store.getSkillSource("pk"))?.currentSha).toBe("c".repeat(40));
  });

  it("records a failed sync and keeps the previous version", async () => {
    const ok = registry();
    await ok.registry.register(ALICE, gitInput("pk"));
    await ok.registry.sync(ALICE, "pk");
    const failing = new SkillRegistry({
      store: ok.store,
      skillStore: {
        sync: async () => { throw new SkillPackageError("skills/ 目录缺失"); },
        open: async () => { throw new SkillPackageError("unused"); },
        assertAllowedGitUrl: () => undefined,
        removePackage: async () => undefined,
      },
      gitAuthFor: async () => undefined,
    });
    await expect(failing.sync(ALICE, "pk")).rejects.toMatchObject({ statusCode: 422, code: "sync_failed" });
    expect(await ok.store.getSkillSource("pk")).toMatchObject({ currentSha: "a".repeat(40), lastError: "skills/ 目录缺失" });
  });

  it("restricts dir sources to admins on deployments that enable them", async () => {
    const input = { name: "local", scope: "global" as const, kind: "dir" as const, location: "/srv/skills" };
    await expect(registry().registry.register(ADMIN, input)).rejects.toMatchObject({ statusCode: 403 });
    await expect(registry({ allowDirSources: true }).registry.register(ALICE, { ...input, scope: "personal" }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(registry({ allowDirSources: true }).registry.register(ADMIN, input)).resolves.toMatchObject({ kind: "dir" });
  });

  it("rejects unsafe git URLs at registration", async () => {
    await expect(registry().registry.register(ALICE, { ...gitInput("pk"), location: "git@x:y.git" }))
      .rejects.toBeInstanceOf(SkillRegistryError);
  });
});

describe("group packages (D14)", () => {
  /** An actor whose GitLab access per group comes from the table (inherited membership already folded in). */
  const member = (base: SkillActor, levels: Record<string, number | "unavailable">): SkillActor => ({
    ...base,
    groupAccessLevel: async (groupPath) => levels[groupPath] ?? 0,
  });
  const groupInput = (name: string, groupPath: string) => ({ ...gitInput(name), scope: "group" as const, groupPath });

  it("lets a group's Maintainers and admins register, but not Developers", async () => {
    const { registry: r } = registry();
    await expect(r.register(member(ALICE, { "sample-infra": 30 }), groupInput("dev-try", "sample-infra")))
      .rejects.toMatchObject({ statusCode: 403, code: "forbidden" });
    await expect(r.register(ALICE, groupInput("no-access", "sample-infra"))).rejects.toMatchObject({ statusCode: 403 });
    await expect(r.register(member(ALICE, { "sample-infra": "unavailable" }), groupInput("later", "sample-infra")))
      .rejects.toMatchObject({ statusCode: 503 });
    expect(await r.register(member(ALICE, { "sample-infra": 40 }), groupInput("fe-helpers", "sample-infra")))
      .toMatchObject({ owner: "alice", ownerGroupPath: "sample-infra" });
    expect(await r.register(ADMIN, groupInput("admin-helpers", "other"))).toMatchObject({ ownerGroupPath: "other" });
    await expect(r.register(member(ALICE, { "sample-infra": 40 }), { ...gitInput("no-path"), scope: "group" }))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  it("lets the group's Maintainers manage it, whoever registered it", async () => {
    const { registry: r } = registry();
    await r.register(member(ALICE, { "sample-infra": 50 }), groupInput("fe-helpers", "sample-infra"));
    // The registrant alone grants nothing once they are no longer Maintainer.
    await expect(r.sync(member(ALICE, { "sample-infra": 30 }), "fe-helpers")).rejects.toMatchObject({ statusCode: 403 });
    await expect(r.update(BOB, "fe-helpers", { ref: "dev" })).rejects.toMatchObject({ statusCode: 403 });
    const maintainer = member(BOB, { "sample-infra": 40 });
    expect(await r.update(maintainer, "fe-helpers", { ref: "dev" })).toMatchObject({ ref: "dev" });
    expect(await r.sync(maintainer, "fe-helpers")).toMatchObject({ currentSha: "a".repeat(40) });
    expect(await r.canManage(maintainer, (await r.get("fe-helpers")))).toBe(true);
    expect(await r.canManage(member(BOB, { "sample-infra": 30 }), (await r.get("fe-helpers")))).toBe(false);
    await expect(r.delist(maintainer, "fe-helpers", true)).rejects.toMatchObject({ statusCode: 403 });
    expect(await r.sync(ADMIN, "fe-helpers")).toMatchObject({ currentSha: "a".repeat(40) });
    await r.remove(maintainer, "fe-helpers");
    await expect(r.get("fe-helpers")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("clones group packages with the bot credential, like global ones", async () => {
    const { registry: r, gitAuthFor } = registry();
    await r.register(member(ALICE, { "sample-infra": 40 }), groupInput("fe-helpers", "sample-infra"));
    await r.sync(member(ALICE, { "sample-infra": 40 }), "fe-helpers");
    expect(gitAuthFor).toHaveBeenCalledWith(expect.objectContaining({ ownerGroupPath: "sample-infra" }));
  });

  it("is visible in its group and everything below it, elsewhere only once imported", async () => {
    const { registry: r } = registry();
    await r.register(member(ALICE, { "sample-infra": 40 }), groupInput("fe-helpers", "sample-infra"));
    const names = async (groups: string[], actor: SkillActor = BOB) =>
      (await r.listVisible(actor, groups.map((scopeRef) => ({ scopeKind: "group" as const, scopeRef }))))
        .map((source) => source.name);
    // A project in sample-infra/web passes its whole chain: sample-infra/web, sample-infra.
    expect(await names(["sample-infra/web", "sample-infra"])).toEqual(["fe-helpers"]);
    expect(await names(["SAMPLE-Infra"])).toEqual(["fe-helpers"]);
    expect(await names(["sample-infra-old"])).toEqual([]);
    expect(await names(["other/team", "other"])).toEqual([]);
    // Still searchable everywhere, and importable into another group.
    await r.sync(ADMIN, "fe-helpers");
    expect((await r.search("go-review")).map((hit) => hit.source.name)).toEqual(["fe-helpers"]);
    await r.importInto(BOB, { scopeKind: "group", scopeRef: "other" }, "fe-helpers");
    expect(await names(["other"])).toEqual(["fe-helpers"]);
  });

  it("lists a group's packages on the packages page for its members and admins", async () => {
    const { registry: r } = registry();
    await r.register(member(ALICE, { "sample-infra": 40 }), groupInput("fe-helpers", "sample-infra"));
    const page = async (actor: SkillActor) => (await r.listVisible(actor, [], { memberGroups: true })).map((source) => source.name);
    expect(await page(member(BOB, { "sample-infra": 30 }))).toEqual(["fe-helpers"]);
    expect(await page(member(BOB, { "sample-infra": 10 }))).toEqual([]);
    expect(await page(BOB)).toEqual([]);
    expect(await page(ADMIN)).toEqual(["fe-helpers"]);
  });
});

async function skillApp(
  user: Partial<AuthenticatedGitLabUser> | null,
  options: {
    groupAccess?: number;
    agentAuthManagerUsers?: string[];
    projectAccess?: (projectId: string) => number;
    skillStore?: SkillStore;
    gitlabUserClientFactory?: SkillRoutesDeps["gitlabUserClientFactory"];
  } = {},
) {
  const { registry: r, store, removePackage } = registry();
  const app = Fastify();
  app.addHook("preHandler", async (request) => {
    if (user) {
      setOauthUser(request, {
        id: 2, username: "alice", name: "Alice", accessToken: "t", scopes: ["api", "write_repository"], ...user,
      } as AuthenticatedGitLabUser);
    }
  });
  registerSkillRoutes(app, {
    registry: r,
    store,
    config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: options.agentAuthManagerUsers ?? ["root"] },
    ...(options.gitlabUserClientFactory ? { gitlabUserClientFactory: options.gitlabUserClientFactory } : {}),
    ...(options.skillStore ? { skillStore: options.skillStore } : {}),
    userAuth: {
      enabled: true,
      projectAccessLevel: async (_user: unknown, projectId: string) => options.projectAccess?.(projectId) ?? 30,
      groupAccessLevel: async () => options.groupAccess ?? 30,
    } as never,
  });
  await app.ready();
  return { app, store, registry: r, removePackage };
}

describe("skill routes", () => {
  it("requires sign-in", async () => {
    const { app } = await skillApp(null);
    expect((await app.inject({ method: "GET", url: "/api/skills/v1/sources" })).statusCode).toBe(401);
  });

  it("registers, lists, syncs and audits a personal package", async () => {
    const { app, store } = await skillApp({});
    const created = await app.inject({
      method: "POST", url: "/api/skills/v1/sources",
      payload: { name: "alice-tools", scope: "personal", kind: "git", location: "https://gitlab.example/a/s.git" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ name: "alice-tools", scope: "personal", canManage: true });
    const synced = await app.inject({ method: "POST", url: "/api/skills/v1/sources/alice-tools/sync" });
    expect(synced.json()).toMatchObject({ currentSha: "a".repeat(40), skills: [expect.objectContaining({ name: "go-review" })] });
    const list = await app.inject({ method: "GET", url: "/api/skills/v1/sources" });
    expect(list.json().sources.map((source: { name: string }) => source.name)).toEqual(["alice-tools"]);
    const audits = await store.listAuditEvents({});
    expect(audits.map((event) => event.action).sort()).toEqual(["skill_source_create", "skill_source_sync"]);
  });

  it("previews only the requested current skill snapshot for users allowed to read the file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-file-test-"));
    const skillStore = new SkillStore({ root, allowedGitHosts: [] });
    try {
      const version = "a".repeat(40);
      const versionDir = skillStore.versionPath("my-tools", version);
      const skillPath = "skills/r/SKILL.md";
      const text = "# Review\n\nInspect the changes.";
      await mkdir(path.dirname(path.join(versionDir, skillPath)), { recursive: true });
      await writeFile(path.join(versionDir, skillPath), text);
      await writeFile(path.join(versionDir, VERSION_MANIFEST_FILE), JSON.stringify({
        skills: [{ name: "go-review", path: skillPath }],
        warnings: [],
      }));
      const input = {
        name: "my-tools", scope: "personal", kind: "git", location: "https://gitlab.example/a/s.git",
      } as const;
      const endpoint = "/api/skills/v1/sources/my-tools/skills/go-review";
      const owner = await skillApp({}, { skillStore });
      const viewer = await skillApp({ id: BOB.userId, username: BOB.username }, { skillStore });
      try {
        expect((await owner.app.inject({ method: "POST", url: "/api/skills/v1/sources", payload: input })).statusCode).toBe(201);
        await viewer.registry.register(ALICE, input);
        const response = await owner.app.inject(`${endpoint}?version=${version}`);
        expect(response.statusCode).toBe(200);
        expect(response.headers["cache-control"]).toBe("private, no-store");
        expect(response.json()).toEqual({ content: text });
        expect((await owner.app.inject(`${endpoint}?version=${"b".repeat(40)}`)).statusCode).toBe(409);
        expect((await owner.app.inject(`/api/skills/v1/sources/my-tools/skills/missing?version=${version}`)).statusCode).toBe(404);
        expect((await viewer.app.inject("/api/skills/v1/sources/my-tools")).statusCode).toBe(200);
        expect((await viewer.app.inject(`${endpoint}?version=${version}`)).statusCode).toBe(403);
      } finally {
        await Promise.all([owner.app.close(), viewer.app.close()]);
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("forbids non-admins from global registration and delisting", async () => {
    const { app } = await skillApp({});
    const global = await app.inject({
      method: "POST", url: "/api/skills/v1/sources",
      payload: { name: "team", scope: "global", kind: "git", location: "https://gitlab.example/a/s.git" },
    });
    expect(global.statusCode).toBe(403);
  });

  it("takes system admins from AGENT_AUTH_MANAGER_USERS", async () => {
    const { app } = await skillApp({ id: 1, username: "root" });
    const global = await app.inject({
      method: "POST", url: "/api/skills/v1/sources",
      payload: { name: "team", scope: "global", kind: "git", location: "https://gitlab.example/a/s.git" },
    });
    expect(global.statusCode).toBe(201);
    expect(global.json()).toMatchObject({ scope: "global", canManage: true });
  });

  it("keeps personal packages working when AGENT_AUTH_MANAGER_USERS is empty", async () => {
    const { app } = await skillApp({ id: 1, username: "root" }, { agentAuthManagerUsers: [] });
    const global = await app.inject({
      method: "POST", url: "/api/skills/v1/sources",
      payload: { name: "team", scope: "global", kind: "git", location: "https://gitlab.example/a/s.git" },
    });
    expect(global.statusCode).toBe(403);
    const personal = await app.inject({
      method: "POST", url: "/api/skills/v1/sources",
      payload: { name: "root-tools", scope: "personal", kind: "git", location: "https://gitlab.example/a/s.git" },
    });
    expect(personal.statusCode).toBe(201);
  });

  it("searches and imports into a group the caller can reach", async () => {
    const { app, registry: r } = await skillApp({});
    await r.register(BOB, gitInput("bob-tools"));
    await r.sync(BOB, "bob-tools");
    const search = await app.inject({ method: "GET", url: "/api/skills/v1/search?q=review" });
    expect(search.json().hits).toEqual([expect.objectContaining({ qualifiedName: "bob-tools:go-review", mine: false })]);
    const imported = await app.inject({ method: "PUT", url: "/api/skills/v1/imports/group/fe%2Finfra/bob-tools" });
    expect(imported.statusCode).toBe(200);
    expect(await r.listVisible(ALICE, [{ scopeKind: "group", scopeRef: "fe/infra" }]))
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: "bob-tools" })]));
  });

  it("registers a group package only for the group's Maintainers and lists its owning group", async () => {
    const payload = { name: "fe-helpers", scope: "group", groupPath: "sample-infra", kind: "git", location: "https://gitlab.example/a/s.git" };
    const developer = await skillApp({}, { groupAccess: 30 });
    expect((await developer.app.inject({ method: "POST", url: "/api/skills/v1/sources", payload })).statusCode).toBe(403);
    const missing = await developer.app.inject({ method: "POST", url: "/api/skills/v1/sources", payload: { ...payload, groupPath: undefined } });
    expect(missing.statusCode).toBe(400);

    const maintainer = await skillApp({}, { groupAccess: 40 });
    const created = await maintainer.app.inject({ method: "POST", url: "/api/skills/v1/sources", payload });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ scope: "group", ownerGroupPath: "sample-infra", owner: "alice", canManage: true });
    const list = await maintainer.app.inject({ method: "GET", url: "/api/skills/v1/sources" });
    expect(list.json().sources).toEqual([expect.objectContaining({ name: "fe-helpers", scope: "group", canManage: true })]);
    const scoped = await maintainer.app.inject({ method: "GET", url: "/api/skills/v1/sources?groupPath=sample-infra%2Fweb" });
    expect(scoped.json().sources).toEqual([expect.objectContaining({ name: "fe-helpers" })]);
    const elsewhere = await maintainer.app.inject({ method: "GET", url: "/api/skills/v1/sources?groupPath=other" });
    expect(elsewhere.json().sources).toEqual([]);
  });

  it("refuses imports into a group below Developer", async () => {
    const { app, registry: r } = await skillApp({}, { groupAccess: 20 });
    await r.register(BOB, gitInput("bob-tools"));
    const imported = await app.inject({ method: "PUT", url: "/api/skills/v1/imports/group/fe%2Finfra/bob-tools" });
    expect(imported.statusCode).toBe(403);
  });
});

describe("skill binding routes (stage 4b)", () => {
  async function bindingApp(options: { projectAccess?: number; groupAccess?: number; username?: string } = {}) {
    const { registry: r, store } = registry();
    const app = Fastify();
    app.addHook("preHandler", async (request) => {
      setOauthUser(request, {
        id: ({ root: 1, bob: 3 } as Record<string, number>)[options.username ?? "alice"] ?? 2, username: options.username ?? "alice", name: "A", accessToken: "t", scopes: ["api", "write_repository"],
      } as AuthenticatedGitLabUser);
    });
    registerSkillRoutes(app, {
      registry: r,
      store,
      config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: ["root"] },
      userAuth: {
        enabled: true,
        projectAccessLevel: async () => options.projectAccess ?? 40,
        groupAccessLevel: async () => options.groupAccess ?? 40,
      } as never,
      projectPath: async () => "fe/infra/app",
    });
    await app.ready();
    // bob's personal package with a review skill, synced at sha A
    await r.register(BOB, gitInput("bob-tools"));
    await r.sync(BOB, "bob-tools");
    return { app, store, registry: r };
  }

  it("pins someone else's personal package on bind and reports newer syncs as upgrades", async () => {
    const { app, store } = await bindingApp();
    const put = await app.inject({
      method: "PUT", url: "/api/skills/v1/bindings/group/fe%2Finfra",
      payload: { roles: { review: "bob-tools:go-review" }, extraSkills: [] },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().slots.find((slot: { role: string }) => slot.role === "review")).toMatchObject({
      own: { skill: "bob-tools:go-review", pinnedSha: "a".repeat(40) },
      effective: { skill: "bob-tools:go-review", pinnedSha: "a".repeat(40), scopeKind: "group", scopeRef: "fe/infra" },
    });

    await store.updateSkillSource("bob-tools", { currentSha: "b".repeat(40) });
    const project = await app.inject({ method: "GET", url: "/api/skills/v1/bindings/project/7" });
    const slot = project.json().slots.find((entry: { role: string }) => entry.role === "review");
    expect(slot.own).toBeUndefined();
    expect(slot.effective).toMatchObject({ scopeKind: "group", scopeRef: "fe/infra" });
    expect(slot.upgradeAvailable).toEqual({ from: "a".repeat(40), to: "b".repeat(40) });
    expect((await store.listAuditEvents({})).map((event) => event.action)).toContain("skill_binding_update");
  });

  it("does not pin global packages or the caller's own", async () => {
    const { app, registry: r } = await bindingApp({ username: "bob" });
    await r.register(ADMIN, gitInput("team", "global"));
    await r.sync(ADMIN, "team");
    const put = await app.inject({
      method: "PUT", url: "/api/skills/v1/bindings/project/7",
      payload: { roles: { review: "bob-tools:go-review" }, extraSkills: ["team:go-review"] },
    });
    expect(put.statusCode).toBe(200);
    const own = put.json().slots.find((slot: { role: string }) => slot.role === "review").own;
    expect(own.skill).toBe("bob-tools:go-review");
    expect(own.pinnedSha).toBeUndefined();
    expect(put.json().extraSkills).toEqual([expect.objectContaining({ skill: "team:go-review" })]);
    expect(put.json().extraSkills[0].pinnedSha).toBeUndefined();
  });

  it("follows the branch for group packages and offers no upgrade, unless explicitly pinned (D15)", async () => {
    const { app, store, registry: r } = await bindingApp();
    await r.register(ADMIN, { ...gitInput("fe-helpers"), scope: "group", groupPath: "fe" });
    await r.sync(ADMIN, "fe-helpers");
    const put = await app.inject({
      method: "PUT", url: "/api/skills/v1/bindings/project/7",
      payload: { roles: { review: "fe-helpers:go-review", fix: "bob-tools:go-review" }, extraSkills: [] },
    });
    expect(put.statusCode).toBe(200);
    const slot = (role: string, body = put.json()) => body.slots.find((entry: { role: string }) => entry.role === role);
    // Group package follows; someone else's personal package is locked.
    expect(slot("review").own.pinnedSha).toBeUndefined();
    expect(slot("fix").own.pinnedSha).toBe("a".repeat(40));

    await store.updateSkillSource("fe-helpers", { currentSha: "c".repeat(40) });
    await store.updateSkillSource("bob-tools", { currentSha: "b".repeat(40) });
    const read = (await app.inject({ method: "GET", url: "/api/skills/v1/bindings/project/7" })).json();
    expect(slot("review", read).upgradeAvailable).toBeUndefined();
    expect(slot("fix", read).upgradeAvailable).toEqual({ from: "a".repeat(40), to: "b".repeat(40) });

    // An explicit pin still locks a group package, and then it does offer upgrades.
    const pinned = await app.inject({
      method: "PUT", url: "/api/skills/v1/bindings/project/7",
      payload: { roles: { review: { skill: "fe-helpers:go-review", pinnedSha: "c".repeat(40) } }, extraSkills: [] },
    });
    expect(slot("review", pinned.json()).own.pinnedSha).toBe("c".repeat(40));
    await store.updateSkillSource("fe-helpers", { currentSha: "d".repeat(40) });
    const later = (await app.inject({ method: "GET", url: "/api/skills/v1/bindings/project/7" })).json();
    expect(slot("review", later).upgradeAvailable).toEqual({ from: "c".repeat(40), to: "d".repeat(40) });
  });

  it("lets Developers write project and group bindings, not Reporters, and only admins the system scope (D19)", async () => {
    const developer = await bindingApp({ projectAccess: 30, groupAccess: 30 });
    for (const url of ["/api/skills/v1/bindings/project/7", "/api/skills/v1/bindings/group/fe%2Finfra"]) {
      const read = await developer.app.inject({ method: "GET", url });
      expect(read.statusCode, url).toBe(200);
      expect(read.json().canWrite, url).toBe(true);
      const put = await developer.app.inject({ method: "PUT", url, payload: { roles: { review: "bob-tools:go-review" } } });
      expect(put.statusCode, url).toBe(200);
    }
    expect((await developer.app.inject({ method: "GET", url: "/api/skills/v1/bindings/system" })).json().canWrite).toBe(false);
    expect((await developer.app.inject({ method: "PUT", url: "/api/skills/v1/bindings/system", payload: { roles: {} } })).statusCode).toBe(403);

    const reporter = await bindingApp({ projectAccess: 20, groupAccess: 20 });
    for (const url of ["/api/skills/v1/bindings/project/7", "/api/skills/v1/bindings/group/fe%2Finfra"]) {
      expect((await reporter.app.inject({ method: "GET", url })).statusCode, url).toBe(403);
      const put = await reporter.app.inject({ method: "PUT", url, payload: { roles: {} } });
      expect(put.statusCode, url).toBe(403);
      expect(put.json().message).toContain("Developer 及以上");
    }

    const admin = await bindingApp({ username: "root" });
    expect((await admin.app.inject({ method: "GET", url: "/api/skills/v1/bindings/system" })).json().canWrite).toBe(true);
    expect((await admin.app.inject({ method: "PUT", url: "/api/skills/v1/bindings/system", payload: { roles: { review: null } } })).statusCode).toBe(200);
  });

  it("lists each slot with its generic methodology and contract summary for a signed-in user", async () => {
    const { app } = await bindingApp({ projectAccess: 0, groupAccess: 0 });
    const response = await app.inject({ method: "GET", url: "/api/skills/v1/roles" });
    expect(response.statusCode).toBe(200);
    const roles = response.json().roles as Array<{ id: string; label: string; genericMethodology: string; contract: string[] }>;
    expect(roles.map((role) => role.id)).toEqual(SKILL_ROLES.map((role) => role.id));
    expect(roles.find((role) => role.id === "review")).toMatchObject({ label: "评审", genericMethodology: reviewMethodology() });
    expect(roles.find((role) => role.id === "issue-implement")!.genericMethodology).toBe(fixMethodology());
    expect(roles.find((role) => role.id === "mr-plan")!.genericMethodology).toBe(planMethodology());
    expect(roles.find((role) => role.id === "review")!.contract.join("\n")).toContain("评审 JSON");
    expect(roles.find((role) => role.id === "fix")!.contract.join("\n")).toContain("已修复:");
  });

  it("returns each slot trigger's block list, matching the shared layer table (slot-prompt-preview-plan §2.4)", async () => {
    const { app } = await bindingApp({ projectAccess: 0, groupAccess: 0 });
    const roles = (await app.inject({ method: "GET", url: "/api/skills/v1/roles" })).json().roles as Array<{
      id: string;
      triggers: string[];
      previewTrigger: string;
      layouts: Array<{ trigger: string; triggerLabel: string; blocks: Array<{ id: string; layer: string; label: string; slot?: true; replaces?: string[] }> }>;
    }>;
    expect(roles.map((role) => [role.id, role.previewTrigger])).toEqual([
      ["review", "MR_ASSIGNED_REVIEW"], ["fix", "MR_AUTO_FIX"], ["issue-plan", "ISSUE_ASSIGNED_PLAN"],
      ["mr-plan", "MR_FIX_PLAN"], ["issue-implement", "ISSUE_PLAN_APPROVED_IMPLEMENTATION"],
    ]);
    for (const role of roles) {
      expect(role.layouts.map((layout) => layout.trigger)).toEqual(role.triggers);
      for (const layout of role.layouts) {
        expect(layout.blocks.filter((block) => block.slot)).toHaveLength(1);
        for (const block of layout.blocks.filter((entry) => !entry.slot)) {
          expect(block, `${role.id} ${layout.trigger}`).toMatchObject({ layer: PROMPT_BLOCKS[block.id]!.layer, label: PROMPT_BLOCKS[block.id]!.label });
        }
      }
    }
    const review = roles.find((role) => role.id === "review")!.layouts[0]!;
    expect(review.blocks.find((block) => block.slot)).toMatchObject({ replaces: ["review-methodology"] });
  });

  it("still tells the packages page that registering a group package needs Maintainer", async () => {
    const url = "/api/skills/v1/bindings/group/fe%2Finfra";
    const developer = (await (await bindingApp({ groupAccess: 30 })).app.inject({ method: "GET", url })).json();
    expect(developer).toMatchObject({ canWrite: true, canManagePackages: false });
    const maintainer = (await (await bindingApp({ groupAccess: 40 })).app.inject({ method: "GET", url })).json();
    expect(maintainer).toMatchObject({ canWrite: true, canManagePackages: true });
    const project = (await (await bindingApp()).app.inject({ method: "GET", url: "/api/skills/v1/bindings/project/7" })).json();
    expect(project.canManagePackages).toBeUndefined();
  });

  it("derives the project's group chain server-side and ignores a client-supplied groupPath", async () => {
    const { app, store } = await bindingApp();
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "secret/team" }, { roles: { review: { skill: "bob-tools:go-review" } }, extraSkills: [] });
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe" }, { roles: { review: { skill: "bob-tools:go-review" } }, extraSkills: [] });
    const forged = await app.inject({ method: "GET", url: "/api/skills/v1/bindings/project/7?groupPath=secret%2Fteam" });
    const slot = forged.json().slots.find((entry: { role: string }) => entry.role === "review");
    expect(slot.effective).toMatchObject({ scopeKind: "group", scopeRef: "fe" });
  });

  it("lists packages imported into the project's scopes for its binding candidates", async () => {
    const { app, registry: r } = await bindingApp();
    await r.register(ADMIN, gitInput("carol-tools"));
    await r.importInto(ADMIN, { scopeKind: "group", scopeRef: "fe" }, "carol-tools");
    const plain = await app.inject({ method: "GET", url: "/api/skills/v1/sources" });
    expect(plain.json().sources.map((source: { name: string }) => source.name)).not.toContain("carol-tools");
    const scoped = await app.inject({ method: "GET", url: "/api/skills/v1/sources?projectId=7" });
    expect(scoped.json().sources.map((source: { name: string }) => source.name)).toContain("carol-tools");
  });

  it("updates and clears a package's subdir", async () => {
    const { app, registry: r, store } = await bindingApp();
    await r.register(ALICE, gitInput("pk"));
    const before = (await store.getSkillSource("pk"))!.generation;
    const set = await app.inject({ method: "PATCH", url: "/api/skills/v1/sources/pk", payload: { subdir: "merge-helper" } });
    expect(set.statusCode).toBe(200);
    expect(await store.getSkillSource("pk")).toMatchObject({ subdir: "merge-helper", generation: before + 1 });
    expect((await app.inject({ method: "PATCH", url: "/api/skills/v1/sources/pk", payload: { subdir: "../x" } })).statusCode).toBe(400);
    await app.inject({ method: "PATCH", url: "/api/skills/v1/sources/pk", payload: { subdir: null } });
    expect((await store.getSkillSource("pk"))!.subdir).toBeUndefined();
  });

  it("keeps an unchanged stored reference verbatim while another slot changes", async () => {
    const { app, registry: r, store } = await bindingApp();
    await r.register(ALICE, gitInput("mine"));
    await store.updateSkillSource("mine", {
      currentSha: "e".repeat(40),
      manifest: { skills: [{ name: "go-review", path: "skills/r/SKILL.md" }], warnings: [] },
    });
    await app.inject({ method: "PUT", url: "/api/skills/v1/bindings/project/7", payload: { roles: { review: "mine:go-review" } } });
    const [stored] = await store.listSkillBindings([{ scopeKind: "project", scopeRef: "7" }]);
    // a newer sync renames the skill; the stored ref is not re-validated against it
    await store.updateSkillSource("mine", {
      manifest: { skills: [{ name: "renamed", path: "skills/r/SKILL.md" }], warnings: [] },
    });
    const again = await app.inject({
      method: "PUT", url: "/api/skills/v1/bindings/project/7",
      payload: { roles: { review: stored!.roles.review, fix: "bob-tools:go-review" } },
    });
    expect(again.statusCode).toBe(200);
    const [after] = await store.listSkillBindings([{ scopeKind: "project", scopeRef: "7" }]);
    expect(after!.roles.review).toEqual(stored!.roles.review);
  });

  it("binds a new choice to the package as registered now, never to an older sha or incarnation", async () => {
    const { app, store } = await bindingApp();
    await store.updateSkillSource("bob-tools", { currentSha: "b".repeat(40) });
    // An old client sending a previous registrant's sha, with or without an incarnation.
    for (const ref of [
      { skill: "bob-tools:go-review", pinnedSha: "a".repeat(40) },
      { skill: "bob-tools:go-review", pinnedSha: "a".repeat(40), incarnation: "previous-registration" },
    ]) {
      const put = await app.inject({ method: "PUT", url: "/api/skills/v1/bindings/project/7", payload: { roles: { review: ref } } });
      expect(put.statusCode).toBe(400);
      expect(put.json().message).toContain("当前版本");
    }
    const fresh = await app.inject({ method: "PUT", url: "/api/skills/v1/bindings/project/7", payload: { roles: { review: "bob-tools:go-review" } } });
    expect(fresh.statusCode).toBe(200);
    const [row] = await store.listSkillBindings([{ scopeKind: "project", scopeRef: "7" }]);
    expect(row!.roles.review).toMatchObject({ pinnedSha: "b".repeat(40), incarnation: (await store.getSkillSource("bob-tools"))!.incarnation });
  });

  it("reports stale own references so the console can rebind or remove them", async () => {
    const { app, store } = await bindingApp();
    await store.putSkillBinding({ scopeKind: "project", scopeRef: "7" }, {
      roles: { review: { skill: "bob-tools:go-review", incarnation: "gone", pinnedSha: "a".repeat(40) } },
      extraSkills: [{ skill: "bob-tools:go-review", incarnation: "gone" }],
    });
    const view = (await app.inject({ method: "GET", url: "/api/skills/v1/bindings/project/7" })).json();
    expect(view.slots.find((slot: { role: string }) => slot.role === "review").stale).toBe(true);
    expect(view.staleExtraSkills).toEqual(["bob-tools:go-review"]);
  });

  it("binds any skill to any slot, and rejects unknown slots and unknown skills", async () => {
    const { app } = await bindingApp();
    expect((await app.inject({ method: "PUT", url: "/api/skills/v1/bindings/project/7", payload: { roles: { fix: "bob-tools:go-review", "issue-plan": "bob-tools:go-review", "mr-plan": "bob-tools:go-review" } } })).statusCode).toBe(200);
    expect((await app.inject({ method: "PUT", url: "/api/skills/v1/bindings/project/7", payload: { roles: { deploy: "bob-tools:go-review" } } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url: "/api/skills/v1/bindings/project/7", payload: { roles: { review: "nobody:x" } } })).statusCode).toBe(400);
  });

  it("stores a slot text methodology, and shows own and effective text with its layer (D17)", async () => {
    const { app, store } = await bindingApp();
    const text = "Check every migration for a down step.\n\n- Flag N+1 queries.";
    const put = await app.inject({
      method: "PUT", url: "/api/skills/v1/bindings/group/fe%2Finfra",
      payload: { roles: { review: { text: `\n  ${text}  \n` } }, extraSkills: [] },
    });
    expect(put.statusCode).toBe(200);
    // Trimmed at the edges, inner line breaks kept.
    expect((await store.listSkillBindings([{ scopeKind: "group", scopeRef: "fe/infra" }]))[0]!.roles.review).toEqual({ text });
    expect(put.json().slots.find((slot: { role: string }) => slot.role === "review")).toEqual({
      role: "review",
      own: { text },
      effective: { text, scopeKind: "group", scopeRef: "fe/infra" },
    });

    const project = (await app.inject({ method: "GET", url: "/api/skills/v1/bindings/project/7" })).json();
    const slot = project.slots.find((entry: { role: string }) => entry.role === "review");
    expect(slot.own).toBeUndefined();
    expect(slot.effective).toEqual({ text, scopeKind: "group", scopeRef: "fe/infra" });
    expect(slot.upgradeAvailable).toBeUndefined();
    expect(slot.stale).toBeUndefined();

    // The audit names the text by length, not its body.
    const audit = (await store.listAuditEvents({})).find((event) => event.action === "skill_binding_update");
    expect(audit?.detail).toContain(`"textLength":${text.length}`);
    expect(audit?.detail).not.toContain("migration");
  });

  it("rejects an empty, oversized, NUL-bearing, or skill-and-text slot value", async () => {
    const { app, store } = await bindingApp();
    const putRole = (value: unknown) => app.inject({
      method: "PUT", url: "/api/skills/v1/bindings/project/7", payload: { roles: { review: value }, extraSkills: [] },
    });
    for (const [value, message] of [
      [{ text: "" }, "不能为空"],
      [{ text: "  \n\t " }, "不能为空"],
      [{ text: "x".repeat(8193) }, "不能超过 8192"],
      [{ text: "a\u0000b" }, "空字符"],
      [{ text: 42 }, "必须是字符串"],
    ] as const) {
      const response = await putRole(value);
      expect(response.statusCode, JSON.stringify(value).slice(0, 40)).toBe(400);
      expect(response.json().message, message).toContain(message);
    }
    expect((await putRole({ text: "x".repeat(8192) })).statusCode).toBe(200);
    expect(await store.listSkillBindings([{ scopeKind: "project", scopeRef: "7" }])).toHaveLength(1);
  });

  it("stores a skill with supplementary text, validated like a slot text (D19)", async () => {
    const { app, store } = await bindingApp();
    const url = "/api/skills/v1/bindings/project/7";
    const putRole = (value: unknown) => app.inject({ method: "PUT", url, payload: { roles: { review: value }, extraSkills: [] } });
    for (const [text, message] of [
      ["", "补充说明不能为空"],
      [" \n\t ", "补充说明不能为空"],
      ["x".repeat(8193), "补充说明不能超过 8192"],
      ["a\u0000b", "补充说明不能包含空字符"],
      [42, "补充说明必须是字符串"],
    ] as const) {
      const response = await putRole({ skill: "bob-tools:go-review", text });
      expect(response.statusCode, String(text).slice(0, 20)).toBe(400);
      expect(response.json().message).toContain(message);
    }
    expect(await store.listSkillBindings([{ scopeKind: "project", scopeRef: "7" }])).toHaveLength(0);

    const guidance = "Mind the generated api/ folder.\n- Run pnpm test:unit.";
    const put = await putRole({ skill: "bob-tools:go-review", text: `  ${guidance}\n` });
    expect(put.statusCode).toBe(200);
    expect(put.json().own.roles.review).toEqual({
      skill: "bob-tools:go-review", incarnation: expect.any(String), pinnedSha: "a".repeat(40), text: guidance,
    });
    expect(put.json().slots.find((slot: { role: string }) => slot.role === "review").effective).toMatchObject({
      skill: "bob-tools:go-review", text: guidance, scopeKind: "project", scopeRef: "7",
    });
    // `text: null` is no supplement.
    expect((await putRole({ skill: "bob-tools:go-review", text: null })).json().own.roles.review.text).toBeUndefined();

    // The audit names the supplement by length, not its body.
    const audits = (await store.listAuditEvents({})).filter((event) => event.action === "skill_binding_update");
    expect(audits.some((event) => event.detail?.includes(`"textLength":${guidance.length}`))).toBe(true);
    expect(audits.every((event) => !event.detail?.includes("generated api"))).toBe(true);
  });

  it("an unchanged skill reference takes the submitted supplement, and an upgrade keeps it", async () => {
    const { app, store } = await bindingApp();
    const url = "/api/skills/v1/bindings/project/7";
    const first = (await app.inject({ method: "PUT", url, payload: { roles: { review: { skill: "bob-tools:go-review", text: "v1" } } } })).json();
    const stored = first.own.roles.review;

    // Same reference, new text: kept verbatim apart from the text.
    const edited = await app.inject({ method: "PUT", url, payload: { roles: { review: { ...stored, text: "v2" } } } });
    expect(edited.json().own.roles.review).toEqual({ ...stored, text: "v2" });
    // Same reference, no text: the supplement is cleared.
    const { text: _text, ...reference } = stored;
    const cleared = await app.inject({ method: "PUT", url, payload: { roles: { review: reference } } });
    expect(cleared.json().own.roles.review).toEqual(reference);

    // Upgrading the pin with the text, as the console's upgrade button does.
    await app.inject({ method: "PUT", url, payload: { roles: { review: { ...stored, text: "keep me" } } } });
    await store.updateSkillSource("bob-tools", { currentSha: "b".repeat(40) });
    const upgraded = await app.inject({
      method: "PUT", url, payload: { roles: { review: { skill: "bob-tools:go-review", pinnedSha: "b".repeat(40), text: "keep me" } } },
    });
    expect(upgraded.statusCode).toBe(200);
    expect(upgraded.json().own.roles.review).toMatchObject({ pinnedSha: "b".repeat(40), text: "keep me" });
  });

  it("switches a slot between a skill and a text across saves", async () => {
    const { app } = await bindingApp();
    const url = "/api/skills/v1/bindings/project/7";
    const asSkill = await app.inject({ method: "PUT", url, payload: { roles: { review: "bob-tools:go-review" } } });
    expect(asSkill.json().own.roles.review).toMatchObject({ skill: "bob-tools:go-review" });
    const asText = await app.inject({ method: "PUT", url, payload: { roles: { review: { text: "review this way" } } } });
    expect(asText.statusCode).toBe(200);
    expect(asText.json().own.roles.review).toEqual({ text: "review this way" });
    const back = await app.inject({ method: "PUT", url, payload: { roles: { review: "bob-tools:go-review" } } });
    expect(back.json().own.roles.review).toMatchObject({ skill: "bob-tools:go-review", pinnedSha: "a".repeat(40) });
  });
});

describe("permanent delete (D10 purge)", () => {
  const bindReview = (store: InMemoryStore, scope: { scopeKind: "project" | "group"; scopeRef: string }, skill: string) =>
    store.putSkillBinding(scope, { roles: { review: { skill } }, extraSkills: [] });

  it("removes every published version of one package and nothing outside it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-store-"));
    await mkdir(path.join(root, "gone", "a".repeat(40)), { recursive: true });
    await mkdir(path.join(root, "kept", "b".repeat(40)), { recursive: true });
    const store = new SkillStore({ root, allowedGitHosts: [] });
    await store.removePackage("gone");
    await expect(stat(path.join(root, "gone"))).rejects.toThrow();
    expect((await stat(path.join(root, "kept", "b".repeat(40)))).isDirectory()).toBe(true);
    for (const bad of ["..", "", "a/b", "../kept", "Gone"]) {
      await expect(store.removePackage(bad), bad).rejects.toThrow(SkillPackageError);
    }
    expect((await stat(root)).isDirectory()).toBe(true);
  });

  it("needs the same rights as a delete plus the echoed name, and frees the name at once", async () => {
    const { registry: r, removePackage } = registry();
    await r.register(BOB, gitInput("bob-tools"));
    await expect(r.purge(ALICE, "bob-tools", { confirmName: "bob-tools" })).rejects.toMatchObject({ statusCode: 403 });
    await expect(r.purge(BOB, "bob-tools", {})).rejects.toMatchObject({ statusCode: 400, code: "confirm_mismatch" });
    await expect(r.purge(BOB, "bob-tools", { confirmName: "bob-tool" })).rejects.toMatchObject({ code: "confirm_mismatch" });
    expect(removePackage).not.toHaveBeenCalled();

    const result = await r.purge(BOB, "bob-tools", { confirmName: " bob-tools " });
    expect(result.purged.map((source) => source.name)).toEqual(["bob-tools"]);
    expect(removePackage).toHaveBeenCalledWith("bob-tools");
    // No 30-day reservation: anyone may take the name right away.
    expect(await r.register(ALICE, gitInput("bob-tools"))).toMatchObject({ owner: "alice" });
  });

  it("lets admins and the group's Maintainers purge, like a delete", async () => {
    const { registry: r } = registry();
    const maintainer = { ...ALICE, groupAccessLevel: async () => 40 };
    await r.register(maintainer, { ...gitInput("fe-helpers"), scope: "group", groupPath: "sample-infra" });
    await expect(r.purge({ ...BOB, groupAccessLevel: async () => 30 }, "fe-helpers", { confirmName: "fe-helpers" }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(r.purge({ ...BOB, groupAccessLevel: async () => 40 }, "fe-helpers", { confirmName: "fe-helpers" }))
      .resolves.toMatchObject({ purged: [expect.objectContaining({ name: "fe-helpers" })] });
    await r.register(ALICE, gitInput("mine"));
    await expect(r.purge(ADMIN, "mine", { confirmName: "mine" })).resolves.toBeDefined();
  });

  it("refuses a package still bound anywhere with the scopes, and purges it with force", async () => {
    const { registry: r, store } = registry();
    await r.register(ALICE, gitInput("alice-tools"));
    await r.sync(ALICE, "alice-tools");
    await bindReview(store, { scopeKind: "project", scopeRef: "7" }, "alice-tools:go-review");
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe" }, {
      roles: {},
      extraSkills: [{ skill: "alice-tools:go-review" }, { skill: "other:x" }],
    });
    const blocked = await r.purge(ALICE, "alice-tools", { confirmName: "alice-tools" }).catch((error: unknown) => error);
    expect(blocked).toMatchObject({ statusCode: 409, code: "referenced" });
    expect((blocked as SkillRegistryError).details?.references).toEqual([
      { scopeKind: "project", scopeRef: "7", slots: ["review"], extraSkills: [] },
      { scopeKind: "group", scopeRef: "fe", slots: [], extraSkills: ["alice-tools:go-review"] },
    ]);
    expect(await store.getSkillSource("alice-tools")).toBeDefined();

    const forced = await r.purge(ALICE, "alice-tools", { confirmName: "alice-tools", force: true });
    expect(forced.references).toHaveLength(2);
    expect(await store.getSkillSource("alice-tools", { includeDeleted: true })).toBeUndefined();
    // The binding row is untouched; it now resolves as stale.
    const view = await describeSkillBindings(store, [{ scopeKind: "project", scopeRef: "7" }]);
    expect(view.slots.find((slot) => slot.role === "review")).toMatchObject({ stale: true });
  });

  it("purges a soft-deleted package inside its 30-day reservation, freeing the name", async () => {
    const { registry: r, store } = registry();
    await r.register(ALICE, gitInput("mine"));
    await store.addSkillImport({ scopeKind: "user", scopeRef: "9" }, "mine", 9);
    await r.remove(ALICE, "mine");
    await expect(r.register(BOB, gitInput("mine"))).rejects.toMatchObject({ statusCode: 409 });
    expect((await r.listDeleted(ALICE)).map((source) => source.name)).toEqual(["mine"]);
    expect(await r.listDeleted(BOB)).toEqual([]);
    await expect(r.remove(ALICE, "mine")).rejects.toMatchObject({ statusCode: 404 });
    await r.purge(ALICE, "mine", { confirmName: "mine" });
    expect(await r.listDeleted(ALICE)).toEqual([]);
    expect(await store.listSkillImports([{ scopeKind: "user", scopeRef: "9" }])).toEqual([]);
    expect(await r.register(BOB, gitInput("mine"))).toMatchObject({ owner: "bob" });
  });

  it("purges over HTTP with the name in the body, answers 409 with references, and audits force", async () => {
    const { app, store, registry: r, removePackage } = await skillApp({});
    await r.register(ALICE, gitInput("alice-tools"));
    await r.sync(ALICE, "alice-tools");
    await bindReview(store, { scopeKind: "project", scopeRef: "7" }, "alice-tools:go-review");
    const url = "/api/skills/v1/sources/alice-tools?purge=1";
    expect((await app.inject({ method: "DELETE", url, payload: { confirmName: "nope" } })).statusCode).toBe(400);
    const blocked = await app.inject({ method: "DELETE", url, payload: { confirmName: "alice-tools" } });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({
      code: "referenced",
      references: [{ scopeKind: "project", scopeRef: "7", slots: ["review"], extraSkills: [] }],
    });
    const forced = await app.inject({ method: "DELETE", url: `${url}&force=1`, payload: { confirmName: "alice-tools" } });
    expect(forced.statusCode).toBe(200);
    expect(forced.json()).toMatchObject({ purged: ["alice-tools"] });
    expect(removePackage).toHaveBeenCalledWith("alice-tools");
    const audit = (await store.listAuditEvents({})).find((event) => event.action === "skill_source_purged");
    expect(audit).toMatchObject({ artifactId: "alice-tools", detail: "force=true scopes=project:7" });
  });

  it("tells the owner only how many bindings sit in scopes they cannot read, in the refusal and after a forced purge", async () => {
    const { app, store, registry: r } = await skillApp({}, { projectAccess: (id) => (id === "7" ? 30 : 0), groupAccess: 10 });
    await r.register(ALICE, gitInput("alice-tools"));
    await r.sync(ALICE, "alice-tools");
    await bindReview(store, { scopeKind: "project", scopeRef: "7" }, "alice-tools:go-review");
    await bindReview(store, { scopeKind: "project", scopeRef: "8" }, "alice-tools:go-review");
    await bindReview(store, { scopeKind: "group", scopeRef: "secret/team" }, "alice-tools:go-review");
    const url = "/api/skills/v1/sources/alice-tools?purge=1";
    const blocked = await app.inject({ method: "DELETE", url, payload: { confirmName: "alice-tools" } });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ code: "referenced", hiddenCount: 2, references: [{ scopeKind: "project", scopeRef: "7" }] });
    expect(JSON.stringify(blocked.json())).not.toContain("secret/team");
    const forced = await app.inject({ method: "DELETE", url: `${url}&force=1`, payload: { confirmName: "alice-tools" } });
    expect(forced.json()).toEqual({ purged: ["alice-tools"], references: [expect.objectContaining({ scopeRef: "7" })], hiddenCount: 2 });
    // The audit keeps every scope.
    const audit = (await store.listAuditEvents({})).find((event) => event.action === "skill_source_purged");
    expect(audit?.detail).toBe("force=true scopes=project:7,project:8,group:secret/team");
  });

  it("reports upgradeable role bindings only for caller-editable scopes and keeps project queries scoped", async () => {
    const listMemberProjects = vi.fn(async () => ({ items: [{ id: 7, path_with_namespace: "sample/allowed" }], truncated: true }));
    const listMemberGroups = vi.fn(async () => ({ items: [{ id: 17, full_path: "sample" }], truncated: false }));
    const projectAccess = vi.fn((id: string) => id === "7" ? 30 : 10);
    const { app, store, registry: r } = await skillApp({}, {
      projectAccess, gitlabUserClientFactory: () => ({ listMemberProjects, listMemberGroups }),
    });
    await r.register(BOB, gitInput("bob-tools"));
    await r.sync(BOB, "bob-tools");
    const pinned = { skill: "bob-tools:go-review", pinnedSha: "d".repeat(40) };
    await store.putSkillBinding({ scopeKind: "project", scopeRef: "7" }, {
      roles: { review: pinned, fix: { ...pinned, incarnation: "previous-owner" } }, extraSkills: [],
    }, ALICE.userId);
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "sample" }, {
      roles: { review: pinned }, extraSkills: [],
    }, BOB.userId);
    await store.putSkillBinding({ scopeKind: "project", scopeRef: "8" }, {
      roles: { review: pinned }, extraSkills: [],
    }, ALICE.userId);
    await store.putSkillBinding({ scopeKind: "system" }, { roles: { review: pinned }, extraSkills: [] }, ALICE.userId);
    const route = "/api/skills/v1/binding-attention";

    const scoped = await app.inject({ method: "GET", url: `${route}?projectId=7` });
    const item = { scope: { kind: "project", ref: "7" }, skill: pinned.skill, slot: "review", version: "a".repeat(40), mine: true };
    expect(scoped.statusCode).toBe(200);
    expect(scoped.json()).toEqual({ items: [{ ...item, label: "项目 #7" }], truncated: false });
    expect(projectAccess.mock.calls).toEqual([["7"]]);
    expect(listMemberProjects).not.toHaveBeenCalled();
    expect(listMemberGroups).not.toHaveBeenCalled();
    expect((await app.inject({ method: "GET", url: `${route}?projectId=8` })).statusCode).toBe(403);

    const broader = await app.inject({ method: "GET", url: route });
    expect(broader.statusCode).toBe(200);
    expect(broader.json()).toEqual({ items: expect.arrayContaining([
      { ...item, label: "sample/allowed" },
      { ...item, label: "sample", scope: { kind: "group", ref: "sample" }, mine: false },
    ]), truncated: true });
    expect(broader.json().items).toHaveLength(2);
    expect(listMemberProjects).toHaveBeenCalledWith({ archived: false, maxPages: 5, minAccessLevel: 30 });
    expect(listMemberGroups).toHaveBeenCalledWith({ maxPages: 5, minAccessLevel: 30 });

    const reader = await skillApp({ scopes: ["read_api"] });
    expect((await reader.app.inject({ method: "GET", url: route })).statusCode).toBe(403);
  });

  it("keeps the plain DELETE a soft delete and lists soft-deleted packages for their managers", async () => {
    const { app, store } = await skillApp({});
    await app.inject({
      method: "POST", url: "/api/skills/v1/sources",
      payload: { name: "alice-tools", scope: "personal", kind: "git", location: "https://gitlab.example/a/s.git" },
    });
    expect((await app.inject({ method: "DELETE", url: "/api/skills/v1/sources/alice-tools" })).statusCode).toBe(200);
    expect(await store.getSkillSource("alice-tools", { includeDeleted: true })).toMatchObject({ deletedAt: expect.any(String) });
    const deleted = await app.inject({ method: "GET", url: "/api/skills/v1/sources?deleted=1" });
    expect(deleted.json().sources).toEqual([expect.objectContaining({ name: "alice-tools", deletedAt: expect.any(String), canManage: true })]);
  });
});

describe("marketplace sources (D18)", () => {
  const skill = (name: string) => `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n`;
  const marketplaceJson = (plugins: string[]) => JSON.stringify({
    name: "sample-marketplace",
    owner: { name: "sample-maintainer" },
    plugins: plugins.map((name) => ({ name, description: `${name} plugin`, source: `./${name}` })),
  });

  /** A local stand-in for the legacy-skill-pack repository: `common` has references only, no skills/. */
  async function marketplaceRepo() {
    const work = await mkdtemp(path.join(tmpdir(), "skill-marketplace-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: work, encoding: "utf8" });
    const write = async (files: Record<string, string>) => {
      for (const [file, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(work, file)), { recursive: true });
        await writeFile(path.join(work, file), content);
      }
    };
    const commit = (message: string) => {
      git("-c", "user.email=a@b", "-c", "user.name=a", "add", "-A");
      git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-qm", message);
    };
    git("init", "-q", "-b", "main");
    await write({
      ".claude-plugin/marketplace.json": marketplaceJson(["common", "merge-helper", "worktree-demo"]),
      "common/references/access.md": "access policy",
      "merge-helper/skills/gl-fetch/SKILL.md": skill("gl-fetch"),
      "merge-helper/skills/gl-review-mr/SKILL.md": `${skill("gl-review-mr")}See ../../references/common/access.md\n`,
      "merge-helper/references/common/access.md": "vendored access policy",
      "worktree-demo/skills/clean-worktrees/SKILL.md": skill("clean-worktrees"),
    });
    commit("init");
    return { work, git, write, commit };
  }

  function realRegistry(work: string) {
    const store = new InMemoryStore();
    const root = path.join(work, "..", `${path.basename(work)}-store`);
    const skillStore = new SkillStore({
      root,
      allowedGitHosts: ["gitlab.example"],
      gitlabHost: "gitlab.example",
      git: async (args, options) => execFileSync("git", args.map((arg) =>
        arg === "https://gitlab.example/demo/legacy-skill-pack.git" ? work : arg === "protocol.allow=never" ? "protocol.allow=always" : arg), {
        cwd: options.cwd, encoding: "utf8", env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "ignore"],
      }),
    });
    const open = vi.spyOn(skillStore, "open");
    const r = new SkillRegistry({ store, skillStore, gitAuthFor: async () => undefined });
    return { store, registry: r, root, open, skillStore };
  }

  const input = (name: string, extra: Partial<Parameters<SkillRegistry["register"]>[1]> = {}) => ({
    name, scope: "personal" as const, kind: "git" as const, location: "https://gitlab.example/demo/legacy-skill-pack.git", ref: "main", ...extra,
  });

  it("reads marketplace.json, skipping plugins it cannot use", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-marketplace-"));
    await writePackage(path.join(root, "good"), { a: skill("a") });
    await mkdir(path.join(root, ".claude-plugin"));
    await writeFile(path.join(root, ".claude-plugin/marketplace.json"), JSON.stringify({
      name: "m",
      plugins: [
        { name: "good", source: "./good" },
        { name: "refs", source: "./refs" },
        { name: "remote", source: { source: "github", repo: "o/r" } },
        { name: "escape", source: "../x" },
        { source: "./nameless" },
        { name: "good", source: "./again" },
      ],
    }));
    const marketplace = await readMarketplace(root);
    expect(marketplace?.name).toBe("m");
    expect(marketplace?.plugins).toEqual([
      { name: "good", subdir: "good", hasSkills: true },
      { name: "refs", subdir: "refs", hasSkills: false },
    ]);
    expect(marketplace?.warnings).toHaveLength(4);
    expect(await readMarketplace(path.join(root, "good"))).toBeUndefined();
    await writeFile(path.join(root, ".claude-plugin/marketplace.json"), "{ not json");
    await expect(readMarketplace(root)).rejects.toThrow("不是合法的 JSON");
  });

  it("names a plugin's package <prefix>-<plugin> and recovers the prefix", () => {
    expect(marketplacePackageName("demo", "merge-helper")).toBe("demo-merge-helper");
    expect(marketplacePackageName("demo", "Translation_Helper")).toBe("demo-translation-helper");
    expect(marketplacePackageName("demo", "___")).toBeUndefined();
    expect(marketplacePackageName("x".repeat(60), "long-plugin")).toBeUndefined();
    expect(pluginNameSlug("Design.To.Code")).toBe("design-to-code");
    expect(marketplacePrefixOf({ name: "demo-merge-helper", pluginName: "merge-helper" })).toBe("demo");
    expect(marketplacePrefixOf({ name: "other", pluginName: "merge-helper" })).toBeUndefined();
  });

  it("registers one package per plugin with skills from one fetch, each published from its own directory", async () => {
    const { work } = await marketplaceRepo();
    const { registry: r, store, open } = realRegistry(work);
    const registered = await r.register(ALICE, input("demo"));
    expect(open).toHaveBeenCalledTimes(1);
    expect(registered.marketplace).toMatchObject({ marketplaceName: "sample-marketplace", prefix: "demo" });
    expect(registered.marketplace!.sources.map((source) => source.name)).toEqual(["demo-merge-helper", "demo-worktree-demo"]);
    expect(registered.marketplace!.warnings).toEqual(["插件 common 没有 skills/ 目录，已跳过"]);
    const helper = await store.getSkillSource("demo-merge-helper");
    expect(helper).toMatchObject({
      marketplaceName: "sample-marketplace", pluginName: "merge-helper", subdir: "merge-helper", ref: "main",
      owner: "alice", ownerUserId: 2, description: "merge-helper plugin",
    });
    expect(helper?.manifest?.skills.map((entry) => entry.name)).toEqual(["gl-fetch", "gl-review-mr"]);
    // The plugin directory is the package root: its vendored references resolve inside it.
    const published = path.join(path.dirname(work), `${path.basename(work)}-store`, "demo-merge-helper", helper!.currentSha!);
    expect(await readFile(path.join(published, "references/common/access.md"), "utf8")).toBe("vendored access policy");
    await expect(stat(path.join(published, "worktree-demo"))).rejects.toThrow();
    expect(await store.getSkillSource("fe-common", { includeDeleted: true })).toBeUndefined();
    expect((await store.getSkillSource("demo-worktree-demo"))?.currentSha).toMatch(/^[0-9a-f]{64}$/);
  });

  it("still registers a single plugin when a subdir is given", async () => {
    const { work } = await marketplaceRepo();
    const { registry: r } = realRegistry(work);
    const single = await r.register(ALICE, input("gl-helper", { subdir: "merge-helper" }));
    expect(single.marketplace).toBeUndefined();
    expect(single).toMatchObject({ name: "gl-helper", subdir: "merge-helper", currentSha: expect.any(String) });
    expect(single.marketplaceName).toBeUndefined();
  });

  it("refuses a taken plugin name as a whole, so another prefix can be chosen", async () => {
    const { work } = await marketplaceRepo();
    const { registry: r, store } = realRegistry(work);
    await r.register(BOB, input("demo-worktree-demo", { subdir: "worktree-demo" }));
    const refused = await r.register(ALICE, input("demo")).catch((error: unknown) => error);
    expect(refused).toMatchObject({ statusCode: 409, code: "name_taken", details: { conflicts: ["demo-worktree-demo"] } });
    expect(await store.getSkillSource("demo-merge-helper")).toBeUndefined();
    await expect(r.register(ALICE, input("team"))).resolves.toMatchObject({ marketplace: { prefix: "team" } });
    // The same marketplace under the same owner is one registration.
    await expect(r.register(ALICE, input("again"))).rejects.toMatchObject({ statusCode: 409, code: "marketplace_registered" });
  });

  it("syncs the whole group: adds new plugins, soft-deletes removed ones, isolates a failing one, restores a returning one", async () => {
    const repo = await marketplaceRepo();
    const { registry: r, store } = realRegistry(repo.work);
    await r.register(ALICE, input("demo"));
    const before = await store.getSkillSource("demo-merge-helper");
    const cleaner = await store.getSkillSource("demo-worktree-demo");

    await repo.write({
      ".claude-plugin/marketplace.json": marketplaceJson(["common", "merge-helper", "translation-helper"]),
      "translation-helper/skills/i18n-translate/SKILL.md": skill("i18n-translate"),
    });
    // merge-helper breaks: a skill directory without SKILL.md and no other skill.
    repo.git("rm", "-q", "-r", "merge-helper/skills");
    await repo.write({ "merge-helper/skills/empty/README.md": "no skill here" });
    repo.commit("change plugins");

    const synced = await r.sync(ALICE, "demo-merge-helper");
    expect(synced.marketplaceSync).toMatchObject({
      marketplaceName: "sample-marketplace",
      synced: [],
      added: ["demo-translation-helper"],
      removed: ["demo-worktree-demo"],
      failed: [{ name: "demo-merge-helper", error: expect.stringContaining("SKILL.md") }],
    });
    // The failing plugin keeps its previous version; the others moved on.
    expect(await store.getSkillSource("demo-merge-helper")).toMatchObject({ currentSha: before!.currentSha, lastError: expect.any(String) });
    expect(await store.getSkillSource("demo-translation-helper")).toMatchObject({ pluginName: "translation-helper", currentSha: expect.any(String) });
    expect(await store.getSkillSource("demo-worktree-demo")).toBeUndefined();
    expect(await store.getSkillSource("demo-worktree-demo", { includeDeleted: true })).toMatchObject({ deletedAt: expect.any(String) });
    // Its name stays reserved for everyone else.
    await expect(r.register(BOB, input("demo-worktree-demo", { subdir: "translation-helper" }))).rejects.toMatchObject({ statusCode: 409 });

    await repo.write({
      ".claude-plugin/marketplace.json": marketplaceJson(["merge-helper", "translation-helper", "worktree-demo"]),
      "merge-helper/skills/gl-fetch/SKILL.md": skill("gl-fetch"),
    });
    repo.commit("restore");
    const restored = await r.sync(ALICE, "demo-translation-helper");
    expect(restored.marketplaceSync).toMatchObject({ added: ["demo-worktree-demo"], removed: [], failed: [] });
    expect(restored.marketplaceSync?.synced.sort()).toEqual(["demo-merge-helper", "demo-translation-helper"]);
    // Restored, not re-registered: bindings made before still match.
    expect(await store.getSkillSource("demo-worktree-demo")).toMatchObject({ incarnation: cleaner!.incarnation });
    expect(await store.getSkillSource("demo-merge-helper")).not.toHaveProperty("lastError");
  });

  it("skips a delisted plugin on sync and fails the whole sync only when marketplace.json is gone", async () => {
    const repo = await marketplaceRepo();
    const { registry: r, store } = realRegistry(repo.work);
    await r.register(ALICE, input("demo"));
    await r.delist(ADMIN, "demo-worktree-demo", true);
    const synced = await r.sync(ALICE, "demo-merge-helper");
    expect(synced.marketplaceSync?.synced).toEqual(["demo-merge-helper"]);
    expect(synced.marketplaceSync?.warnings).toContain("demo-worktree-demo 已下架，未同步");

    repo.git("rm", "-q", ".claude-plugin/marketplace.json");
    repo.commit("drop marketplace");
    await expect(r.sync(ALICE, "demo-merge-helper")).rejects.toMatchObject({ statusCode: 422, code: "sync_failed" });
    expect((await store.getSkillSource("demo-merge-helper"))?.lastError).toContain("marketplace.json");
  });

  it("changes the branch for the whole group and keeps subdirs under marketplace.json's control", async () => {
    const { work } = await marketplaceRepo();
    const { registry: r, store } = realRegistry(work);
    await r.register(ALICE, input("demo"));
    await r.update(ALICE, "demo-worktree-demo", { ref: "release" });
    expect((await store.getSkillSource("demo-merge-helper"))?.ref).toBe("release");
    expect((await store.getSkillSource("demo-worktree-demo"))?.ref).toBe("release");
    await expect(r.update(ALICE, "demo-merge-helper", { subdir: "other" })).rejects.toMatchObject({ statusCode: 400, code: "marketplace_member" });
    await expect(r.update(BOB, "demo-merge-helper", { ref: "x" })).rejects.toMatchObject({ statusCode: 403 });
  });

  it("deletes and purges a marketplace as a group, confirmed by the marketplace name", async () => {
    const { work } = await marketplaceRepo();
    const { registry: r, store, root } = realRegistry(work);
    await r.register(ALICE, input("demo"));
    await expect(r.remove(ALICE, "demo-merge-helper")).rejects.toMatchObject({ statusCode: 409, code: "marketplace_member" });
    await expect(r.purge(ALICE, "demo-merge-helper", { confirmName: "demo-merge-helper" }))
      .rejects.toMatchObject({ statusCode: 409, code: "marketplace_member" });
    const removed = await r.remove(ALICE, "demo-merge-helper", { group: true });
    expect(removed.map((source) => source.name).sort()).toEqual(["demo-merge-helper", "demo-worktree-demo"]);
    expect(await r.listVisible(ALICE)).toEqual([]);
    await expect(r.register(BOB, input("demo-merge-helper", { subdir: "merge-helper" }))).rejects.toMatchObject({ statusCode: 409 });

    await expect(r.purge(ALICE, "demo-merge-helper", { group: true, confirmName: "demo-merge-helper" }))
      .rejects.toMatchObject({ statusCode: 400, code: "confirm_mismatch" });
    const purged = await r.purge(ALICE, "demo-merge-helper", { group: true, confirmName: "sample-marketplace" });
    expect(purged.purged.map((source) => source.name).sort()).toEqual(["demo-merge-helper", "demo-worktree-demo"]);
    expect(await store.listSkillSources({ includeDeleted: true })).toEqual([]);
    await expect(stat(path.join(root, "demo-merge-helper"))).rejects.toThrow();
    await expect(stat(path.join(root, "demo-worktree-demo"))).rejects.toThrow();
    await expect(r.register(BOB, input("demo-merge-helper", { subdir: "merge-helper" }))).resolves.toMatchObject({ owner: "bob" });
  });

  it("purges one soft-deleted plugin package alone, freeing its name", async () => {
    const repo = await marketplaceRepo();
    const { registry: r, store } = realRegistry(repo.work);
    await r.register(ALICE, input("demo"));
    await repo.write({ ".claude-plugin/marketplace.json": marketplaceJson(["merge-helper"]) });
    repo.commit("drop cleaner");
    await r.sync(ALICE, "demo-merge-helper");
    await r.purge(ALICE, "demo-worktree-demo", { confirmName: "demo-worktree-demo" });
    expect(await store.getSkillSource("demo-worktree-demo", { includeDeleted: true })).toBeUndefined();
    expect(await store.getSkillSource("demo-merge-helper")).toBeDefined();
  });

  it("refuses a source it cannot fetch or validate, leaving the name free", async () => {
    const failing = registry({ syncError: new SkillPackageError("技能包根目录下缺少 skills/ 目录") });
    await expect(failing.registry.register(ALICE, gitInput("pk"))).rejects.toMatchObject({ statusCode: 422, code: "invalid_package" });
    expect(await failing.store.getSkillSource("pk", { includeDeleted: true })).toBeUndefined();
    const unreachable = registry();
    unreachable.open.mockRejectedValueOnce(new SkillPackageError("git clone 失败：not found"));
    await expect(unreachable.registry.register(ALICE, gitInput("pk"))).rejects.toMatchObject({ statusCode: 422, code: "fetch_failed" });
    expect(await unreachable.registry.register(ALICE, gitInput("pk"))).toMatchObject({ name: "pk", currentSha: "a".repeat(40) });
  });

  it("hints at the marketplace layout when a marketplace root is synced as one package", async () => {
    const { work } = await marketplaceRepo();
    const store = new SkillStore({ root: await mkdtemp(path.join(tmpdir(), "skill-store-")), allowedGitHosts: [] });
    await expect(store.sync({ name: "whole", kind: "dir", location: work })).rejects.toThrow("这是 marketplace 仓库");
  });

  it("registers over HTTP as one response with every plugin, grouped by groupId, and deletes the group with group=1", async () => {
    const { work } = await marketplaceRepo();
    const { registry: r, store } = realRegistry(work);
    const app = Fastify();
    app.addHook("preHandler", async (request) => {
      setOauthUser(request, { id: 2, username: "alice", name: "A", accessToken: "t", scopes: ["api", "write_repository"] } as AuthenticatedGitLabUser);
    });
    registerSkillRoutes(app, {
      registry: r,
      store,
      config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: [] },
      userAuth: { enabled: true, projectAccessLevel: async () => 30, groupAccessLevel: async () => 30 } as never,
    });
    await app.ready();
    const created = await app.inject({ method: "POST", url: "/api/skills/v1/sources", payload: input("demo") });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      marketplace: { name: "sample-marketplace", prefix: "demo", warnings: ["插件 common 没有 skills/ 目录，已跳过"] },
      sources: [expect.objectContaining({ name: "demo-merge-helper" }), expect.objectContaining({ name: "demo-worktree-demo" })],
    });
    const list = (await app.inject({ method: "GET", url: "/api/skills/v1/sources" })).json().sources as Array<{ marketplace: { groupId: string; plugin: string } }>;
    expect(list).toHaveLength(2);
    expect(new Set(list.map((source) => source.marketplace.groupId)).size).toBe(1);
    expect(list.map((source) => source.marketplace.plugin).sort()).toEqual(["merge-helper", "worktree-demo"]);
    const synced = await app.inject({ method: "POST", url: "/api/skills/v1/sources/demo-merge-helper/sync" });
    expect(synced.json()).toMatchObject({ name: "demo-merge-helper", marketplaceSync: { synced: ["demo-merge-helper", "demo-worktree-demo"] } });
    expect((await app.inject({ method: "DELETE", url: "/api/skills/v1/sources/demo-merge-helper" })).statusCode).toBe(409);
    const deleted = await app.inject({ method: "DELETE", url: "/api/skills/v1/sources/demo-merge-helper?group=1" });
    expect(deleted.json().deletedNames.sort()).toEqual(["demo-merge-helper", "demo-worktree-demo"]);
    const audits = (await store.listAuditEvents({})).filter((event) => event.action === "skill_source_create");
    expect(audits.map((event) => event.detail)).toEqual([
      expect.stringContaining("marketplace:sample-marketplace"),
      expect.stringContaining("marketplace:sample-marketplace"),
    ]);
  });

  it("drops a marketplace sync whose branch changed during the fetch, publishing none of the old tree", async () => {
    const repo = await marketplaceRepo();
    const { registry: r, store, open, skillStore } = realRegistry(repo.work);
    await r.register(ALICE, input("demo"));
    const before = await store.getSkillSource("demo-merge-helper");
    // main moves on, and moves a plugin: a sync would republish and move the directory.
    await repo.write({ "merge-helper/skills/gl-fetch/SKILL.md": `${skill("gl-fetch")}changed on main\n` });
    repo.git("mv", "worktree-demo", "cleaner");
    await repo.write({ ".claude-plugin/marketplace.json": JSON.stringify({
      name: "sample-marketplace",
      plugins: [
        { name: "common", source: "./common" },
        { name: "merge-helper", source: "./merge-helper" },
        { name: "worktree-demo", source: "./cleaner" },
      ],
    }) });
    repo.commit("main moves on");
    const realOpen = SkillStore.prototype.open;
    open.mockImplementationOnce(async function (this: SkillStore, ...args: Parameters<SkillStore["open"]>) {
      const opened = await realOpen.apply(skillStore, args);
      // The maintainer switches the group to another branch while the old one is being fetched.
      await r.update(ALICE, "demo-merge-helper", { ref: "release" });
      return opened;
    });
    await expect(r.sync(ALICE, "demo-merge-helper")).rejects.toMatchObject({ statusCode: 409, code: "source_changed" });
    const helper = await store.getSkillSource("demo-merge-helper");
    expect(helper).toMatchObject({ ref: "release", currentSha: before!.currentSha, lastError: "来源已变更，本次同步放弃" });
    expect(await store.getSkillSource("demo-worktree-demo")).toMatchObject({ subdir: "worktree-demo", ref: "release" });
  });

  describe("registration preview and references (redesign B1/B2)", () => {
    it("previews a marketplace without registering or publishing anything", async () => {
      const { work } = await marketplaceRepo();
      const { registry: r, store, root, open } = realRegistry(work);
      const inspected = await r.inspect(ALICE, { scope: "personal", kind: "git", location: "https://gitlab.example/demo/legacy-skill-pack.git", ref: "main" });
      expect(open).toHaveBeenCalledTimes(1);
      expect(inspected).toMatchObject({ kind: "marketplace", name: "sample-marketplace", marketplace: { name: "sample-marketplace" }, registrable: true });
      expect(inspected.packages.map((entry) => [entry.plugin, entry.packageName ?? null, entry.hasSkills])).toEqual([
        ["common", null, false],
        ["merge-helper", "sample-marketplace-merge-helper", true],
        ["worktree-demo", "sample-marketplace-worktree-demo", true],
      ]);
      expect(inspected.packages[1]).toMatchObject({
        subdir: "merge-helper", nameStatus: { state: "available" },
        skills: [expect.objectContaining({ name: "gl-fetch" }), expect.objectContaining({ name: "gl-review-mr" })],
      });
      expect(await store.listSkillSources({ includeDeleted: true })).toEqual([]);
      await expect(stat(root)).rejects.toThrow();
      // The typed name is the prefix; a taken name is reported row by row with its holder.
      await r.register(BOB, input("demo-worktree-demo", { subdir: "worktree-demo" }));
      const blocked = await r.inspect(ALICE, { ...input("demo") });
      expect(blocked.registrable).toBe(false);
      expect(blocked.packages.find((entry) => entry.plugin === "worktree-demo")).toMatchObject({
        packageName: "demo-worktree-demo",
        nameStatus: { state: "taken", holder: { name: "demo-worktree-demo", scope: "personal", owner: "bob" } },
      });
      expect(blocked.packages.find((entry) => entry.plugin === "merge-helper")?.nameStatus).toEqual({ state: "available" });
    });

    it("previews a single package, reports a reserved name with who may purge it, and an already registered marketplace", async () => {
      const { work } = await marketplaceRepo();
      const { registry: r } = realRegistry(work);
      const single = await r.inspect(ALICE, { ...input("", { subdir: "merge-helper" }) });
      expect(single).toMatchObject({ kind: "package", name: "legacy-skill-pack", registrable: true, packages: [{ subdir: "merge-helper", packageName: "legacy-skill-pack" }] });
      await r.register(ALICE, input("gl-helper", { subdir: "merge-helper" }));
      await r.remove(ALICE, "gl-helper");
      const mine = await r.inspect(ALICE, input("gl-helper", { subdir: "merge-helper" }));
      expect(mine.registrable).toBe(false);
      expect(mine.packages[0]?.nameStatus).toMatchObject({ state: "reserved", canPurge: true, holder: { owner: "alice" }, reservedUntil: expect.any(String) });
      const theirs = await r.inspect(BOB, input("gl-helper", { subdir: "merge-helper" }));
      expect(theirs.packages[0]?.nameStatus).toMatchObject({ state: "reserved", canPurge: false });
      const broken = await r.inspect(ALICE, input("x-common", { subdir: "common" }));
      expect(broken).toMatchObject({ registrable: false, packages: [{ hasSkills: false, error: expect.stringContaining("skills/") }] });
      await r.register(ALICE, input("demo"));
      expect(await r.inspect(ALICE, input("fe2"))).toMatchObject({ registrable: false, marketplace: { registeredAs: expect.stringMatching(/^demo-/) } });
    });

    it("checks rights like a registration and gives up after the timeout, disposing a late fetch", async () => {
      const dispose = vi.fn(async () => undefined);
      let resolveOpen: (value: OpenedSkillSource) => void = () => undefined;
      const r = new SkillRegistry({
        store: new InMemoryStore(),
        skillStore: {
          sync: async () => { throw new Error("unused"); },
          open: () => new Promise<OpenedSkillSource>((resolve) => { resolveOpen = resolve; }),
          assertAllowedGitUrl: (url: string) => { assertSafeGitUrl(url); },
          removePackage: async () => undefined,
        },
        gitAuthFor: async () => undefined,
      });
      await expect(r.inspect(ALICE, { scope: "global", kind: "git", location: "https://gitlab.example/a/s.git" }))
        .rejects.toMatchObject({ statusCode: 403 });
      await expect(r.inspect({ ...ALICE, groupAccessLevel: async () => 30 }, { scope: "group", groupPath: "fe", kind: "git", location: "https://gitlab.example/a/s.git" }))
        .rejects.toMatchObject({ statusCode: 403 });
      await expect(r.inspect(ALICE, { scope: "personal", kind: "git", location: "http://gitlab.example/a/s.git" }))
        .rejects.toMatchObject({ statusCode: 400 });
      await expect(r.inspect(ALICE, { scope: "personal", kind: "git", location: "https://gitlab.example/a/s.git" }, { timeoutMs: 20 }))
        .rejects.toMatchObject({ statusCode: 504, code: "inspect_timeout" });
      resolveOpen({ ...openedVia(async () => { throw new Error("unused"); }), dispose });
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
    });

    it("lists where a package is bound, hides scopes the caller cannot read, and counts references on the list", async () => {
      const { registry: r, store } = registry();
      await r.register(ALICE, gitInput("alice-tools"));
      await r.sync(ALICE, "alice-tools");
      await store.putSkillBinding({ scopeKind: "project", scopeRef: "7" }, { roles: { review: { skill: "alice-tools:go-review", text: "extra" } }, extraSkills: [] });
      await store.putSkillBinding({ scopeKind: "project", scopeRef: "8" }, { roles: { fix: { skill: "alice-tools:go-review", pinnedSha: "b".repeat(40) } }, extraSkills: [] });
      await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe" }, { roles: {}, extraSkills: [{ skill: "alice-tools:go-review" }, { skill: "other:x" }] });
      await store.putSkillBinding({ scopeKind: "system" }, { roles: { "issue-plan": { text: "plan carefully" } }, extraSkills: [] });
      const app = Fastify();
      app.addHook("preHandler", async (request) => {
        setOauthUser(request, { id: 3, username: "bob", name: "B", accessToken: "t", scopes: ["api"] } as AuthenticatedGitLabUser);
      });
      registerSkillRoutes(app, {
        registry: r,
        store,
        config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: [] },
        userAuth: { enabled: true, projectAccessLevel: async (_user: unknown, id: string) => (id === "7" ? 30 : 10), groupAccessLevel: async () => 30 } as never,
        projectPath: async (_user, id) => `fe/app-${id}`,
      });
      await app.ready();
      const response = await app.inject({ method: "GET", url: "/api/skills/v1/sources/alice-tools/references" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        name: "alice-tools",
        currentSha: "a".repeat(40),
        hiddenCount: 1,
        references: [
          { scopeKind: "project", scopeRef: "7", projectPath: "fe/app-7", slots: [{ role: "review", skill: "alice-tools:go-review" }], extraSkills: [] },
          { scopeKind: "group", scopeRef: "fe", slots: [], extraSkills: [{ skill: "alice-tools:go-review" }] },
        ],
      });
      expect((await app.inject({ method: "GET", url: "/api/skills/v1/sources/missing/references" })).statusCode).toBe(404);
      await r.importInto(BOB, { scopeKind: "user", scopeRef: "3" }, "alice-tools");
      const list = (await app.inject({ method: "GET", url: "/api/skills/v1/sources" })).json().sources;
      expect(list).toEqual([expect.objectContaining({ name: "alice-tools", referenceCount: 3, outdatedPinCount: 1 })]);
      // The purge refusal still reports scopes by slot name, as before.
      expect(await r.referencesTo(["alice-tools"])).toEqual(expect.arrayContaining([
        { scopeKind: "project", scopeRef: "8", slots: ["fix"], extraSkills: [] },
      ]));
    });

    it("previews through the route with the same body as a registration", async () => {
      const { work } = await marketplaceRepo();
      const { registry: r } = realRegistry(work);
      const app = Fastify();
      app.addHook("preHandler", async (request) => {
        setOauthUser(request, { id: 2, username: "alice", name: "A", accessToken: "t", scopes: ["api", "write_repository"] } as AuthenticatedGitLabUser);
      });
      registerSkillRoutes(app, {
        registry: r,
        store: new InMemoryStore(),
        config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: [] },
        userAuth: { enabled: true, projectAccessLevel: async () => 30, groupAccessLevel: async () => 30 } as never,
      });
      await app.ready();
      const inspected = await app.inject({ method: "POST", url: "/api/skills/v1/sources/inspect", payload: input("team") });
      expect(inspected.statusCode).toBe(200);
      expect(inspected.json()).toMatchObject({ kind: "marketplace", name: "team", registrable: true });
      const missing = await app.inject({ method: "POST", url: "/api/skills/v1/sources/inspect", payload: { scope: "personal", kind: "git" } });
      expect(missing.statusCode).toBe(400);
      const group = await app.inject({ method: "POST", url: "/api/skills/v1/sources/inspect", payload: { ...input("team"), scope: "group", groupPath: "fe" } });
      expect(group.statusCode).toBe(403);
    });
  });
});
