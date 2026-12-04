import { describe, expect, it } from "vitest";

import type { GitLabTreeEntry } from "../packages/gitlab/src/index.ts";
import type { ExportChangeSetRecord } from "../packages/shared/src/index.ts";
import { diffProtoSurface, generatedNames, httpTemplatePattern, parseProtoFile, protoJsonName } from "../apps/server/src/modules/project-profile/proto-surface.ts";
import { exportChangeSetForMergeRequest, impactTotals, impactedItems, interfaceChangeImpactOf, interfaceChangeImpactProvider, renderUpstreamImpactBlock, touchedApiRoots } from "../apps/server/src/modules/project-profile/export-impact.ts";
import { upstreamImpactSummaryLine } from "../apps/server/src/modules/project-profile/export-risk.ts";
import { withUpstreamRisk } from "../apps/server/src/modules/review-view/upstream-risk.ts";
import { upstreamImpactDetail } from "../apps/server/src/modules/project-profile/http/project-dependency.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const BASE = `syntax = "proto3";
package account.io.api.user.v1;
import "google/api/annotations.proto";

service Users {
  // Lists users.
  rpc ListUsers(ListUsersRequest) returns (ListUsersResponse) {
    option (google.api.http) = { get: "/apis/account.io/v1/users" };
  }
  rpc GetUser(GetUserRequest) returns (User) { option (google.api.http) = { get: "/apis/account.io/v1/users/{id}" }; }
}

message ListUsersRequest {
  string search = 1;
  int32 page_size = 2 [(validate.rules).int32 = {gte: 1, lte: 100}];
  string id = 4;
  oneof filter { string group = 5; }
  message Inner { string x = 1; }
}
message ListUsersResponse { repeated User items = 1; }
message GetUserRequest { string id = 1; }
message User {
  string id = 1;
  string email = 6;
  optional string nick = 7;
  string display = 8 [json_name = "displayName"];
}
enum Role { ADMIN = 0; MEMBER = 1; }
`;

const HEAD = BASE
  .replace("string id = 4;", "string id = 4 [(validate.rules).string = {ignore_empty: true, uuid: true}];")
  .replace("  string email = 6;\n", "")
  .replace("/apis/account.io/v1/users/{id}", "/apis/account.io/v2/users/{id}")
  .replace("ADMIN = 0; MEMBER = 1;", "ROLE_UNSPECIFIED = 0; ADMIN = 4; MEMBER = 1;")
  .replace("optional string nick = 7;", "string nick = 7;")
  .replace('[json_name = "displayName"]', "");

describe("proto surface (§2.6.3–§2.6.5)", () => {
  it("reads services with HTTP rules, messages with json names, validate rules, oneofs and nested types", () => {
    const surface = parseProtoFile(BASE, "api/proto/user.proto");
    expect(surface.rpcs.get("account.io.api.user.v1.Users/GetUser")).toMatchObject({
      request: "account.io.api.user.v1.GetUserRequest", response: "account.io.api.user.v1.User", http: "GET /apis/account.io/v1/users/{id}", line: 10,
    });
    const request = surface.messages.get("account.io.api.user.v1.ListUsersRequest")!;
    expect(request.fields.map((field) => [field.name, field.jsonName, field.rules, field.oneof ?? ""])).toEqual([
      ["search", "search", "", ""],
      ["page_size", "pageSize", ".int32={gte:1,lte:100}", ""],
      ["id", "id", "", ""],
      ["group", "group", "", "filter"],
    ]);
    expect(surface.messages.has("account.io.api.user.v1.ListUsersRequest.Inner")).toBe(true);
    expect(surface.messages.get("account.io.api.user.v1.User")!.fields.find((field) => field.name === "display")?.jsonName).toBe("displayName");
    expect(surface.enums.get("account.io.api.user.v1.Role")?.values).toEqual([{ name: "ADMIN", number: 0 }, { name: "MEMBER", number: 1 }]);
    expect(protoJsonName("created_at_ms")).toBe("createdAtMs");
  });

  it("classifies base → head changes into the six kinds, all live on deploy", () => {
    const changes = diffProtoSurface(parseProtoFile(BASE, "api/user.proto"), parseProtoFile(HEAD, "api/user.proto"));
    expect(changes.map((change) => [change.change, change.name, change.effect])).toEqual([
      ["endpoint", "Users.GetUser", "deploy"],
      ["constraint", "ListUsersRequest.id", "deploy"],
      ["removed", "User.email", "deploy"],
      ["default", "User.nick", "deploy"],
      ["signature", "User.displayName", "deploy"],
      ["default", "Role", "deploy"],
    ]);
    // An unchanged surface has no changes; additions are none either.
    expect(diffProtoSurface(parseProtoFile(BASE, "a.proto"), parseProtoFile(`${BASE}\nmessage Added { string a = 1; }\n`, "a.proto"))).toEqual([]);
  });

  it("maps elements to the names generated TS and Go code use", () => {
    expect(generatedNames({ schemaRef: "rpc:account.io.api.user.v1.Users/ListUsers" })).toEqual({ ts: ["Users.ListUsers"], go: ["UsersClient.ListUsers", "UsersServer.ListUsers"] });
    expect(generatedNames({ schemaRef: "field:account.io.api.user.v1.ListUsersRequest.page_size" })).toEqual({ ts: ["ListUsersRequest.pageSize"], go: ["ListUsersRequest.PageSize"] });
    expect(generatedNames({ schemaRef: "message:account.io.api.user.v1.ListUsersRequest.Inner" })).toEqual({ ts: ["ListUsersRequestInner"], go: ["ListUsersRequest_Inner"] });
    expect(generatedNames({ schemaRef: "enumValue:account.io.api.user.v1.Role.ADMIN" })).toEqual({ ts: ["Role.ADMIN"], go: ["Role_ADMIN"] });
    // A nested enum's Go constant is prefixed by its message, not the enum.
    expect(generatedNames({ schemaRef: "enumValue:account.io.api.user.v1.User.Role.ADMIN" }).go).toEqual(["User_ADMIN"]);
    const pattern = httpTemplatePattern("GET /apis/account.io/v1/users/{id}")!;
    expect(pattern.test("fetch(`/apis/account.io/v1/users/${id}`)")).toBe(true);
    expect(pattern.test("get('/apis/account.io/v1/users/' + id)")).toBe(true);
    expect(pattern.test("'/apis/account.io/v1/users/1/roles'")).toBe(false);
  });
});

function fakeGitLab(files: Record<string, Record<string, string>>) {
  return {
    async getProjectFileRaw(_projectId: number, filePath: string, ref: string) {
      const text = files[ref]?.[filePath];
      if (text === undefined) throw Object.assign(new Error("404"), { statusCode: 404 });
      return text;
    },
    async listRepositoryDirectory(_projectId: number, options: { ref: string; path: string }) {
      const prefix = options.path ? `${options.path}/` : "";
      const entries = new Map<string, GitLabTreeEntry>();
      for (const file of Object.keys(files[options.ref] ?? {})) {
        if (!file.startsWith(prefix)) continue;
        const [head, ...tail] = file.slice(prefix.length).split("/");
        entries.set(`${prefix}${head}`, { path: `${prefix}${head}`, name: head!, type: tail.length ? "tree" : "blob" });
      }
      return { items: [...entries.values()], truncated: false };
    },
  };
}

async function seededStore(): Promise<InMemoryStore> {
  const store = new InMemoryStore();
  const scan = (projectId: number, path: string, visibility: "internal" | "private") => ({
    projectId, pathWithNamespace: path, scopeGroup: "acme", visibility, repositoryAccess: "enabled" as const, forkedFromId: null,
    defaultBranch: "main", manifestStatus: "ok" as const, manifestSha: "m", manifestScannedAt: null, rawDeps: [], resolvedCatalogVersion: null,
    symbolStatus: null, symbolSha: null, symbolScannedAt: null, lastError: null,
  });
  await store.replaceProjectManifest(10, {
    scan: scan(10, "acme/be/account", "internal"),
    apiRoots: [{ projectId: 10, rootPath: "api", kind: "proto", goModule: "account.io/api", npmPackages: ["@acme-proto/account"], mirrorProjectIds: [], scannedSha: "m", scannedAt: "2026-11-18T00:00:00.000Z" }],
    packages: [],
    dependencies: [],
  });
  const dependsOnAccount = (consumerProjectId: number, providerProjectId = 10) => ({
    consumerProjectId, ecosystem: "npm" as const, packageName: "@acme-proto/account", providerProjectId, versionSpec: "^1", manifestPath: "package.json",
    depKind: "dependencies" as const, scannedSha: "m", scannedAt: "2026-11-18T00:00:00.000Z",
  });
  for (const [id, path, visibility] of [[20, "acme/fe/account-ui", "internal"], [21, "acme/fe/secret-ui", "private"]] as const) {
    await store.replaceProjectManifest(id, { scan: scan(id, path, visibility), apiRoots: [], packages: [], dependencies: [dependsOnAccount(id)] });
  }
  // Same package name from another provider: not this API's consumer.
  await store.replaceProjectManifest(22, { scan: scan(22, "acme/fe/other-ui", "internal"), apiRoots: [], packages: [], dependencies: [dependsOnAccount(22, 99)] });
  const row = (consumerProjectId: number, exportName: string, count: number) => ({
    consumerProjectId, language: "ts" as const, packageName: "@acme-proto/account", entry: "./v1/user.pb", exportName, schemaRef: null,
    precision: "symbol" as const, count, samples: [{ path: "src/x.vue", line: 3 }], scannedSha: "s", scannedAt: "2026-11-18T00:00:00.000Z",
  });
  await store.replaceDependencySymbolUsage(20, [row(20, "Users.GetUser", 7), row(20, "User.email", 19), row(20, "Users.ListUsers", 4)], { symbolStatus: "ok", symbolSha: "s", symbolScannedAt: "2026-11-18T00:00:00.000Z" });
  await store.replaceDependencySymbolUsage(21, [row(21, "User.email", 5)], { symbolStatus: "ok", symbolSha: "s", symbolScannedAt: "2026-11-18T00:00:00.000Z" });
  await store.replaceDependencySymbolUsage(22, [row(22, "User.email", 50)], { symbolStatus: "ok", symbolSha: "s", symbolScannedAt: "2026-11-18T00:00:00.000Z" });
  return store;
}

describe("proto surface review fixes", () => {
  it("does not read // inside a string literal as a comment", () => {
    const surface = parseProtoFile(`syntax = "proto3";
package a.v1;
service S {
  rpc Get(R) returns (R) { option (google.api.http) = { get: "https://x.io/apis/a/v1/r" }; }
}
message R { string id = 1; }
`, "a/v1/r.proto");
    expect([...surface.messages.keys()]).toContain("a.v1.R");
  });

  it("compares validate rules by direction", () => {
    const base = (rules: string) => `syntax = "proto3";\npackage a.v1;\nmessage R { int32 n = 1${rules ? ` [(validate.rules).int32 = {${rules}}]` : ""}; }\n`;
    const kinds = (before: string, after: string) => {
      const b = parseProtoFile(base(before), "r.proto");
      const h = parseProtoFile(base(after), "r.proto");
      return diffProtoSurface(b, h).map((change) => change.change);
    };
    expect(kinds("gte: 1, lte: 100", "lte: 100, gte: 1")).toEqual([]);
    expect(kinds("gte: 1, lte: 100", "gte: 1, lte: 200")).toEqual([]);
    expect(kinds("gte: 1, lte: 100", "gte: 1")).toEqual([]);
    expect(kinds("gte: 1, lte: 100", "gte: 1, lte: 50")).toEqual(["constraint"]);
    expect(kinds("gte: 1, lte: 100", "gte: 5, lte: 100")).toEqual(["constraint"]);
    expect(kinds("gte: 1", "gte: 1, lte: 100")).toEqual(["constraint"]);
  });

  it("matches a removed json_name by the name base generated", () => {
    const b = parseProtoFile(BASE, "api/v1/user.proto");
    const h = parseProtoFile(HEAD, "api/v1/user.proto");
    const change = diffProtoSurface(b, h).find((item) => item.schemaRef.endsWith("User.display"))!;
    expect(change.names?.ts).toContain("User.displayName");
  });

  it("reads strings in options as strings, compares 64-bit bounds exactly, and leaves deprecated out of the rules", () => {
    const message = (rules: string, extra = "") => `syntax = "proto3";\npackage a.v1;\nmessage R { string code = 1 [${rules}${extra}]; string name = 2; uint64 n = 3; }\n`;
    const kinds = (before: string, after: string) => diffProtoSurface(parseProtoFile(before, "r.proto"), parseProtoFile(after, "r.proto")).map((change) => change.change);
    // A `}` in a quoted value closes nothing: both fields are still there.
    const braces = parseProtoFile(message('(validate.rules).string = {suffix: "}"}'), "r.proto");
    expect(braces.messages.get("a.v1.R")?.fields.map((field) => field.name)).toEqual(["code", "name", "n"]);
    // A `,` in a quoted value is part of it.
    expect(kinds(message('(validate.rules).string = {prefix: "a,b"}'), message('(validate.rules).string = {prefix: "a,c"}'))).toEqual(["constraint"]);
    // `deprecated = true` beside the rules is no constraint.
    expect(kinds(message("(validate.rules).string = {min_len: 1}"), message("(validate.rules).string = {min_len: 1}", ", deprecated = true"))).toEqual([]);
    const bound = (gte: string) => `syntax = "proto3";\npackage a.v1;\nmessage R { uint64 n = 1 [(validate.rules).uint64 = {gte: ${gte}}]; }\n`;
    expect(kinds(bound("9007199254740992"), bound("9007199254740993"))).toEqual(["constraint"]);
    // A second rules option, and an empty-message bound, are constraints too.
    expect(kinds(message("(validate.rules).string.min_len = 1"), message("(validate.rules).string.min_len = 1", ", (validate.rules).message.required = true"))).toEqual(["constraint"]);
    const delay = (rules: string) => `syntax = "proto3";\npackage a.v1;\nmessage R { google.protobuf.Duration d = 1${rules}; }\n`;
    expect(kinds(delay(""), delay(" [(validate.rules).duration.gte = {}]"))).toEqual(["constraint"]);
  });

  it("reports a switch to a streaming response as a signature change", () => {
    const rpc = (stream: string) => `syntax = "proto3";\npackage a.v1;\nservice S { rpc Watch(Req) returns (${stream}Reply); }\nmessage Req {}\nmessage Reply {}\n`;
    const changes = diffProtoSurface(parseProtoFile(rpc(""), "s.proto"), parseProtoFile(rpc("stream "), "s.proto"));
    expect(changes.map((change) => [change.change, change.after])).toEqual([["signature", "(Req) returns (stream Reply)"]]);
  });
});

describe("export change set (§2.5.4)", () => {
  it("diffs the API root's protos at base and head and counts downstream uses per change, once per head", async () => {
    const store = await seededStore();
    const gitlab = fakeGitLab({
      base: { "api/proto/user.proto": BASE, "api/third_party/google/api/annotations.proto": "syntax = \"proto3\";", "api/go.mod": "module account.io/api" },
      head: { "api/proto/user.proto": HEAD, "api/third_party/google/api/annotations.proto": "syntax = \"proto3\";", "api/go.mod": "module account.io/api" },
    });
    const input = { projectId: 10, mergeRequestIid: 512, baseSha: "base", headSha: "head", changedPaths: ["api/proto/user.proto", "README.md"] };
    const set = (await exportChangeSetForMergeRequest({ store, gitlab }, input))!;
    expect(set.status).toBe("ready");
    const impacted = impactedItems(set);
    expect(impacted.map((item) => [item.exportName, item.change, item.impact.projects, item.impact.references])).toEqual([
      ["User.email", "removed", 2, 24],
      ["Users.GetUser", "endpoint", 1, 7],
    ]);
    expect(impactTotals(impacted)).toEqual({ projects: 2, references: 31, ts: 2, go: 0 });
    // Cached: a second call reads nothing.
    const silent = { getProjectFileRaw: async () => { throw new Error("read again"); }, listRepositoryDirectory: async () => { throw new Error("listed again"); } };
    expect((await exportChangeSetForMergeRequest({ store, gitlab: silent }, input))?.id).toBe(set.id);
    // No API root touched: nothing to do.
    expect(await exportChangeSetForMergeRequest({ store, gitlab: silent }, { ...input, headSha: "other", changedPaths: ["src/a.go"] })).toBeUndefined();
    expect(touchedApiRoots(await store.listApiSchemaRoots({ projectId: 10 }), ["apis/x.proto"])).toEqual([]);
  });

  it("leaves out a file unreadable at head on both sides, and computes a partial result again", async () => {
    const store = await seededStore();
    const files = { base: { "api/v1/user.proto": BASE }, head: { "api/v1/user.proto": HEAD } };
    const flaky = {
      ...fakeGitLab(files),
      async getProjectFileRaw(projectId: number, filePath: string, ref: string) {
        if (ref === "head") throw Object.assign(new Error("502"), { statusCode: 502 });
        return fakeGitLab(files).getProjectFileRaw(projectId, filePath, ref);
      },
    };
    const input = { projectId: 10, mergeRequestIid: 7, baseSha: "base", headSha: "head", changedPaths: ["api/v1/user.proto"] };
    const partial = (await exportChangeSetForMergeRequest({ store, gitlab: flaky }, input))!;
    expect(partial.status).toBe("partial");
    expect(partial.items).toEqual([]);
    const again = (await exportChangeSetForMergeRequest({ store, gitlab: fakeGitLab(files) }, input))!;
    expect(again.status).toBe("ready");
    expect(again.items.length).toBeGreaterThan(0);
  });

  it("counts only consumers of this provider, and only of the changed file's API version", async () => {
    const store = await seededStore();
    const v2 = BASE.replace(/\.v1;/, ".v2;");
    const gitlab = fakeGitLab({ base: { "api/v2/user.proto": v2 }, head: { "api/v2/user.proto": v2.replace("  string email = 6;\n", "") } });
    const set = (await exportChangeSetForMergeRequest({ store, gitlab }, { projectId: 10, mergeRequestIid: 8, baseSha: "base", headSha: "head", changedPaths: ["api/v2/user.proto"] }))!;
    // The seeded uses are of ./v1/user.pb: a v2 change has none.
    expect(impactedItems(set)).toEqual([]);
  });

  it("renders the prompt block with numbers only, and the summary line", async () => {
    const store = await seededStore();
    const gitlab = fakeGitLab({ base: { "api/user.proto": BASE }, head: { "api/user.proto": HEAD } });
    const set = (await exportChangeSetForMergeRequest({ store, gitlab }, { projectId: 10, mergeRequestIid: 1, baseSha: "base", headSha: "head", changedPaths: ["api/user.proto"] }))!;
    const block = renderUpstreamImpactBlock(set)!;
    expect(block).toContain("- User.email · removed · live: string email = 6 — 2 frontend/TS + 0 Go projects, 24 references");
    expect(block).toContain("do not name downstream projects");
    expect(block).not.toContain("acme/fe");
    expect(upstreamImpactSummaryLine(set, "https://ci/view")).toBe("⚠ 本 MR 修改了 2 个被下游使用的接口（User.email、Users.GetUser），部署后即生效：影响 2 个前端项目，共 31 处引用。[在控制台查看](https://ci/view)");
    expect(renderUpstreamImpactBlock({ items: [], impact: {} })).toBeUndefined();
  });

  it("adds one risk entry to the unit holding the changed declaration, and expands it per viewer", async () => {
    const store = await seededStore();
    const gitlab = fakeGitLab({ base: { "api/user.proto": BASE }, head: { "api/user.proto": HEAD } });
    const set = (await exportChangeSetForMergeRequest({ store, gitlab }, { projectId: 10, mergeRequestIid: 1, baseSha: "base", headSha: "head", changedPaths: ["api/user.proto"] }))! as ExportChangeSetRecord;
    const diff = {
      baseSha: "base", startSha: "base", headSha: "head", truncated: false,
      files: [{ fileId: "f1", oldPath: "api/user.proto", newPath: "api/user.proto", change: "modified", binary: false, generated: false, additions: 3, deletions: 3, hunks: [
        { hunkId: "f1.h1", oldStart: 1, oldLines: 12, newStart: 1, newLines: 12, header: "" },
        { hunkId: "f1.h2", oldStart: 20, oldLines: 10, newStart: 20, newLines: 10, header: "" },
      ] }],
    };
    const unit = (unitId: string, hunkIds: string[]) => ({ unitId, hunkIds, blastRadius: [{ title: "agent", detail: "", level: "warn", evidenceIds: [] }] });
    const result = { status: "READY", validation: { fatal: [], warnings: [] }, content: { units: [unit("u1", ["f1.h1"]), unit("u2", ["f1.h2"])] } };
    const out = withUpstreamRisk(result as never, diff as never, interfaceChangeImpactOf(set));
    // The provider reads the same change set by MR base / head; a failing read counts as none.
    expect((await interfaceChangeImpactProvider(store).impactFor(10, "base", "head"))?.changeSetId).toBe(set.id);
    expect(await interfaceChangeImpactProvider({ getExportChangeSet: async () => { throw new Error("db down"); } }).impactFor(10, "base", "head")).toBeUndefined();
    const units = (out.content as unknown as { units: Array<{ unitId: string; blastRadius: Array<{ level: string; detail: string; upstreamImpact?: { changeIds: string[] } }> }> }).units;
    // GetUser's rpc is declared in the first hunk, User in the second.
    expect(units[0]!.blastRadius[0]).toMatchObject({ level: "risk", detail: "Users.GetUser（接口地址）：部署后影响 1 个前端项目，共 7 处引用。" });
    expect(units[1]!.blastRadius[0]).toMatchObject({ level: "risk", detail: "User.email（删除）：部署后影响 2 个前端项目，共 24 处引用。" });
    expect(units[1]!.blastRadius).toHaveLength(2);

    const outsider = (await upstreamImpactDetail(store, { projectId: 10, changeSetId: set.id }, { all: false, memberIds: new Set() }))!;
    expect(outsider.projects.map((project) => [project.path, project.references])).toEqual([["acme/fe/account-ui", 26]]);
    expect(outsider.hidden).toEqual({ projects: 1, references: 5 });
    const member = (await upstreamImpactDetail(store, { projectId: 10, changeSetId: set.id }, { all: false, memberIds: new Set([21]) }))!;
    expect(member.hidden.projects).toBe(0);
    expect(await upstreamImpactDetail(store, { projectId: 99, changeSetId: set.id }, { all: true, memberIds: new Set() })).toBeUndefined();
  });
});
