import { describe, expect, it } from "vitest";

import type { TaskStore } from "../../apps/server/src/store.ts";

/**
 * The project dependency tables (project profile phase 3) of a TaskStore
 * implementation. Mounted for InMemoryStore in tests/store-contract.test.ts
 * and for PrismaTaskStore on PostgreSQL in tests/prisma-store.integration.test.ts.
 * Moved verbatim from the `describe.each` in tests/prisma-store.test.ts
 * (consolidation plan 1.4, batch F2).
 */
export function defineDependencyStoreContract({
  name,
  createStore,
  describeFn = describe,
}: {
  name: string;
  createStore: () => TaskStore | Promise<TaskStore>;
  describeFn?: typeof describe | typeof describe.skip;
}): void {
  describeFn(`${name} project dependency tables (profile phase 3)`, () => {
    const scannedAt = "2026-11-18T03:00:00.000Z";
    const scan = (projectId: number, path: string) => ({
      projectId,
      pathWithNamespace: path,
      scopeGroup: "acme",
      visibility: "internal" as const,
      repositoryAccess: "enabled" as const,
      forkedFromId: null,
      defaultBranch: "main",
      manifestStatus: "ok" as const,
      manifestSha: "a".repeat(40),
      manifestScannedAt: scannedAt,
      rawDeps: [{ ecosystem: "npm" as const, name: "@acme/ui", spec: "^4.0.0", manifestPath: "package.json", depKind: "dependencies" as const }],
      resolvedCatalogVersion: "v1",
      symbolStatus: null,
      symbolSha: null,
      symbolScannedAt: null,
      lastError: null,
    });

    it("replaces a project's packages, dependencies and API roots in one call", async () => {
      const store = await createStore();
      await store.replaceProjectManifest(10, {
        scan: scan(10, "acme/be/account"),
        apiRoots: [{ projectId: 10, rootPath: "api", kind: "proto", goModule: "account.acme.io/api", npmPackages: ["@acme-proto/account"], mirrorProjectIds: [], scannedSha: "a".repeat(40), scannedAt }],
        packages: [
          { projectId: 10, ecosystem: "go", packageName: "account.acme.io/api", manifestPath: "api/go.mod", private: false, primary: true, role: "source", sourceProjectId: null, version: null, scannedSha: "a".repeat(40), scannedAt, apiRootPath: "api" },
          { projectId: 10, ecosystem: "npm", packageName: "@acme-proto/account", manifestPath: "api/sdk/ts/package.json", private: false, primary: true, role: "source", sourceProjectId: null, version: "0.1.0", scannedSha: "a".repeat(40), scannedAt },
        ],
        dependencies: [
          { consumerProjectId: 10, ecosystem: "go", packageName: "iam.acme.io/api", providerProjectId: 20, versionSpec: "v0.4.0", manifestPath: "go.mod", depKind: "require", scannedSha: "a".repeat(40), scannedAt },
        ],
      });
      const roots = await store.listApiSchemaRoots({ projectId: 10 });
      expect(roots).toHaveLength(1);
      expect(roots[0]).toMatchObject({ rootPath: "api", npmPackages: ["@acme-proto/account"], mirrorProjectIds: [] });
      const packages = await store.listProjectPackages({ projectId: 10 });
      expect(packages.map((pkg) => [pkg.ecosystem, pkg.packageName, pkg.apiSchemaRootId === roots[0]!.id])).toEqual([
        ["go", "account.acme.io/api", true],
        ["npm", "@acme-proto/account", false],
      ]);
      expect((await store.listProjectDependencies({ providerProjectId: 20 })).map((dep) => dep.consumerProjectId)).toEqual([10]);
      expect(await store.getDependencyScanProject(10)).toMatchObject({ manifestStatus: "ok", rawDeps: [{ name: "@acme/ui" }], resolvedCatalogVersion: "v1" });

      // A second scan replaces everything the first one wrote.
      await store.replaceProjectManifest(10, { scan: { ...scan(10, "acme/be/account"), rawDeps: null }, apiRoots: [], packages: [], dependencies: [] });
      expect(await store.listApiSchemaRoots({ projectId: 10 })).toEqual([]);
      expect(await store.listProjectPackages({ projectId: 10 })).toEqual([]);
      expect(await store.listProjectDependencies({ consumerProjectId: 10 })).toEqual([]);
      expect((await store.getDependencyScanProject(10))?.rawDeps).toBeNull();
    });

    it("re-resolves dependencies without touching packages, and flips package flags", async () => {
      const store = await createStore();
      await store.replaceProjectManifest(30, {
        scan: scan(30, "acme/fe/account-ui"),
        apiRoots: [],
        packages: [{ projectId: 30, ecosystem: "npm", packageName: "account-ui", manifestPath: "package.json", private: true, primary: true, role: "source", sourceProjectId: null, version: null, scannedSha: "b".repeat(40), scannedAt }],
        dependencies: [],
      });
      expect(await store.replaceProjectDependencies(30, [
        { consumerProjectId: 30, ecosystem: "npm", packageName: "@acme/ui", providerProjectId: 40, versionSpec: "^4.0.0", manifestPath: "package.json", depKind: "dependencies", scannedSha: "b".repeat(40), scannedAt },
      ], "v2", "a".repeat(40))).toBe(true);
      // A manifest rewritten since the resolution started wins.
      expect(await store.replaceProjectDependencies(30, [], "v3", "f".repeat(40))).toBe(false);
      expect((await store.getDependencyScanProject(30))?.resolvedCatalogVersion).toBe("v2");
      expect((await store.listProjectDependencies({ consumerProjectId: 30 })).map((dep) => dep.packageName)).toEqual(["@acme/ui"]);
      expect((await store.getDependencyScanProject(30))?.resolvedCatalogVersion).toBe("v2");
      expect(await store.listProjectPackages({ projectId: 30 })).toHaveLength(1);

      expect(await store.updateProjectPackageFlags([
        { projectId: 30, ecosystem: "npm", packageName: "account-ui", primary: false, role: "mirror", sourceProjectId: 10 },
      ])).toBe(1);
      expect(await store.updateProjectPackageFlags([
        { projectId: 30, ecosystem: "npm", packageName: "account-ui", primary: false, role: "mirror", sourceProjectId: 10 },
      ])).toBe(0);
      expect((await store.listProjectPackages({ projectId: 30 }))[0]).toMatchObject({ primary: false, role: "mirror", sourceProjectId: 10 });
    });

    it("replaces a consumer's symbol usage and records the symbol scan", async () => {
      const store = await createStore();
      await store.upsertDependencyScanProject(scan(60, "acme/fe/x"));
      const row = {
        consumerProjectId: 60, language: "ts" as const, packageName: "@acme/ui", entry: "./button", exportName: "default",
        schemaRef: null, precision: "symbol" as const, count: 3, samples: [{ path: "src/a.vue", line: 4 }], scannedSha: "c".repeat(40), scannedAt,
      };
      await store.replaceDependencySymbolUsage(60, [row], { symbolStatus: "ok", symbolSha: "c".repeat(40), symbolScannedAt: scannedAt });
      expect(await store.listDependencySymbolUsage({ packageName: "@acme/ui" })).toEqual([row]);
      expect(await store.getDependencyScanProject(60)).toMatchObject({ symbolStatus: "ok", symbolSha: "c".repeat(40), symbolScannedAt: scannedAt });
      await store.updateDependencyScanProject(60, { manifestSha: "d".repeat(40) });
      const replacement = { symbolStatus: "ok" as const, symbolSha: "d".repeat(40), symbolScannedAt: scannedAt };
      expect(await store.replaceDependencySymbolUsage(60, [], replacement, { expectedManifestSha: "a".repeat(40) })).toBe(false);
      expect(await store.listDependencySymbolUsage({ consumerProjectId: 60 })).toEqual([row]);
      expect(await store.getDependencyScanProject(60)).toMatchObject({ symbolSha: "c".repeat(40) });
      expect(await store.replaceDependencySymbolUsage(60, [], replacement, { expectedManifestSha: "d".repeat(40) })).toBe(true);
      expect(await store.listDependencySymbolUsage({ consumerProjectId: 60 })).toEqual([]);
    });

    it("keeps one draft per merged MR and moves notices only from the status they were read in", async () => {
      const store = await createStore();
      const draft = {
        providerProjectId: 10, mergeRequestIid: 512, packageName: "@acme-proto/account", goModule: "account.io/api", exportChangeSetId: "cs1",
        taskId: "t1", version: null, summary: "第一版", items: [{ exportName: "User.email", change: "removed" as const, effect: "deploy" as const }],
        impact: { projects: 2, references: 24 },
      };
      const first = await store.saveChangeNoticeDraft(draft);
      const second = await store.saveChangeNoticeDraft({ ...draft, summary: "重新生成", taskId: "t2" });
      expect(second.id).toBe(first.id);
      expect(second).toMatchObject({ status: "draft", summary: "重新生成", taskId: "t2" });
      expect(await store.updateChangeNotice(first.id, "published", { status: "withdrawn" })).toBeUndefined();
      const published = await store.updateChangeNotice(first.id, "draft", { status: "published", publishedAt: scannedAt, confirmedByUserId: 7 });
      expect(published).toMatchObject({ status: "published", publishedAt: scannedAt, confirmedByUserId: 7 });
      // A new draft of the same MR after publishing is a new row; the published one stays.
      const again = await store.saveChangeNoticeDraft(draft);
      expect(again.id).not.toBe(first.id);
      expect((await store.listChangeNotices({ providerProjectIds: [10], statuses: ["published"] })).map((notice) => notice.id)).toEqual([first.id]);
      expect(await store.listChangeNotices({ providerProjectIds: [11] })).toEqual([]);
      expect(await store.getChangeNotice(again.id)).toMatchObject({ status: "draft", items: draft.items, impact: draft.impact });
    });

    it("keeps scan rows for projects the bot cannot read and updates them in place", async () => {
      const store = await createStore();
      await store.upsertDependencyScanProject({ ...scan(50, "acme/be/secret"), manifestStatus: "no_access", manifestSha: null, rawDeps: null });
      expect((await store.listDependencyScanProjects()).map((row) => [row.projectId, row.manifestStatus])).toEqual([[50, "no_access"]]);
      expect(await store.updateDependencyScanProject(50, { symbolStatus: "queued" })).toMatchObject({ symbolStatus: "queued", manifestStatus: "no_access" });
      expect(await store.updateDependencyScanProject(51, { symbolStatus: "queued" })).toBeUndefined();
      expect(await store.listDependencyScanProjects({ projectIds: [51] })).toEqual([]);
    });
  });
}
