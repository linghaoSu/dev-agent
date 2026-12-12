import { mkdtemp, rm } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import { defaultReviewViewHoverConfig } from "../apps/server/src/config.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { profileSymbolScanDeps } from "../apps/server/src/modules/project-profile/symbol-scan.ts";
import type { GitLabScanProject, GitLabTreeEntry } from "../packages/gitlab/src/index.ts";
import {
  gitlabModulePrefix,
  catalogVersion,
  choosePrimaryPublishers,
  looksLikeMirrorHistory,
  expandBraces,
  matchesWorkspaceGlob,
  parseGoMod,
  parseGoWork,
  parsePackageJson,
  parsePnpmWorkspace,
  resolveDependencies,
  workspaceGlobPrefix,
} from "../apps/server/src/modules/project-profile/dependency-manifest.ts";
import { DependencyScanCancelled, scanProjectManifests, settleCatalog, loadCatalog, readProjectManifests } from "../apps/server/src/modules/project-profile/dependency-scan.ts";
import { catalogProviders, gitlabProjectPaths, rankSearchCandidates, runScopedSweep, searchWordOf, type ScopeGitLab } from "../apps/server/src/modules/project-profile/dependency-scope.ts";
import { integratedProjectDetail, integratedProjectsView } from "../apps/server/src/modules/project-profile/http/profile-integrated.ts";
import { createRateLimiter, enqueueDependencyScan, dependencyScanTaskPayload, isDependencySweepTask } from "../apps/server/src/modules/project-profile/dependency-task.ts";
import { dependencyOverview, viewerCanRead } from "../apps/server/src/modules/project-profile/http/project-dependency.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { dueSymbolScans, goUsageFromRefs, scanConsumerSymbols, splitSpec, symbolUsageFromIndex } from "../apps/server/src/modules/project-profile/dependency-symbols.ts";
import os from "node:os";
import path from "node:path";

describe("manifest parsing (project profile §2.5.2)", () => {
  it("reads name, private, workspaces and every dependency kind of a package.json", () => {
    const parsed = parsePackageJson(JSON.stringify({
      name: "@acme/ui",
      version: "4.2.0",
      private: true,
      workspaces: { packages: ["packages/*"] },
      dependencies: { "@acme/tokens": "^1.9.0" },
      devDependencies: { vitest: "^2.0.0" },
      peerDependencies: { vue: "^3.4.0" },
    }), "packages/ui/package.json");
    expect(parsed).toMatchObject({ name: "@acme/ui", version: "4.2.0", private: true, workspaces: ["packages/*"] });
    expect(parsed?.dependencies.map((dep) => [dep.name, dep.depKind])).toEqual([
      ["@acme/tokens", "dependencies"],
      ["vitest", "devDependencies"],
      ["vue", "peerDependencies"],
    ]);
    expect(parsePackageJson("not json", "package.json")).toBeUndefined();
    expect(parsePackageJson("[]", "package.json")).toBeUndefined();
  });

  it("reads the packages list of pnpm-workspace.yaml in block and inline form", () => {
    expect(parsePnpmWorkspace("packages:\n  - 'apps/*'\n  - \"packages/*\" # libs\ncatalog:\n  - x\n")).toEqual(["apps/*", "packages/*"]);
    expect(parsePnpmWorkspace("packages: [apps/*, 'packages/**']\n")).toEqual(["apps/*", "packages/**"]);
    // Commas inside quotes or braces do not split.
    expect(parsePnpmWorkspace("packages: ['libs/{ui,core}', apps/*]\n")).toEqual(["libs/{ui,core}", "apps/*"]);
  });

  it("applies go.mod replaces: a mirror target keeps its module and version, a local one is dropped", () => {
    const parsed = parseGoMod(`module github.com/acme/account

go 1.22

require (
\tiam.acme.io/api v0.0.0-00010101000000-000000000000
\taccount.acme.io/api v0.0.0 // local
\tgithub.com/pkg/errors v0.9.1
)

replace (
\tiam.acme.io/api => gitlab.example.com/acme/iam-api v0.47.0-dev6
\taccount.acme.io/api => ./api
)
`, "go.mod");
    expect(parsed.module).toBe("github.com/acme/account");
    expect(parsed.localReplaces).toEqual([{ module: "account.acme.io/api", dir: "api" }]);
    expect(parsed.dependencies).toEqual([
      { ecosystem: "go", name: "iam.acme.io/api", spec: "v0.47.0-dev6", manifestPath: "go.mod", depKind: "require", replaceTarget: "gitlab.example.com/acme/iam-api" },
      { ecosystem: "go", name: "github.com/pkg/errors", spec: "v0.9.1", manifestPath: "go.mod", depKind: "require" },
    ]);
  });

  it("applies a versioned replace only to that version, ahead of an unversioned one", () => {
    const parsed = parseGoMod(`module x
require (
\tteam.example/api v1.2.0
\tteam.example/lib v0.3.0
)
replace team.example/api v1.1.0 => ./old-api
replace team.example/lib v0.3.0 => gitlab.example.com/team/lib-mirror v0.3.1
replace team.example/lib => ./lib
`, "go.mod");
    expect(parsed.dependencies.map((dep) => [dep.name, dep.spec, dep.replaceTarget ?? ""])).toEqual([
      ["team.example/api", "v1.2.0", ""],
      ["team.example/lib", "v0.3.1", "gitlab.example.com/team/lib-mirror"],
    ]);
  });

  it("matches workspace directories against the whole pattern", () => {
    expect(matchesWorkspaceGlob("packages/*/src", "packages/a/src")).toBe(true);
    expect(matchesWorkspaceGlob("packages/*/src", "packages/a")).toBe(false);
    expect(matchesWorkspaceGlob("packages/*/src", "packages/a/fixtures")).toBe(false);
    expect(matchesWorkspaceGlob("./packages/*", "packages/a")).toBe(true);
    expect(matchesWorkspaceGlob("packages/**", "packages/a/b")).toBe(true);
    expect(matchesWorkspaceGlob("apps/app-?", "apps/app-1")).toBe(true);
    expect(matchesWorkspaceGlob("apps/app-*-web", "apps/app-x-y-web")).toBe(true);
    expect(matchesWorkspaceGlob("apps/app-*-web", "apps/app-x-y-api")).toBe(false);
    expect(matchesWorkspaceGlob("apps/app-[12]", "apps/app-1")).toBe(true);
    expect(matchesWorkspaceGlob("apps/app-[12]", "apps/fixtures")).toBe(false);
    expect(matchesWorkspaceGlob("apps/app-[!12]", "apps/app-3")).toBe(true);
    expect(matchesWorkspaceGlob("libs/{ui,core}", "libs/core")).toBe(true);
    expect(matchesWorkspaceGlob("libs/{ui,core}", "libs/other")).toBe(false);
    // More combinations than any expansion would allow, matched in place.
    expect(matchesWorkspaceGlob("libs/{a,b,c,d,e,f}{1,2,3,4,5,6}", "libs/a1")).toBe(true);
    expect(matchesWorkspaceGlob("libs/{a,b,c,d,e,f}{1,2,3,4,5,6}", "libs/g1")).toBe(false);
    expect(matchesWorkspaceGlob("libs/{ui-*,core}", "libs/ui-web")).toBe(true);
    expect(matchesWorkspaceGlob("libs/{ui-*,core}", "libs/other")).toBe(false);
    // Over-long or brace-heavy patterns are refused before any expansion.
    expect(matchesWorkspaceGlob(`libs/${"{a,b}".repeat(50)}`, "libs/aaaa")).toBe(false);
    expect(workspaceGlobPrefix(`libs/${"x".repeat(300)}*`)).toBeUndefined();
    expect(expandBraces("{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}")).toEqual([]);
    // Many stars over a long non-matching name returns at once.
    expect(matchesWorkspaceGlob(`a/${"*a".repeat(30)}b`, `a/${"a".repeat(60)}`)).toBe(false);
  });

  it("reads go.work use directories relative to the repository", () => {
    expect(parseGoWork("go 1.22\nuse (\n\t.\n\t./tools/svg\n)\nuse ./api\n", "go.work")).toEqual(["", "tools/svg", "api"]);
  });

  it("turns workspace globs into a prefix and a walk depth", () => {
    expect(workspaceGlobPrefix("packages/*")).toEqual({ prefix: "packages", depth: 1 });
    expect(workspaceGlobPrefix("./apps/**")).toEqual({ prefix: "apps", depth: 3 });
    expect(workspaceGlobPrefix("docs")).toEqual({ prefix: "docs", depth: 0 });
    expect(workspaceGlobPrefix("!**/test/**")).toBeUndefined();
    // A literal part before the wildcard in the same segment: list its directory.
    expect(workspaceGlobPrefix("apps/app-?")).toEqual({ prefix: "apps", depth: 1 });
    expect(workspaceGlobPrefix("pkg-*")).toEqual({ prefix: "", depth: 1 });
  });
});

describe("dependency resolution (§2.5.1, §2.6.2)", () => {
  const catalog = [
    { ecosystem: "npm" as const, packageName: "@acme/ui", projectId: 1, primary: true },
    { ecosystem: "npm" as const, packageName: "@acme/ui", projectId: 9, primary: false },
    { ecosystem: "go" as const, packageName: "gitlab.example.com/acme/iam-api", projectId: 3, sourceProjectId: 2, primary: false },
    { ecosystem: "go" as const, packageName: "iam.acme.io/api", projectId: 2, primary: true },
  ];

  it("keeps internal packages only, resolves mirrors to their source and drops self-dependencies", () => {
    const resolved = resolveDependencies(1, [
      { ecosystem: "npm", name: "@acme/ui", spec: "workspace:*", manifestPath: "apps/web/package.json", depKind: "dependencies" },
      { ecosystem: "npm", name: "vue", spec: "^3.4.0", manifestPath: "package.json", depKind: "dependencies" },
      { ecosystem: "go", name: "iam.acme.io/api", spec: "v0.47.0", manifestPath: "go.mod", depKind: "require", replaceTarget: "gitlab.example.com/acme/iam-api" },
    ], catalog);
    expect(resolved).toEqual([
      { ecosystem: "go", packageName: "iam.acme.io/api", providerProjectId: 2, versionSpec: "gitlab.example.com/acme/iam-api v0.47.0", manifestPath: "go.mod", depKind: "require" },
    ]);
    // Another consumer of @acme/ui gets the primary publisher.
    expect(resolveDependencies(5, [{ ecosystem: "npm", name: "@acme/ui", spec: "^4", manifestPath: "package.json", depKind: "dependencies" }], catalog)[0]?.providerProjectId).toBe(1);
  });

  it("names this GitLab as Go module paths do, relative URL included", () => {
    expect(gitlabModulePrefix("https://gitlab.example.com/")).toBe("gitlab.example.com");
    expect(gitlabModulePrefix("https://gitlab.example.com/gitlab/")).toBe("gitlab.example.com/gitlab");
  });

  it("resolves a replace onto a scanned fork that keeps the module name to that fork", () => {
    const catalog = [
      { ecosystem: "go" as const, packageName: "upstream.example/lib", projectId: 50, primary: true },
      { ecosystem: "go" as const, packageName: "upstream.example/lib", projectId: 51, primary: false },
    ];
    const dep = { ecosystem: "go" as const, name: "upstream.example/lib", spec: "v1.2.0", manifestPath: "go.mod", depKind: "require" as const, replaceTarget: "gitlab.example.com/team/lib-fork" };
    expect(resolveDependencies(1, [dep], catalog)[0]?.providerProjectId).toBe(50);
    const paths = new Map([["gitlab.example.com/team/lib-fork", { projectId: 51 }], ["gitlab.example.com/team/lib", { projectId: 50 }]]);
    expect(resolveDependencies(1, [dep], catalog, paths)[0]?.providerProjectId).toBe(51);
    // A replace onto another host never matches a project of this GitLab by path.
    const external = { ...dep, replaceTarget: "github.com/team/lib-fork" };
    expect(resolveDependencies(1, [external], catalog, paths)[0]?.providerProjectId).toBe(50);
  });

  it("prefers a source over a mirror, a non-fork over a fork, then the older project", () => {
    const primaries = choosePrimaryPublishers([
      { ecosystem: "npm", packageName: "x", projectId: 1, fork: true, mirror: false },
      { ecosystem: "npm", packageName: "x", projectId: 7, fork: false, mirror: false },
      { ecosystem: "go", packageName: "m", projectId: 2, fork: false, mirror: true },
      { ecosystem: "go", packageName: "m", projectId: 5, fork: false, mirror: false },
    ]);
    expect(primaries.get("npm\tx")).toBe(7);
    expect(primaries.get("go\tm")).toBe(5);
  });

  it("detects a bot-synced history and hashes the catalog independent of order", () => {
    expect(looksLikeMirrorHistory(Array.from({ length: 10 }, () => ({ authorName: "sync-bot", title: "sync api code from account" })))).toBe(true);
    expect(looksLikeMirrorHistory([{ authorName: "a", title: "feat: x" }, { authorName: "b", title: "fix: y" }])).toBe(false);
    expect(looksLikeMirrorHistory([])).toBe(false);
    // One busy human maintainer is no sync job.
    expect(looksLikeMirrorHistory(Array.from({ length: 20 }, (_, i) => ({ authorName: i < 16 ? "Zhang San" : "Li Si", title: "feat: more" })))).toBe(false);
    expect(looksLikeMirrorHistory(Array.from({ length: 20 }, (_, i) => ({ authorName: i < 16 ? "api-sync-bot" : "Li Si", title: "update" })))).toBe(true);
    const a = { ecosystem: "npm" as const, packageName: "a", projectId: 1 };
    const b = { ecosystem: "go" as const, packageName: "b", projectId: 2 };
    expect(catalogVersion([a, b])).toBe(catalogVersion([b, a]));
    expect(catalogVersion([a])).not.toBe(catalogVersion([a, b]));
  });
});

/** A fake GitLab: files and directories per project, keyed by path; `denied` projects answer 403. */
function fakeGitLab(input: {
  projects: GitLabScanProject[];
  files: Record<number, Record<string, string>>;
  commits?: Record<number, Array<{ author_name: string; title: string }>>;
  denied?: number[];
}): ScopeGitLab & { calls: number; searches: string[] } {
  const error = (statusCode: number) => Object.assign(new Error(`GitLab ${statusCode}`), { statusCode });
  const fake = {
    calls: 0,
    searches: [] as string[],
    async getProject(ref: number | string) {
      fake.calls += 1;
      const found = input.projects.find((candidate) => candidate.id === ref || candidate.path_with_namespace === ref);
      if (!found) throw error(404);
      if (input.denied?.includes(found.id)) throw error(403);
      return structuredClone(found);
    },
    async searchGroupProjects(group: string, search: string) {
      fake.calls += 1;
      fake.searches.push(search);
      return input.projects.filter((candidate) => candidate.path_with_namespace.startsWith(`${group}/`) && (candidate.path_with_namespace.split("/").pop() ?? "").includes(search));
    },
    async getBranchHeadSha(projectId: number) {
      fake.calls += 1;
      if (input.denied?.includes(projectId)) throw error(403);
      return `${projectId}`.padEnd(40, "0");
    },
    async getProjectFileRaw(projectId: number, filePath: string) {
      fake.calls += 1;
      if (input.denied?.includes(projectId)) throw error(403);
      const text = input.files[projectId]?.[filePath];
      if (text === undefined) throw error(404);
      return text;
    },
    async listRepositoryDirectory(projectId: number, options: { path: string }) {
      fake.calls += 1;
      const files = Object.keys(input.files[projectId] ?? {});
      const prefix = options.path ? `${options.path}/` : "";
      const entries = new Map<string, GitLabTreeEntry>();
      for (const file of files) {
        if (!file.startsWith(prefix)) continue;
        const rest = file.slice(prefix.length);
        const [head, ...tail] = rest.split("/");
        const entryPath = `${prefix}${head}`;
        entries.set(entryPath, { path: entryPath, name: head!, type: tail.length > 0 ? "tree" : "blob" });
      }
      return { items: [...entries.values()], truncated: false };
    },
    async listRecentCommits(projectId: number) {
      fake.calls += 1;
      return (input.commits?.[projectId] ?? []).map((commit, index) => ({ id: `c${index}`, ...commit }));
    },
  };
  return fake;
}

const project = (id: number, path: string, extra: Partial<GitLabScanProject> = {}): GitLabScanProject => ({
  id, path_with_namespace: path, default_branch: "main", visibility: "internal", repository_access_level: "enabled", ...extra,
});

describe("manifest sweep (§2.5.2, §2.6.2)", () => {
  // A Go backend with a proto API root, its bot mirror, a frontend using the generated client,
  // a Go service using the mirror through replace, and a project the bot cannot read.
  const backend = project(10, "acme/be/account", { last_activity_at: "2026-11-17" });
  const mirror = project(11, "acme/be/account-api", { last_activity_at: "2026-11-16" });
  const frontend = project(20, "acme/fe/account-ui", { last_activity_at: "2026-11-15" });
  const goService = project(30, "acme/be/billing", { visibility: "private", last_activity_at: "2026-11-14" });
  const secret = project(40, "acme/be/secret", { visibility: "private", last_activity_at: "2026-11-13" });
  const files: Record<number, Record<string, string>> = {
    10: {
      "go.mod": "module github.com/acme/account\nrequire account.acme.io/api v0.0.0\nreplace account.acme.io/api => ./api\n",
      "api/go.mod": "module account.acme.io/api\n",
      "api/proto/v1/user.proto": "syntax = \"proto3\";",
      "api/sdk/ts/package.json": JSON.stringify({ name: "@acme-proto/account", version: "0.52.0" }),
    },
    11: {
      "go.mod": "module account.acme.io/api\n",
      "proto/v1/user.proto": "syntax = \"proto3\";",
      "ts/package.json": JSON.stringify({ name: "@acme-proto/account", version: "unknown" }),
    },
    20: { "package.json": JSON.stringify({ name: "account-ui", private: true, dependencies: { "@acme-proto/account": "0.50.0-dev5", vue: "^3" } }) },
    30: { "go.mod": "module github.com/acme/billing\nrequire account.acme.io/api v0.0.0\nreplace account.acme.io/api => gitlab.example.com/acme/be/account-api v0.51.0\n" },
  };

  const HOST = "gitlab.example.com";
  const sweep = (gitlab: ScopeGitLab, store: InMemoryStore, integrated: number[], extra: { shouldStop?: () => Promise<boolean> } = {}) =>
    runScopedSweep({ gitlab, store, gitlabHost: HOST, ...extra }, integrated);
  const syncCommits = { 11: Array.from({ length: 20 }, () => ({ author_name: "api-sync-bot", title: "sync api code from account" })) };
  const mirrorFiles = { ...files, 11: { ...files[11]!, "go.mod": "module account.acme.io/api\n" } };
  const unrelated = project(50, "acme/fe/unrelated");
  const allProjects = [backend, mirror, frontend, goService, secret, unrelated];

  it("scans the integrated projects and the publishers they depend on, nothing else (§2.7.1)", async () => {
    const store = new InMemoryStore();
    const gitlab = fakeGitLab({ projects: allProjects, files: { ...mirrorFiles, 50: { "package.json": JSON.stringify({ name: "@acme/unrelated" }) } }, commits: syncCommits });
    const result = await sweep(gitlab, store, [20, 30]);
    // The frontend's scoped package is found by name; the Go service's replace target by its GitLab path.
    expect((await store.listDependencyScanProjects()).map((row) => row.projectId)).toEqual([10, 11, 20, 30]);
    expect(result).toMatchObject({ integrated: 2, upstream: 2, mirrors: 1, pruned: 0 });
    expect(gitlab.searches).toContain("account");
    expect((await store.listProjectDependencies({ consumerProjectId: 20 })).map((dep) => [dep.packageName, dep.providerProjectId])).toEqual([["@acme-proto/account", 10]]);
    expect((await store.listProjectDependencies({ consumerProjectId: 30 })).map((dep) => dep.providerProjectId)).toEqual([10]);
    // Upstream-only projects publish, but have no dependency edges of their own.
    expect(await store.listProjectDependencies({ consumerProjectId: 10 })).toEqual([]);
    expect(await store.listApiSchemaRoots({ projectId: 10 })).toMatchObject([{ rootPath: "api", goModule: "account.acme.io/api" }]);
    // The mirror's TS client under ts/ is read from its root (§2.7.2).
    expect((await store.listProjectPackages({ projectId: 11 })).map((pkg) => [pkg.packageName, pkg.role, pkg.sourceProjectId])).toEqual(
      expect.arrayContaining([["@acme-proto/account", "mirror", 10], ["account.acme.io/api", "mirror", 10]]),
    );
  });

  it("finds a mirror's source by name and confirms it by its local replace (§2.7.2 step 4)", async () => {
    const store = new InMemoryStore();
    const gitlab = fakeGitLab({ projects: allProjects, files: mirrorFiles, commits: syncCommits });
    // Only the Go service is integrated: the backend is reached through the mirror alone.
    const result = await sweep(gitlab, store, [30]);
    expect((await store.listDependencyScanProjects()).map((row) => row.projectId)).toEqual([10, 11, 30]);
    expect(result.mirrors).toBe(1);
    expect((await store.listProjectDependencies({ consumerProjectId: 30 })).map((dep) => dep.providerProjectId)).toEqual([10]);
  });

  it("does not search unscoped npm names or Go paths off this GitLab", async () => {
    const store = new InMemoryStore();
    const gitlab = fakeGitLab({
      projects: [frontend],
      files: { 20: { "package.json": JSON.stringify({ name: "account-ui", dependencies: { vue: "^3", lodash: "^4" } }), "go.mod": "module x\nrequire istio.io/api v1.0.0\n" } },
    });
    await sweep(gitlab, store, [20]);
    expect(gitlab.searches).toEqual([]);
  });

  it("deletes rows outside the scope, and keeps what an undecided consumer depended on (§2.7.3)", async () => {
    const store = new InMemoryStore();
    const gitlab = fakeGitLab({ projects: allProjects, files: { ...mirrorFiles, 50: { "package.json": JSON.stringify({ name: "@acme/unrelated" }) } }, commits: syncCommits });
    // A row left by the old group-wide scan.
    await scanProjectManifests({ gitlab, store }, unrelated, "acme", { catalog: [] });
    await sweep(gitlab, store, [20, 30]);
    expect(await store.getDependencyScanProject(50)).toBeUndefined();
    // GitLab cannot answer for the Go service this time: it and its upstream stay.
    const flaky = fakeGitLab({ projects: allProjects, files: mirrorFiles, commits: syncCommits });
    const getProject = flaky.getProject.bind(flaky);
    flaky.getProject = async (ref) => {
      if (ref === 30) throw Object.assign(new Error("502"), { statusCode: 502 });
      return getProject(ref);
    };
    const result = await sweep(flaky, store, [30]);
    expect(result.outcomes.error).toBe(1);
    expect((await store.listDependencyScanProjects()).map((row) => row.projectId)).toEqual([10, 11, 30]);
    expect((await store.listProjectDependencies({ consumerProjectId: 30 })).map((dep) => dep.providerProjectId)).toEqual([10]);
    // Once nothing is integrated any more, everything goes.
    expect((await sweep(gitlab, store, [])).pruned).toBe(3);
    expect(await store.listDependencyScanProjects()).toEqual([]);
  });

  it("marks an integrated project the bot can no longer read and keeps its row", async () => {
    const store = new InMemoryStore();
    await sweep(fakeGitLab({ projects: allProjects, files: mirrorFiles, commits: syncCommits }), store, [20]);
    const result = await sweep(fakeGitLab({ projects: allProjects, files: mirrorFiles, commits: syncCommits, denied: [20] }), store, [20]);
    expect(result.outcomes.no_access).toBe(1);
    expect((await store.getDependencyScanProject(20))?.manifestStatus).toBe("no_access");
  });

  it("stops when the task is cancelled", async () => {
    const store = new InMemoryStore();
    await expect(sweep(fakeGitLab({ projects: allProjects, files }), store, [20], { shouldStop: async () => true })).rejects.toBeInstanceOf(DependencyScanCancelled);
  });

  it("recognizes a mirror rescanned alone, from its source's stored nested module", async () => {
    const store = new InMemoryStore();
    await sweep(fakeGitLab({ projects: [backend], files: mirrorFiles, commits: syncCommits }), store, [10]);
    const gitlab = fakeGitLab({ projects: [mirror], files: mirrorFiles, commits: syncCommits });
    const result = await scanProjectManifests({ gitlab, store }, mirror, "acme", { catalog: await loadCatalog(store), force: true });
    const settled = await settleCatalog({ gitlab, store }, { projects: new Map([[11, mirror]]), goModules: new Map([[11, { root: result.manifests!.rootGoModule!, nested: [] }]]) });
    expect(settled.mirrors).toEqual([{ mirror: 11, source: 10 }]);
  });

  it("refreshes visibility of an unchanged project, so rule A sees a repository turned private", async () => {
    const store = new InMemoryStore();
    const gitlab = fakeGitLab({ projects: [frontend], files });
    const catalog = await loadCatalog(store);
    await scanProjectManifests({ gitlab, store }, frontend, "acme", { catalog });
    const turned = { ...frontend, visibility: "private" as const };
    expect((await scanProjectManifests({ gitlab, store }, turned, "acme", { catalog })).outcome).toBe("unchanged");
    expect((await store.getDependencyScanProject(20))?.visibility).toBe("private");
  });

  it("keeps a recognized mirror when a single unrelated project is settled later", async () => {
    const store = new InMemoryStore();
    const gitlab = fakeGitLab({ projects: [backend, mirror], files: mirrorFiles, commits: syncCommits });
    await sweep(gitlab, store, [10, 11]);
    await settleCatalog({ gitlab, store }, { projects: new Map([[20, frontend]]), goModules: new Map([[20, { nested: [] }]]) });
    expect((await store.listProjectPackages({ projectId: 11 })).every((pkg) => pkg.role === "mirror" && pkg.sourceProjectId === 10)).toBe(true);
    await settleCatalog({ gitlab, store }, { projects: new Map([[20, frontend]]), goModules: new Map([[11, { root: "account.acme.io/api", nested: [] }], [20, { nested: [] }]]) });
    expect((await store.listProjectPackages({ projectId: 11 })).every((pkg) => pkg.role === "mirror" && pkg.sourceProjectId === 10)).toBe(true);
  });

  it("keeps a confirmed mirror when its commit history cannot be read this time", async () => {
    const store = new InMemoryStore();
    await sweep(fakeGitLab({ projects: [backend, mirror], files: mirrorFiles, commits: syncCommits }), store, [10, 11]);
    const flaky = fakeGitLab({ projects: [backend, mirror], files: mirrorFiles, commits: syncCommits });
    flaky.listRecentCommits = async () => { throw Object.assign(new Error("429"), { statusCode: 429 }); };
    await sweep(flaky, store, [10, 11]);
    expect((await store.listProjectPackages({ projectId: 11 })).every((pkg) => pkg.role === "mirror" && pkg.sourceProjectId === 10)).toBe(true);
  });

  it("drops a slow scan's result when a newer scan wrote the project meanwhile", async () => {
    const store = new InMemoryStore();
    await sweep(fakeGitLab({ projects: allProjects, files }), store, [20]);
    const stored = (await store.getDependencyScanProject(20))!;
    // Another scan finished between this scan's read and its write.
    expect(await store.replaceProjectManifest(20, { scan: stored, packages: [], dependencies: [], apiRoots: [], expectedScannedAt: "2000-01-01T00:00:00.000Z" })).toBe(false);
    expect(await store.listProjectDependencies({ consumerProjectId: 20 })).not.toEqual([]);
    expect(await store.replaceProjectManifest(20, { scan: stored, packages: [], dependencies: [], apiRoots: [], expectedScannedAt: stored.manifestScannedAt })).toBe(true);
  });

  it("ties a workspace-listed generated client to the API root it lives in", async () => {
    const gitlab = fakeGitLab({
      projects: [backend],
      files: {
        10: {
          "pnpm-workspace.yaml": "packages:\n  - api/client\n",
          "go.mod": "module x\nreplace account.acme.io/api => ./api\n",
          "api/go.mod": "module account.acme.io/api\n",
          "api/user.proto": "syntax = \"proto3\";",
          "api/client/package.json": JSON.stringify({ name: "@acme-proto/account" }),
        },
      },
    });
    const manifests = await readProjectManifests({ gitlab }, 10, "main");
    expect(manifests.apiRoots).toEqual([{ rootPath: "api", goModule: "account.acme.io/api", npmPackages: ["@acme-proto/account"] }]);
    expect(manifests.published.find((pkg) => pkg.packageName === "@acme-proto/account")?.apiRootPath).toBe("api");
  });

  it("reads only the workspace directories the patterns name", async () => {
    const pkg = (name: string) => JSON.stringify({ name });
    const gitlab = fakeGitLab({
      projects: [frontend],
      files: {
        20: {
          "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["apps/app-[12]", "libs/{ui,core}", "tools/t-?", "combo/{a,b,c,d,e,f}{1,2,3,4,5,6}", "wild/{ui-*,core}"] }),
          "apps/app-1/package.json": pkg("app-1"),
          "apps/app-3/package.json": pkg("app-3"),
          "apps/fixtures/package.json": pkg("fixtures"),
          "libs/ui/package.json": pkg("lib-ui"),
          "libs/core/package.json": pkg("lib-core"),
          "libs/other/package.json": pkg("lib-other"),
          "tools/t-x/package.json": pkg("t-x"),
          "combo/a1/package.json": pkg("combo-a1"),
          "wild/ui-web/package.json": pkg("wild-ui-web"),
          "wild/other/package.json": pkg("wild-other"),
          "combo/z9/package.json": pkg("combo-z9"),
        },
      },
    });
    const manifests = await readProjectManifests({ gitlab }, 20, "main");
    expect(manifests.published.map((item) => item.packageName).filter((name) => name !== "root").sort()).toEqual(["app-1", "combo-a1", "lib-core", "lib-ui", "t-x", "wild-ui-web"]);
  });

  it("skips a project whose default branch did not move, unless forced", async () => {
    const store = new InMemoryStore();
    const gitlab = fakeGitLab({ projects: [frontend], files });
    const catalog = await loadCatalog(store);
    expect((await scanProjectManifests({ gitlab, store }, frontend, "acme", { catalog })).outcome).toBe("scanned");
    const before = gitlab.calls;
    expect((await scanProjectManifests({ gitlab, store }, frontend, "acme", { catalog })).outcome).toBe("unchanged");
    expect(gitlab.calls - before).toBe(1);
    expect((await scanProjectManifests({ gitlab, store }, frontend, "acme", { catalog, force: true })).outcome).toBe("scanned");
  });
});

describe("dependency overview visibility (§2.5.9 rule A)", () => {
  it("shows public / internal projects and the viewer's own private ones, and counts the rest", async () => {
    const store = new InMemoryStore();
    const gitlab = fakeGitLab({
      projects: [project(10, "acme/be/account"), project(20, "acme/fe/a"), project(21, "acme/fe/b", { visibility: "private" }), project(22, "acme/fe/c", { visibility: "internal", repository_access_level: "private" })],
      files: {
        10: { "api/go.mod": "module account.acme.io/api\n", "go.mod": "module x\nreplace account.acme.io/api => ./api\n", "api/sdk/package.json": JSON.stringify({ name: "@acme-proto/account" }) },
        20: { "package.json": JSON.stringify({ dependencies: { "@acme-proto/account": "1" } }) },
        21: { "package.json": JSON.stringify({ dependencies: { "@acme-proto/account": "1" } }) },
        22: { "package.json": JSON.stringify({ dependencies: { "@acme-proto/account": "1" } }) },
      },
    });
    await runScopedSweep({ gitlab, store, gitlabHost: "gitlab.example.com" }, [20, 21, 22]);
    const outsider = await dependencyOverview(store, 10, { all: false, memberIds: new Set() });
    expect(outsider.downstream.map((row) => row.path)).toEqual(["acme/fe/a"]);
    // The provider was reached as upstream: not integrated, so no on-demand scan.
    expect(outsider.scan).toMatchObject({ integrated: false, projects: 4 });
    expect(outsider.hiddenDownstream).toBe(2);
    // The consumer's own view hides a provider it may not read, id included.
    const privateConsumerView = await dependencyOverview(store, 21, { all: false, memberIds: new Set([21]) });
    expect(privateConsumerView.upstream.every((row) => row.providerPath !== null || row.dependency.providerProjectId === null)).toBe(true);
    expect(outsider.published.find((pkg) => pkg.packageName === "@acme-proto/account")?.consumers).toBe(3);
    const member = await dependencyOverview(store, 10, { all: false, memberIds: new Set([21]) });
    expect(member.downstream.map((row) => row.path)).toEqual(["acme/fe/a", "acme/fe/b"]);
    expect((await dependencyOverview(store, 10, { all: true, memberIds: new Set() })).hiddenDownstream).toBe(0);
    expect(viewerCanRead({ projectId: 1, visibility: "public", repositoryAccess: "private" }, { all: false, memberIds: new Set() })).toBe(false);
    // A GitLab external user reads internal projects only as a member.
    const external = await dependencyOverview(store, 10, { all: false, memberIds: new Set(), external: true });
    expect(external.downstream).toEqual([]);
    expect(external.hiddenDownstream).toBe(3);
  });
});

describe("upstream location helpers (§2.7.2)", () => {
  it("maps a module path on this GitLab to project paths, longest first", () => {
    expect(gitlabProjectPaths("gitlab.example.com/acme/be/account-api/v2", "gitlab.example.com")).toEqual(["acme/be/account-api", "acme/be"]);
    expect(gitlabProjectPaths("gitlab.example.com/acme/kolm-go-client.git", "gitlab.example.com")).toEqual(["acme/kolm-go-client"]);
    expect(gitlabProjectPaths("account.acme.io/api", "gitlab.example.com")).toBeUndefined();
    expect(gitlabProjectPaths("gitlab.example.com/acme/x", undefined)).toBeUndefined();
  });

  it("searches only scoped npm names and Go paths on this GitLab", () => {
    expect(searchWordOf({ ecosystem: "npm", name: "@acme-proto/account" }, "gitlab.example.com")).toBe("account");
    expect(searchWordOf({ ecosystem: "npm", name: "lodash" }, "gitlab.example.com")).toBeUndefined();
    expect(searchWordOf({ ecosystem: "go", name: "account.acme.io/api" }, "gitlab.example.com")).toBeUndefined();
    expect(searchWordOf({ ecosystem: "go", name: "x.io/api", replaceTarget: "gitlab.example.com/acme/x-api" }, "gitlab.example.com")).toBe("x-api");
  });

  it("ranks exact and -api names first, then hyphenated names with a scope word", () => {
    const p = (id: number, path: string) => ({ id, path_with_namespace: path });
    const ranked = rankSearchCandidates("chart", ["acme", "ui"], [p(1, "g/fe/chart-demo"), p(2, "g/fe/acme-chart"), p(3, "g/fe/barchart"), p(4, "g/fe/chart"), p(5, "g/fe/other")]);
    expect(ranked.map((project) => project.id)).toEqual([4, 2, 1, 3]);
  });

  it("resolves through the stored catalog, mirrors included, and keeps replace targets to locate", () => {
    const catalog = [
      { ecosystem: "npm" as const, packageName: "@acme-proto/account", projectId: 11, sourceProjectId: 10, primary: true },
      { ecosystem: "go" as const, packageName: "account.acme.io/api", projectId: 10, sourceProjectId: null, primary: true },
    ];
    const raw = (ecosystem: "npm" | "go", name: string, replaceTarget?: string) => ({ ecosystem, name, spec: "1", manifestPath: "x", depKind: "dependencies" as const, ...(replaceTarget ? { replaceTarget } : {}) });
    const result = catalogProviders(20, [raw("npm", "@acme-proto/account"), raw("npm", "@acme/ui"), raw("go", "account.acme.io/api", "gitlab.example.com/acme/be/account-api")], catalog, new Map());
    expect([...result.providers].sort()).toEqual([10, 11]);
    expect(result.unresolved.map((dep) => dep.name)).toEqual(["@acme/ui", "account.acme.io/api"]);
  });
});

describe("依赖画像 page data (§2.7.5, §2.7.6)", () => {
  async function seeded() {
    const store = new InMemoryStore();
    const files: Record<number, Record<string, string>> = {
      10: { "go.mod": "module x\nreplace account.acme.io/api => ./api\n", "api/go.mod": "module account.acme.io/api\n", "api/sdk/package.json": JSON.stringify({ name: "@acme-proto/account" }) },
      20: { "package.json": JSON.stringify({ dependencies: { "@acme-proto/account": "1.0.0" } }) },
      21: { "package.json": JSON.stringify({ dependencies: { "@acme-proto/account": "2.0.0" } }) },
    };
    const gitlab = fakeGitLab({ projects: [project(10, "acme/be/account"), project(20, "acme/fe/a"), project(21, "acme/fe/secret", { visibility: "private" })], files });
    await runScopedSweep({ gitlab, store, gitlabHost: "gitlab.example.com" }, [10, 20, 21]);
    // Integrated = projects with tasks of their own.
    for (const [id, path] of [[10, "acme/be/account"], [20, "acme/fe/a"], [21, "acme/fe/secret"]] as const) {
      await store.createTask({ trigger: "SLASH_REVIEW", project: { id, pathWithNamespace: path }, agent: "codex", payload: {} });
    }
    return store;
  }

  it("lists only the viewer's own projects, counting edges to projects they cannot read", async () => {
    const store = await seeded();
    const view = await integratedProjectsView(store, { all: false, memberIds: new Set([10, 20]) });
    expect(view.projects.map((row) => row.path)).toEqual(["acme/be/account", "acme/fe/a"]);
    expect(view.projects.find((row) => row.projectId === 10)).toMatchObject({ downstream: 2, downstreamHidden: 1, languages: ["Go", "TS"] });
    expect(view.upstream).toEqual([]);
    const admin = await integratedProjectsView(store, { all: true, memberIds: new Set() });
    expect(admin.projects).toHaveLength(3);
    expect(admin.scope).toMatchObject({ integrated: 3, upstream: 0 });
  });

  it("shows an edge to an unreadable project as a placeholder without its identity or manifest", async () => {
    const store = await seeded();
    const detail = (await integratedProjectDetail(store, 10, { all: false, memberIds: new Set([10]) }))!;
    expect(detail.downstream).toHaveLength(2);
    const [named, hidden] = detail.downstream;
    expect(named).toMatchObject({ project: { path: "acme/fe/a", integrated: true, listed: false }, packages: [{ packageName: "@acme-proto/account", versionSpec: "1.0.0" }] });
    expect(hidden!.project).toBeNull();
    expect(hidden!.packages).toEqual([{ ecosystem: "npm", packageName: "@acme-proto/account", references: null }]);
    expect(JSON.stringify(hidden)).not.toContain("secret");
    // The private consumer's own view names its provider (internal: readable by every signed-in user).
    const own = (await integratedProjectDetail(store, 21, { all: false, memberIds: new Set([21]) }))!;
    expect(own.upstream[0]!.project).toMatchObject({ path: "acme/be/account" });
    expect(await integratedProjectDetail(store, 99, { all: true, memberIds: new Set() })).toBeUndefined();
  });
});

describe("dependency scan tasks", () => {
  it("files one sweep a day even after it finished, and parses its payload", async () => {
    const store = new InMemoryStore();
    const enqueued: string[] = [];
    const deps = { store, tasks: taskEnqueuePort({ store, enqueue: async (id: string) => void enqueued.push(id) }), defaultAgent: "codex" as const };
    const input = { project: { id: 1, pathWithNamespace: "acme/x" }, payload: { kind: "manifest-sweep" as const }, now: new Date(2026, 10, 18, 3, 5) };
    const first = await enqueueDependencyScan(deps, input);
    expect(first.created).toBe(true);
    await store.updateTask(first.task.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
    expect((await enqueueDependencyScan(deps, { ...input, now: new Date(2026, 10, 18, 9) })).created).toBe(false);
    expect((await enqueueDependencyScan(deps, { ...input, now: new Date(2026, 10, 19, 3, 5) })).created).toBe(true);
    expect(enqueued).toHaveLength(2);
    // Filed under another project the same day (the first one archived, the bot removed): still the day's one sweep.
    expect((await enqueueDependencyScan(deps, { ...input, project: { id: 2, pathWithNamespace: "acme/y" }, now: new Date(2026, 10, 19, 9) })).created).toBe(false);
    expect(dependencyScanTaskPayload(first.task.payload)).toEqual({ kind: "manifest-sweep" });
    expect(dependencyScanTaskPayload({ profileDependencyScan: { kind: "other" } })).toBeUndefined();
    expect(isDependencySweepTask(first.task)).toBe(true);
    expect(isDependencySweepTask({ trigger: "PROFILE_DEPENDENCY_SCAN", payload: { profileDependencyScan: { kind: "manifest" } } })).toBe(false);
  });

  it("files a single-project scan again at once after it failed, not while it runs", async () => {
    const store = new InMemoryStore();
    const deps = { store, tasks: taskEnqueuePort({ store, enqueue: async () => undefined }), defaultAgent: "codex" as const };
    const input = { project: { id: 1, pathWithNamespace: "acme/x" }, payload: { kind: "manifest" as const }, now: new Date(2026, 10, 18, 3, 5) };
    const first = await enqueueDependencyScan(deps, input);
    expect((await enqueueDependencyScan(deps, input)).created).toBe(false);
    await store.updateTask(first.task.id, { status: "FAILED", completedAt: new Date().toISOString() });
    const again = await enqueueDependencyScan(deps, input);
    expect(again.created).toBe(true);
    expect(again.task.id).not.toBe(first.task.id);
  });

  it("queues symbol scans for changed manifest revisions on the same day", async () => {
    const store = new InMemoryStore();
    const enqueue = vi.fn(async (_id: string) => undefined);
    const deps = { store, tasks: taskEnqueuePort({ store, enqueue }), defaultAgent: "codex" as const };
    const input = { project: { id: 1, pathWithNamespace: "acme/x" }, payload: { kind: "symbols" as const }, now: new Date(2026, 10, 18, 3, 5) };
    const legacy = await enqueueDependencyScan(deps, input);
    await store.updateTask(legacy.task.id, { status: "COMPLETED" });

    const first = { ...input, symbolManifestSha: "a".repeat(40) };
    const scan = await enqueueDependencyScan(deps, first);
    expect(scan).toMatchObject({ created: true });
    await store.updateTask(scan.task.id, { status: "COMPLETED" });
    expect(await enqueueDependencyScan(deps, first)).toMatchObject({ created: false, task: { id: scan.task.id } });

    const moved = await enqueueDependencyScan(deps, { ...first, symbolManifestSha: "b".repeat(40) });
    expect(moved.created).toBe(true);
    expect(enqueue.mock.calls.map(([id]) => id)).toEqual([legacy.task.id, scan.task.id, moved.task.id]);
  });

  it("spaces requests by the configured rate across every caller", async () => {
    let clock = 0;
    const waits: number[] = [];
    const acquire = createRateLimiter(5, () => clock, async (ms: number) => { waits.push(ms); clock += ms; });
    await acquire();
    await acquire();
    await acquire();
    expect(waits).toEqual([200, 200]);
  });
});

describe("symbol scan (§2.5.3)", () => {
  const index = (files: Record<string, Array<{ spec: string; name: string; line: number }>>) => ({
    data: { version: 9, files: Object.fromEntries(Object.entries(files).map(([file, refs]) => [file, { hash: "h", symbols: [], edges: [], externalRefs: refs }])) },
  });

  it("splits a specifier into package and entry", () => {
    expect(splitSpec("@acme/ui")).toEqual({ packageName: "@acme/ui", entry: "." });
    expect(splitSpec("@acme-proto/account/v1/user.pb")).toEqual({ packageName: "@acme-proto/account", entry: "./v1/user.pb" });
    expect(splitSpec("lodash/get")).toEqual({ packageName: "lodash", entry: "./get" });
  });

  it("counts internal package exports per entry, keeps 20 samples, ignores external packages", () => {
    const refs = Array.from({ length: 25 }, (_, i) => ({ spec: "@acme/ui/button", name: "default", line: i + 1 }));
    const rows = symbolUsageFromIndex(index({
      "src/a.vue": refs,
      "src/b.ts": [
        { spec: "@acme/ui/modal", name: "default", line: 3 },
        { spec: "@acme-proto/account/v1/user.pb", name: "ListUsersRequest.pageSize", line: 4 },
        { spec: "vue", name: "ref", line: 1 },
      ],
    }) as never, {
      consumerProjectId: 20,
      dependencies: [
        { ecosystem: "npm", packageName: "@acme/ui" },
        { ecosystem: "npm", packageName: "@acme-proto/account" },
      ],
      sha: "s",
      scannedAt: "2026-11-18T00:00:00.000Z",
    });
    expect(rows.map((row) => [row.packageName, row.entry, row.exportName, row.count, row.samples.length, row.precision])).toEqual([
      ["@acme/ui", "./button", "default", 25, 20, "symbol"],
      ["@acme/ui", "./modal", "default", 1, 1, "symbol"],
      ["@acme-proto/account", "./v1/user.pb", "ListUsersRequest.pageSize", 1, 1, "field"],
    ]);
  });

  it("uses a validated native mixed index and keeps prior TS usage when the next index transfer fails", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "substrate-mixed-index-"));
    const store = new InMemoryStore();
    const project = { id: 31, pathWithNamespace: "acme/mixed", defaultBranch: "main" };
    const sha = "a".repeat(40);
    const next = "b".repeat(40);
    const goPackage = "acme.example/api";
    await store.replaceProjectManifest(project.id, {
      scan: {
        projectId: project.id, pathWithNamespace: project.pathWithNamespace, scopeGroup: "acme", visibility: "internal",
        repositoryAccess: "enabled", forkedFromId: null, defaultBranch: "main", manifestStatus: "ok", manifestSha: sha,
        manifestScannedAt: null, rawDeps: [], resolvedCatalogVersion: null, symbolStatus: null, symbolSha: null,
        symbolScannedAt: null, lastError: null,
      },
      apiRoots: [], packages: [],
      dependencies: [
        { consumerProjectId: project.id, ecosystem: "npm", packageName: "@acme/ui", providerProjectId: 1,
          versionSpec: "^4", manifestPath: "package.json", depKind: "dependencies", scannedSha: sha,
          scannedAt: "2026-12-11T00:00:00.000Z" },
        { consumerProjectId: project.id, ecosystem: "go", packageName: goPackage, providerProjectId: 2,
          versionSpec: "v1", manifestPath: "go.mod", depKind: "require", scannedSha: sha, scannedAt: "2026-12-11T00:00:00.000Z" },
      ],
    });
    const task = await store.createTask({
      trigger: "PROFILE_DEPENDENCY_SCAN", project, agent: "codex", payload: { profileDependencyScan: { kind: "symbols" } },
    });
    const claim = { taskId: task.id, runOwner: "native-index-owner" };
    await store.updateTask(task.id, { status: "RUNNING", runOwner: claim.runOwner, runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const prepareCheckout = vi.fn();
    const exportTree = vi.fn();
    const runOnce = vi.fn();
    const go = { "client.go": [{ spec: goPackage + "/v1", name: "List", line: 7 }] };
    const nativeScan = vi.fn()
      .mockResolvedValueOnce({ files: go, index: gzipSync(JSON.stringify(index({ "a.ts": [{ spec: "@acme/ui", name: "Button", line: 3 }] }).data)) })
      .mockResolvedValueOnce({ files: go, index: Buffer.from("invalid gzip") });
    const resolveHead = vi.fn().mockResolvedValueOnce(sha).mockResolvedValueOnce(next);
    try {
      const deps = profileSymbolScanDeps({
        store, config: { reviewViewHover: defaultReviewViewHoverConfig(root) }, prepareCheckout, exportTree, log: () => {},
      }, {
        containers: { runOnce, cancellable: vi.fn(), startSession: vi.fn(), sweepSessions: vi.fn(), runnerImage: () => "fixture:runner" },
        storage: { dataRoot: (name: string) => path.join(root, name) } as ModulePorts["storage"],
      })!;
      deps.projectNativeIndexScan = () => ({ claim, scan: nativeScan, resolveHead });
      await expect(scanConsumerSymbols(deps, project)).resolves.toEqual({ status: "ok", usages: 2, reused: false });
      await expect(scanConsumerSymbols(deps, project)).resolves.toEqual({ status: "ok", usages: 2, reused: false });
      expect(nativeScan.mock.calls).toEqual([[sha, [goPackage], "mixed"], [next, [goPackage], "mixed"]]);
      expect(await deps.codeIndex.has(project.id, sha)).toBe(true);
      expect(await deps.codeIndex.has(project.id, next)).toBe(false);
      expect(await store.listDependencySymbolUsage({ consumerProjectId: project.id })).toEqual(expect.arrayContaining([
        expect.objectContaining({ language: "ts", exportName: "Button", scannedSha: sha }),
        expect.objectContaining({ language: "go", exportName: "List", scannedSha: next }),
      ]));
      expect((await store.getDependencyScanProject(project.id))?.symbolSha).toBe("");
      expect(prepareCheckout).not.toHaveBeenCalled();
      expect(runOnce).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("publishes a complete AX TypeScript-only index for one fixed SHA and keeps it after an invalid transfer", async () => {
    const store = new InMemoryStore();
    const project = { id: 27, pathWithNamespace: "acme/frontend", defaultBranch: "main" };
    await store.replaceProjectManifest(project.id, {
      scan: {
        projectId: project.id, pathWithNamespace: project.pathWithNamespace, scopeGroup: "acme", visibility: "internal",
        repositoryAccess: "enabled", forkedFromId: null, defaultBranch: "main", manifestStatus: "ok", manifestSha: "manifest",
        manifestScannedAt: null, rawDeps: [], resolvedCatalogVersion: null, symbolStatus: null, symbolSha: null,
        symbolScannedAt: null, lastError: null,
      },
      apiRoots: [], packages: [],
      dependencies: [{ consumerProjectId: project.id, ecosystem: "npm", packageName: "@acme/ui", providerProjectId: 1,
        versionSpec: "^4", manifestPath: "package.json", depKind: "dependencies", scannedSha: "manifest",
        scannedAt: "2026-11-18T00:00:00.000Z" }],
    });
    const head = "a".repeat(40);
    const advanced = "b".repeat(40);
    const getBranchHeadSha = vi.fn().mockResolvedValueOnce(head).mockResolvedValueOnce(advanced);
    const prepareCheckout = vi.fn();
    const exportTree = vi.fn();
    const runOnce = vi.fn();
    const completed = gzipSync(JSON.stringify(index({ "a.ts": [{ spec: "@acme/ui", name: "Button", line: 3 }] }).data));
    const response = (bytes: Buffer) => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "",
      files: new Map([["index.json.gz", bytes]]) });
    const scopedAxRun = vi.fn().mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response(completed.subarray(0, 16)));
    const root = await mkdtemp(path.join(os.tmpdir(), "ax-typescript-project-"));
    try {
      const deps = profileSymbolScanDeps({
        store, config: { reviewViewHover: defaultReviewViewHoverConfig(root) }, prepareCheckout, exportTree, log: () => {},
      }, {
        containers: { runOnce, scopedAxRun, canRunScopedAxTool: candidate => candidate.id === project.id,
          cancellable: vi.fn(), startSession: vi.fn(), sweepSessions: vi.fn(), runnerImage: () => "fixture:runner" },
        storage: { dataRoot: (name: string) => path.join(root, name) } as ModulePorts["storage"],
      }, { getBranchHeadSha })!;
      expect(await scanConsumerSymbols(deps, project)).toEqual({ status: "ok", usages: 1, reused: false });
      expect(scopedAxRun.mock.calls[0]?.[0]).toMatchObject({ project: { id: project.id, pathWithNamespace: project.pathWithNamespace },
        commit: head, checkout: { kind: "project" }, outputFiles: ["index.json.gz"] });
      expect(await scanConsumerSymbols(deps, project)).toMatchObject({ status: "failed" });
      expect(scopedAxRun.mock.calls[1]?.[0]).toMatchObject({ commit: advanced });
      expect(getBranchHeadSha.mock.calls).toEqual([[project.id, "main"], [project.id, "main"]]);
      expect(prepareCheckout).not.toHaveBeenCalled();
      expect(exportTree).not.toHaveBeenCalled();
      expect(runOnce).not.toHaveBeenCalled();
      expect(await deps.codeIndex.has(project.id, head)).toBe(true);
      expect(await deps.codeIndex.has(project.id, advanced)).toBe(false);
      expect(await store.listDependencySymbolUsage({ packageName: "@acme/ui" }))
        .toEqual([expect.objectContaining({ exportName: "Button", scannedSha: head })]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("publishes mixed AX results independently and requires one scoped run per SHA", async () => {
    const store = new InMemoryStore();
    const project = { id: 28, pathWithNamespace: "acme/mixed", defaultBranch: "main" };
    const inputDate = "2026-11-18T00:00:00.000Z";
    await store.replaceProjectManifest(project.id, {
      scan: {
        projectId: project.id, pathWithNamespace: project.pathWithNamespace, scopeGroup: "acme", visibility: "internal",
        repositoryAccess: "enabled", forkedFromId: null, defaultBranch: "main", manifestStatus: "ok", manifestSha: "manifest",
        manifestScannedAt: null, rawDeps: [], resolvedCatalogVersion: null, symbolStatus: null, symbolSha: null,
        symbolScannedAt: null, lastError: null,
      },
      apiRoots: [], packages: [],
      dependencies: [
        { consumerProjectId: project.id, ecosystem: "npm", packageName: "@acme/ui", providerProjectId: 1, versionSpec: "^4",
          manifestPath: "package.json", depKind: "dependencies", scannedSha: "manifest", scannedAt: inputDate },
        { consumerProjectId: project.id, ecosystem: "go", packageName: "acme.test/module", providerProjectId: 2, versionSpec: "v1.0.0",
          manifestPath: "go.mod", depKind: "require", scannedSha: "manifest", scannedAt: inputDate },
      ],
    });
    const [first, second, third, fourth] = ["a", "b", "c", "d"].map(ch => ch.repeat(40));
    const getBranchHeadSha = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
      .mockResolvedValueOnce(third).mockResolvedValueOnce(fourth);
    const runOnce = vi.fn();
    const prepareCheckout = vi.fn();
    const exportTree = vi.fn();
    const response = (go?: string, ts?: string) => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "",
      files: new Map([
        ["mixed-result.json", Buffer.from(JSON.stringify({ go: go ? "ready" : "failed", typescript: ts ? "ready" : "failed" }))],
        ["go-refs.json", Buffer.from(go ? JSON.stringify({ files: { "app.go": [{ spec: "acme.test/module", name: go, line: 2 }] } }) : "")],
        ["index.json.gz", ts ? gzipSync(JSON.stringify(index({ "a.ts": [{ spec: "@acme/ui", name: ts, line: 3 }] }).data)) : Buffer.alloc(0)],
      ]),
    });
    const scopedAxRun = vi.fn().mockResolvedValueOnce(response("FirstGo", "FirstTs"))
      .mockResolvedValueOnce(response(undefined, "SecondTs")).mockResolvedValueOnce(response("ThirdGo"))
      .mockResolvedValueOnce({ ...response("UnconfirmedGo", "UnconfirmedTs"), timedOut: true });
    const root = await mkdtemp(path.join(os.tmpdir(), "ax-mixed-project-"));
    try {
      const deps = profileSymbolScanDeps({
        store, config: { reviewViewHover: defaultReviewViewHoverConfig(root) }, prepareCheckout, exportTree, log: () => {},
      }, {
        containers: { runOnce, scopedAxRun, canRunScopedAxTool: candidate => candidate.id === project.id,
          cancellable: vi.fn(), startSession: vi.fn(), sweepSessions: vi.fn(), runnerImage: () => "fixture:runner" },
        storage: { dataRoot: (name: string) => path.join(root, name) } as ModulePorts["storage"],
      }, { getBranchHeadSha })!;
      const saved = async () => (await store.listDependencySymbolUsage({ consumerProjectId: project.id }))
        .map(row => [row.language, row.exportName, row.scannedSha]).sort();
      expect(await scanConsumerSymbols(deps, project)).toMatchObject({ status: "ok", usages: 2 });
      expect(await saved()).toEqual([["go", "FirstGo", first], ["ts", "FirstTs", first]]);
      expect(await store.getDependencyScanProject(project.id)).toMatchObject({ symbolSha: first });
      expect(await scanConsumerSymbols(deps, project)).toMatchObject({ status: "ok", usages: 2 });
      expect(await saved()).toEqual([["go", "FirstGo", first], ["ts", "SecondTs", second]]);
      expect(await store.getDependencyScanProject(project.id)).toMatchObject({ symbolSha: "" });
      expect(await scanConsumerSymbols(deps, project)).toMatchObject({ status: "ok", usages: 2 });
      expect(await saved()).toEqual([["go", "ThirdGo", third], ["ts", "SecondTs", second]]);
      expect(await scanConsumerSymbols(deps, project)).toMatchObject({ status: "failed" });
      expect(await saved()).toEqual([["go", "ThirdGo", third], ["ts", "SecondTs", second]]);
      expect(await deps.codeIndex.has(project.id, fourth!)).toBe(false);
      expect(scopedAxRun.mock.calls.map(([call]) => call.commit)).toEqual([first, second, third, fourth]);
      expect(() => new Script(scopedAxRun.mock.calls[0]![0].command[3])).not.toThrow();
      expect(scopedAxRun.mock.calls[0]?.[0]).toMatchObject({
        project: { id: project.id, pathWithNamespace: project.pathWithNamespace }, checkout: { kind: "project" },
        outputFiles: ["mixed-result.json", "go-refs.json", "index.json.gz"],
      });
      expect(getBranchHeadSha.mock.calls).toEqual(Array.from({ length: 4 }, () => [project.id, "main"]));
      expect(prepareCheckout).not.toHaveBeenCalled();
      expect(exportTree).not.toHaveBeenCalled();
      expect(runOnce).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("builds the index only when the store has none for the head, then replaces the usage rows", async () => {
    const store = new InMemoryStore();
    await store.replaceProjectManifest(20, {
      scan: {
        projectId: 20, pathWithNamespace: "acme/fe/a", scopeGroup: "acme", visibility: "internal", repositoryAccess: "enabled", forkedFromId: null,
        defaultBranch: "main", manifestStatus: "ok", manifestSha: "s1", manifestScannedAt: null, rawDeps: [], resolvedCatalogVersion: null,
        symbolStatus: null, symbolSha: null, symbolScannedAt: null, lastError: null,
      },
      apiRoots: [],
      packages: [],
      dependencies: [{ consumerProjectId: 20, ecosystem: "npm", packageName: "@acme/ui", providerProjectId: 1, versionSpec: "^4", manifestPath: "package.json", depKind: "dependencies", scannedSha: "s1", scannedAt: "2026-11-18T00:00:00.000Z" }],
    });
    const built: string[] = [];
    const stored = new Set<string>();
    const fakeIndex = index({ "src/a.ts": [{ spec: "@acme/ui", name: "Button", line: 2 }] });
    const deps = {
      store,
      codeIndex: {
        has: async (_id: number, sha: string) => stored.has(sha),
        load: async (_id: number, sha: string) => (stored.has(sha) ? fakeIndex : undefined),
      } as never,
      // The review view's store has nothing for this head: the scan builds into its own.
      sharedIndex: { has: async () => false, load: async () => undefined } as never,
      workRoot: path.join(os.tmpdir(), "symbols-scan-test"),
      prepareCheckout: async () => ({ workspacePath: "/ws", headSha: "s2" }),
      exportTree: async () => undefined,
      buildIndex: async (input: { headSha: string }) => {
        built.push(input.headSha);
        stored.add(input.headSha);
        return undefined;
      },
      now: () => new Date("2026-11-18T01:00:00.000Z"),
    };
    expect(await scanConsumerSymbols(deps, { id: 20, pathWithNamespace: "acme/fe/a", defaultBranch: "main" })).toEqual({ status: "ok", usages: 1, reused: false });
    expect(await scanConsumerSymbols(deps, { id: 20, pathWithNamespace: "acme/fe/a", defaultBranch: "main" })).toEqual({ status: "ok", usages: 1, reused: true });
    expect(built).toEqual(["s2"]);
    expect((await store.listDependencySymbolUsage({ packageName: "@acme/ui" })).map((row) => [row.exportName, row.count])).toEqual([["Button", 1]]);
    expect(await store.getDependencyScanProject(20)).toMatchObject({ symbolStatus: "ok", symbolSha: "s2" });
    // An index the review view built for the head is preferred, and nothing is built.
    const shared = index({ "src/b.vue": [{ spec: "@acme/ui", name: "Modal", line: 4 }] });
    const viaShared = await scanConsumerSymbols({ ...deps, prepareCheckout: async () => ({ workspacePath: "/ws", headSha: "s9" }), sharedIndex: { has: async () => true, load: async () => shared } as never }, { id: 20, pathWithNamespace: "acme/fe/a", defaultBranch: "main" });
    expect(viaShared).toEqual({ status: "ok", usages: 1, reused: true });
    expect(built).toEqual(["s2"]);
    // A cancelled task builds and writes nothing.
    expect(await scanConsumerSymbols({ ...deps, prepareCheckout: async () => ({ workspacePath: "/ws", headSha: "s10" }), shouldStop: async () => true }, { id: 20, pathWithNamespace: "acme/fe/a", defaultBranch: "main" })).toEqual({ status: "skipped", reason: "任务已取消，未写入统计" });
    expect(built).toEqual(["s2"]);

    // A consumer due again only once its branch moved and a day passed, or when its dependencies changed.
    await store.updateDependencyScanProject(20, { manifestSha: "s3" });
    expect(await dueSymbolScans(store, { dependencyChanged: [], now: new Date("2026-11-18T12:00:00.000Z"), limit: 30 })).toEqual([]);
    expect(await dueSymbolScans(store, { dependencyChanged: [], now: new Date("2026-11-19T02:00:00.000Z"), limit: 30 })).toEqual([20]);
    expect(await dueSymbolScans(store, { dependencyChanged: [20], now: new Date("2026-11-18T12:00:00.000Z"), limit: 30 })).toEqual([20]);
    expect(await dueSymbolScans(store, { dependencyChanged: [20], now: new Date("2026-11-18T12:00:00.000Z"), limit: 0 })).toEqual([]);
  });
});

describe("Go consumer references (§2.6.6)", () => {
  it("maps goindex refs onto internal modules: packages as entries, Type.Field as fields, client methods as RPCs", () => {
    const rows = goUsageFromRefs({
      "internal/owner/resolve.go": [
        { spec: "account.io/api/user/v1", name: "UsersClient.GetUser", line: 14 },
        { spec: "account.io/api/user/v1", name: "GetUserRequest.Id", line: 14 },
        { spec: "account.io/api/user/v1", name: "User", line: 12 },
        { spec: "other.example/lib", name: "X", line: 15 },
      ],
      "cmd/main.go": [{ spec: "account.io/api/user/v1", name: "User", line: 3 }],
    }, { consumerProjectId: 30, modules: ["account.io/api"], sha: "s", scannedAt: "2026-11-18T00:00:00.000Z" });
    expect(rows.map((row) => [row.language, row.packageName, row.entry, row.exportName, row.precision, row.count, row.samples[0]?.path])).toEqual([
      ["go", "account.io/api", "./user/v1", "User", "symbol", 2, "cmd/main.go"],
      ["go", "account.io/api", "./user/v1", "UsersClient.GetUser", "symbol", 1, "internal/owner/resolve.go"],
      ["go", "account.io/api", "./user/v1", "GetUserRequest.Id", "field", 1, "internal/owner/resolve.go"],
    ]);
  });

  it("scans a Go-only consumer through goRefs, without building a code index", async () => {
    const store = new InMemoryStore();
    await store.replaceProjectManifest(30, {
      scan: {
        projectId: 30, pathWithNamespace: "acme/be/billing", scopeGroup: "acme", visibility: "internal", repositoryAccess: "enabled", forkedFromId: null,
        defaultBranch: "main", manifestStatus: "ok", manifestSha: "m", manifestScannedAt: null, rawDeps: [], resolvedCatalogVersion: null,
        symbolStatus: null, symbolSha: null, symbolScannedAt: null, lastError: null,
      },
      apiRoots: [],
      packages: [],
      dependencies: [{ consumerProjectId: 30, ecosystem: "go", packageName: "account.io/api", providerProjectId: 10, versionSpec: "v0.51.0", manifestPath: "go.mod", depKind: "require", scannedSha: "m", scannedAt: "2026-11-18T00:00:00.000Z" }],
    });
    const built: string[] = [];
    const outcome = await scanConsumerSymbols({
      store,
      codeIndex: { has: async () => false, load: async () => undefined } as never,
      workRoot: path.join(os.tmpdir(), "go-refs-test"),
      prepareCheckout: async () => ({ workspacePath: "/ws", headSha: "g1" }),
      exportTree: async () => undefined,
      buildIndex: async (input: { headSha: string }) => { built.push(input.headSha); return undefined; },
      goRefs: async ({ modules }) => ({ files: { "a.go": [{ spec: `${modules[0]}/user/v1`, name: "UsersClient.ListUsers", line: 4 }] } }),
    }, { id: 30, pathWithNamespace: "acme/be/billing", defaultBranch: "main" });
    expect(outcome).toEqual({ status: "ok", usages: 1, reused: false });
    expect(built).toEqual([]);
    expect((await store.listDependencySymbolUsage({ packageName: "account.io/api" })).map((row) => row.exportName)).toEqual(["UsersClient.ListUsers"]);

    const head = "a".repeat(40);
    const getBranchHeadSha = vi.fn().mockResolvedValueOnce(head).mockResolvedValue("b".repeat(40));
    const prepareCheckout = vi.fn();
    const exportTree = vi.fn();
    const runOnce = vi.fn();
    const scopedAxRun = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", timedOut: false,
      stdout: JSON.stringify({ files: { "b.go": [{ spec: "account.io/api", name: "PinnedExport", line: 3 }] } }) });
    const root = path.join(os.tmpdir(), "go-project-refs-test");
    const ax = profileSymbolScanDeps({
      store, config: { reviewViewHover: defaultReviewViewHoverConfig(root) }, prepareCheckout, exportTree, log: () => {},
    }, {
      containers: { runOnce, scopedAxRun, canRunScopedAxTool: project => project.id === 30,
        cancellable: vi.fn(), startSession: vi.fn(), sweepSessions: vi.fn(), runnerImage: () => "fixture:runner" },
      storage: { dataRoot: (name: string) => path.join(root, name) } as ModulePorts["storage"],
    }, { getBranchHeadSha });
    expect(ax).toBeDefined();
    expect(await scanConsumerSymbols(ax!, { id: 30, pathWithNamespace: "acme/be/billing", defaultBranch: "main" }))
      .toEqual({ status: "ok", usages: 1, reused: false });
    expect(getBranchHeadSha.mock.calls).toEqual([[30, "main"]]);
    expect(scopedAxRun).toHaveBeenCalledTimes(1);
    expect(scopedAxRun).toHaveBeenCalledWith(expect.objectContaining({
      project: { id: 30, pathWithNamespace: "acme/be/billing" }, commit: head, checkout: { kind: "project" },
    }));
    expect(prepareCheckout).not.toHaveBeenCalled();
    expect(exportTree).not.toHaveBeenCalled();
    expect(runOnce).not.toHaveBeenCalled();
    expect(await store.listDependencySymbolUsage({ packageName: "account.io/api" }))
      .toEqual([expect.objectContaining({ exportName: "PinnedExport", scannedSha: head })]);
  });
});
