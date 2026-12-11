import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { ChangeNoticeRecord, ExportChangeSetRecord, Task } from "../packages/shared/src/index.ts";
import {
  CHANGE_NOTICE_INPUT_FILE,
  completeChangeNoticeRun,
  enqueueChangeNotice,
  parseChangeNoticeDraft,
  prepareChangeNoticeRun,
} from "../apps/server/src/modules/project-profile/change-notice.ts";
import { bumpsPackage, noticeInUpgrade, selectUpstreamNotices, touchesNotice, upstreamNoticeCandidates, versionChange } from "../apps/server/src/modules/project-profile/upstream-notice.ts";
import { parseNoticePatch } from "../apps/server/src/modules/project-profile/http/project-dependency.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const impact = (projects: number, references: number) => ({
  projects, references, byLanguage: { ts: { projects, references }, go: { projects: 0, references: 0 } }, consumers: Array.from({ length: projects }, (_, i) => 100 + i), goConsumers: [],
});

async function storeWithChangeSet(projects = 2): Promise<InMemoryStore> {
  const store = new InMemoryStore();
  await store.replaceProjectManifest(10, {
    scan: {
      projectId: 10, pathWithNamespace: "acme/be/account", scopeGroup: "acme", visibility: "internal", repositoryAccess: "enabled", forkedFromId: null,
      defaultBranch: "main", manifestStatus: "ok", manifestSha: "m", manifestScannedAt: null, rawDeps: [], resolvedCatalogVersion: null,
      symbolStatus: null, symbolSha: null, symbolScannedAt: null, lastError: null,
    },
    apiRoots: [{ projectId: 10, rootPath: "api", kind: "proto", goModule: "account.io/api", npmPackages: ["@acme-proto/account"], mirrorProjectIds: [], scannedSha: "m", scannedAt: "2026-11-18T00:00:00.000Z" }],
    packages: [],
    dependencies: [],
  });
  const set: Omit<ExportChangeSetRecord, "id" | "computedAt"> = {
    projectId: 10, mergeRequestIid: 512, baseSha: "b", headSha: "h", status: "ready",
    items: [
      { changeId: "api:p1", surface: "proto", packageName: "@acme-proto/account", exportName: "User.email", schemaRef: "field:account.io.api.user.v1.User.email", change: "removed", effect: "deploy", before: "string email = 6", declPath: "api/user.proto", declLine: 20 },
      { changeId: "api:p2", surface: "proto", packageName: "@acme-proto/account", exportName: "Users.Ping", schemaRef: "rpc:account.io.api.user.v1.Users/Ping", change: "removed", effect: "deploy", declPath: "api/user.proto", declLine: 8 },
    ],
    impact: { "api:p1": impact(projects, 24), "api:p2": impact(0, 0) },
  };
  await store.saveExportChangeSet(set);
  return store;
}

const project = { id: 10, pathWithNamespace: "acme/be/account" };

describe("change notice drafts (§2.5.8)", () => {
  it("queues one automatic draft per merged MR with downstream impact, within the monthly limit; manual ones bypass the limit", async () => {
    const store = await storeWithChangeSet();
    const queued: string[] = [];
    const deps = { store, tasks: taskEnqueuePort({ store, enqueue: async (id: string) => void queued.push(id) }), defaultAgent: "codex" as const, monthlyLimit: 1 };
    const now = new Date(2026, 10, 18, 10);
    const first = await enqueueChangeNotice(deps, { project, mergeRequestIid: 512, now });
    expect(first.status).toBe("queued");
    expect((await enqueueChangeNotice(deps, { project, mergeRequestIid: 512, now })).status).toBe("exists");
    // Another MR with impact this month: over the limit of 1.
    await store.saveExportChangeSet({ ...(await store.listExportChangeSets({ projectId: 10 }))[0]!, mergeRequestIid: 513, headSha: "h2" });
    expect(await enqueueChangeNotice(deps, { project, mergeRequestIid: 513, now })).toEqual({ status: "skipped", reason: "monthly_limit" });
    expect((await enqueueChangeNotice(deps, { project, mergeRequestIid: 513, now, manual: {} })).status).toBe("queued");
    // No change set with impact: nothing to write.
    expect(await enqueueChangeNotice(deps, { project, mergeRequestIid: 999, now })).toEqual({ status: "skipped", reason: "no_impact" });
    expect(queued).toHaveLength(2);
  });

  it("writes the input file with impacted changes only, then stores the agent's draft matched to them", async () => {
    const store = await storeWithChangeSet();
    const dir = await mkdtemp(path.join(os.tmpdir(), "notice-"));
    try {
      const task = { id: "t1", project, payload: { changeNotice: { mergeRequestIid: 512, manual: false } } } as unknown as Task;
      const prepared = await prepareChangeNoticeRun(
        { store, gitlab: { getMergeRequest: async () => ({ title: "feat(user)!: 邮箱改为多联系方式", description: "email 改用 contacts" }) }, workspaceRoot: dir },
        task,
      );
      expect(prepared.needsAgent).toBe(true);
      const content = await readFile(path.join(prepared.dir, CHANGE_NOTICE_INPUT_FILE), "utf8");
      expect(content).toBe(`${JSON.stringify(prepared.input, null, 2)}\n`);
      const input = JSON.parse(content);
      expect(input.changes.map((change: { exportName: string }) => change.exportName)).toEqual(["User.email"]);
      expect(JSON.stringify(input)).not.toContain("acme/fe");
      const finalMessage = "草稿如下：\n```json\n" + JSON.stringify({
        summary: "User.email 删除，改用 contacts",
        items: [{ changeId: "api:p1", wire: "部署后响应里不再有 email", upgrade: "升级后读 contacts", examples: { ts: "user.contacts[0].value" } }],
      }) + "\n```";
      const notice = (await completeChangeNoticeRun({ store }, task, prepared, finalMessage))!;
      expect(notice).toMatchObject({ status: "draft", mergeRequestIid: 512, packageName: "@acme-proto/account", goModule: "account.io/api", impact: { projects: 2, references: 24 } });
      expect(notice.items).toEqual([{
        changeId: "api:p1",
        exportName: "User.email", schemaRef: "field:account.io.api.user.v1.User.email", change: "removed", effect: "deploy", before: "string email = 6",
        wire: "部署后响应里不再有 email", upgrade: "升级后读 contacts", examples: { ts: "user.contacts[0].value" },
      }]);
      // Regenerating replaces the draft rather than adding a second one.
      await completeChangeNoticeRun({ store }, task, prepared, finalMessage.replace("改用 contacts\"", "改用 contacts 列表\""));
      expect(await store.listChangeNotices({ providerProjectIds: [10] })).toHaveLength(1);
      await expect(completeChangeNoticeRun({ store }, task, prepared, "no json here")).rejects.toThrow("变更须知 JSON");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes into the runtime's prepared workspace through its writer", async () => {
    const store = await storeWithChangeSet();
    const host = await mkdtemp(path.join(os.tmpdir(), "notice-host-"));
    try {
      const task = await store.createTask({ trigger: "PROFILE_CHANGE_NOTICE", agent: "codex", project,
        payload: { changeNotice: { mergeRequestIid: 512, manual: false } } });
      const workspacePath = "/runtime/prepared/project";
      const writer = { path: `${workspacePath}/inputs/${CHANGE_NOTICE_INPUT_FILE}`, writeInput: vi.fn(async () => {}) };
      const prepared = await prepareChangeNoticeRun({ store, gitlab: { getMergeRequest: async () => ({ state: "merged" }) }, workspaceRoot: host },
        task, { workspacePath, writer });
      expect(prepared).toMatchObject({ dir: workspacePath, inputPath: writer.path, needsAgent: true });
      expect(writer.writeInput).toHaveBeenCalledWith(prepared.input, { mergeRequestIid: 512 });
      expect(await readdir(host)).toEqual([]);
    } finally {
      await rm(host, { recursive: true, force: true });
    }
  });

  it("falls back to input order when the agent drops change ids, and clips long text", () => {
    const input = { mergeRequest: { iid: 1, title: "", description: "" }, packageName: "p", goModule: null, changes: [{ changeId: "x", exportName: "A", change: "removed", effect: "deploy", declPath: "a", declLine: 1, downstream: { frontendProjects: 1, goProjects: 0, references: 1 } }] };
    const draft = parseChangeNoticeDraft(JSON.stringify({ items: [{ wire: "w".repeat(500) }] }), input)!;
    expect(draft.items[0]!.wire).toHaveLength(400);
    expect(draft.summary).toBe("1 个被下游使用的接口有变化");
  });
});

describe("notice edits (§2.5.8)", () => {
  const draft = {
    status: "draft", items: [{ exportName: "User.email", change: "removed", effect: "deploy", wire: "old" }],
  } as unknown as ChangeNoticeRecord;

  it("edits a draft's texts and publishes it; a published notice can only be withdrawn", () => {
    expect(parseNoticePatch({ summary: " 新摘要 ", items: [{ exportName: "User.email", wire: "新说明", upgrade: "" }] }, draft)).toEqual({
      edits: { summary: "新摘要", items: [{ exportName: "User.email", change: "removed", effect: "deploy", wire: "新说明" }] },
    });
    expect(parseNoticePatch({ status: "published" }, draft)).toEqual({ edits: {}, status: "published" });
    const published = { ...draft, status: "published" } as ChangeNoticeRecord;
    expect(() => parseNoticePatch({ summary: "x" }, published)).toThrow("不能再编辑");
    expect(() => parseNoticePatch({ status: "published" }, published)).toThrow("只有草稿能发布");
    expect(parseNoticePatch({ status: "withdrawn" }, published)).toEqual({ edits: {}, status: "withdrawn" });
    expect(() => parseNoticePatch({ items: [{ exportName: "Other" }] }, draft)).toThrow("只能编辑或删除已有条目");
    expect(() => parseNoticePatch({ items: [null] }, draft)).toThrow("items[0] 必须是对象");
    // Two changes of one RPC are told apart by changeId.
    const twice = { ...draft, items: [
      { changeId: "api:p1", exportName: "Users.ListUsers", change: "signature" as const, effect: "deploy" as const, after: "(Req) returns (Res2)" },
      { changeId: "api:p2", exportName: "Users.ListUsers", change: "endpoint" as const, effect: "deploy" as const, after: "GET /v2/users" },
    ] };
    const edited = parseNoticePatch({ items: [{ changeId: "api:p1", wire: "改读 Res2" }, { changeId: "api:p2", wire: "改用 v2 地址" }] }, twice);
    expect(edited.edits.items?.map((item) => [item.change, item.wire])).toEqual([["signature", "改读 Res2"], ["endpoint", "改用 v2 地址"]]);
    expect(() => parseNoticePatch({ items: [] }, draft)).toThrow("至少保留一个条目");
  });
});

describe("upstream notices for a downstream MR (§2.5.10, §2.6.7)", () => {
  const notice = (over: Partial<ChangeNoticeRecord>): ChangeNoticeRecord => ({
    id: "n1", providerProjectId: 10, mergeRequestIid: 512, packageName: "@acme-proto/account", goModule: "account.io/api", exportChangeSetId: null,
    taskId: null, version: "0.52.0", status: "published", summary: "User.email 删除，改用 contacts",
    items: [{ exportName: "User.email", schemaRef: "field:account.io.api.user.v1.User.email", change: "removed", effect: "deploy", wire: "部署后响应里不再有 email", upgrade: "升级后读 contacts", examples: { ts: "user.contacts[0].value" } }],
    impact: { projects: 2, references: 24 }, editedByUserId: null, confirmedByUserId: 1, publishedAt: "2026-11-10T00:00:00.000Z", withdrawnAt: null,
    createdAt: "2026-11-09T00:00:00.000Z", updatedAt: "2026-11-10T00:00:00.000Z", ...over,
  });
  const diff = (newPath: string, lines: string[]) => ({ old_path: newPath, new_path: newPath, diff: lines.join("\n") });

  it("detects a version bump in package.json or go.mod, and a touched element by its generated names", () => {
    expect(bumpsPackage([diff("package.json", ['-    "@acme-proto/account": "0.50.0",', '+    "@acme-proto/account": "0.52.0",'])], "@acme-proto/account")).toBe(true);
    expect(bumpsPackage([diff("go.mod", ["-\taccount.io/api => gitlab.example.com/acme/account-api v0.50.0", "+\taccount.io/api => gitlab.example.com/acme/account-api v0.52.0"])], "account.io/api")).toBe(true);
    expect(bumpsPackage([diff("src/a.ts", ['+import x from "@acme-proto/account"'])], "@acme-proto/account")).toBe(false);
    // A field needs its type in the same file's new lines; the bare word is too common.
    expect(touchesNotice([diff("src/UserCard.vue", ["+  const user: User = props.user", "+  return user.email"])], notice({}))).toBe(true);
    expect(touchesNotice([diff("src/form.ts", ["+  form.email = ''"])], notice({}))).toBe(false);
    const rpc = notice({ items: [{ exportName: "Users.ListUsers", schemaRef: "rpc:account.io.api.user.v1.Users/ListUsers", change: "constraint", effect: "deploy" }] });
    expect(touchesNotice([diff("src/list.ts", ["+  await Users.ListUsers({ id })"])], rpc)).toBe(true);
    expect(touchesNotice([diff("internal/x.go", ["+\tresp, err := client.ListUsers(ctx, req)"])], rpc)).toBe(true);
  });

  it("selects published, recent notices of the project's dependencies, touched first, within the budget", async () => {
    const store = new InMemoryStore();
    await store.replaceProjectManifest(20, {
      scan: {
        projectId: 20, pathWithNamespace: "acme/fe/account-ui", scopeGroup: "acme", visibility: "internal", repositoryAccess: "enabled", forkedFromId: null,
        defaultBranch: "main", manifestStatus: "ok", manifestSha: "m", manifestScannedAt: null, rawDeps: [], resolvedCatalogVersion: null,
        symbolStatus: null, symbolSha: null, symbolScannedAt: null, lastError: null,
      },
      apiRoots: [],
      packages: [],
      dependencies: [{ consumerProjectId: 20, ecosystem: "npm", packageName: "@acme-proto/account", providerProjectId: 10, versionSpec: "0.50.0", manifestPath: "package.json", depKind: "dependencies", scannedSha: "m", scannedAt: "2026-11-18T00:00:00.000Z" }],
    });
    const saved = await store.saveChangeNoticeDraft({
      providerProjectId: 10, mergeRequestIid: 512, packageName: "@acme-proto/account", goModule: "account.io/api", exportChangeSetId: null, taskId: null,
      version: "0.52.0", summary: "User.email 删除", items: notice({}).items, impact: { projects: 2, references: 24 },
    });
    await store.updateChangeNotice(saved.id, "draft", { status: "published", publishedAt: "2026-11-10T00:00:00.000Z" });
    const now = new Date("2026-11-18T00:00:00.000Z");
    const touched = await upstreamNoticeCandidates(store, { projectId: 20, diffs: [diff("src/Card.vue", ["+ const u: User = x", "+ u.email"])], now });
    expect(touched.map((entry) => entry.reason)).toEqual(["touched"]);
    const upgraded = await upstreamNoticeCandidates(store, { projectId: 20, diffs: [diff("package.json", ['+    "@acme-proto/account": "0.52.0",'])], now });
    expect(upgraded.map((entry) => entry.reason)).toEqual(["upgrade"]);
    expect(await upstreamNoticeCandidates(store, { projectId: 20, diffs: [diff("README.md", ["+ hi"])], now })).toEqual([]);
    expect(await upstreamNoticeCandidates(store, { projectId: 20, diffs: [diff("package.json", ['+    "@acme-proto/account": "0.52.0",'])], now: new Date("2027-06-01T00:00:00.000Z") })).toEqual([]);

    const selection = selectUpstreamNotices([...touched, { notice: notice({ id: "n2", version: "0.51.0" }), reason: "upgrade" }])!;
    expect(selection.injected.map((entry) => [entry.id, entry.reason])).toEqual([[touched[0]!.notice.id, "touched"], ["n2", "upgrade"]]);
    expect(selection.text).toContain("[@acme-proto/account 0.52.0] User.email 删除");
    expect(selection.text).toContain("- User.email (removed, live): 部署后响应里不再有 email After upgrading: 升级后读 contacts");
    // Examples go first when the budget is short; a budget below the header plus one notice injects nothing.
    // Budgets count a CJK character as a token (as the profile block does), with room kept for the omission line.
    const tight = selectUpstreamNotices([{ notice: notice({}), reason: "touched" }], 120)!;
    expect(tight.text).toContain("部署后响应里不再有 email");
    expect(tight.text).not.toContain("TS:");
    expect(selectUpstreamNotices([{ notice: notice({}), reason: "touched" }], 40)).toBeUndefined();
  });

  it("keeps an upgrade's notices within the versions it moves between", () => {
    expect(noticeInUpgrade({ from: "^1.2.0", to: "^1.3.0" }, "1.3.0")).toBe(true);
    expect(noticeInUpgrade({ from: "^1.2.0", to: "^1.3.0" }, "2.0.0")).toBe(false);
    expect(noticeInUpgrade({ from: "^1.2.0", to: "^1.3.0" }, "1.2.0")).toBe(false);
    expect(noticeInUpgrade({ from: "1.3.0", to: "1.2.0" }, "1.3.0")).toBe(false);
    expect(noticeInUpgrade({ to: "1.3.0" }, null)).toBe(true);
    expect(versionChange([diff("package.json", ['-    "@acme-proto/account": "0.50.0",', '+    "@acme-proto/account": "0.52.0",'])], "@acme-proto/account")).toEqual({ from: "0.50.0", to: "0.52.0" });
  });
});
