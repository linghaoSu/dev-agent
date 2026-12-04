import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { GitLabMergeRequestDiff } from "../packages/gitlab/src/index.ts";
import { generatedReasonText, type AgentLog, type DiffSnapshot, type EffectiveReviewViewIgnoreRule, type Task } from "../packages/shared/src/index.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { hostAgentInputWriter } from "../apps/server/src/agent-input-writer.ts";
import { generatedReason, parseGitattributesGenerated, parseUnifiedDiff } from "../apps/server/src/modules/review-view/diff.ts";
import { codeHunkInfos, matchHunks } from "../apps/server/src/modules/review-view/incremental.ts";
import { gitlabGeneratedPaths, prepareReviewViewRun, type ReviewViewGitLabClient } from "../apps/server/src/modules/review-view/run.ts";
import type { ReviewViewRecord } from "../apps/server/src/store.ts";

/**
 * review-view-design rule V3: GitLab's own `generated_file` verdict, the
 * `gitlab-generated` attribute, and the reason each generated file records.
 */

const refs = { baseSha: "b", startSha: "b", headSha: "h" };

function addedFile(filePath: string, line = "x"): string {
  return `diff --git a/${filePath} b/${filePath}
new file mode 100644
--- /dev/null
+++ b/${filePath}
@@ -0,0 +1 @@
+${line}
`;
}

function diffEntry(newPath: string, generated: boolean | undefined, patch: Partial<GitLabMergeRequestDiff> = {}): GitLabMergeRequestDiff {
  return {
    old_path: newPath,
    new_path: newPath,
    ...(generated === undefined ? {} : { generated_file: generated }),
    ...patch,
  };
}

function viewTask(patch: Partial<Task> = {}): Task {
  return {
    id: "view-task",
    trigger: "MR_REVIEW_VIEW",
    status: "RUNNING",
    project: { id: 27, pathWithNamespace: "demo/catalog", defaultBranch: "master" },
    mergeRequest: { iid: 12, title: "catalog API", sourceBranch: "catalog-api", targetBranch: "master" },
    agent: "codex",
    dedupeKey: "k",
    payload: {},
    createdAt: new Date(0).toISOString(),
    ...patch,
  };
}

describe("parseGitattributesGenerated: gitlab-generated", () => {
  it("reads gitlab-generated with the same set / unset forms as linguist-generated", () => {
    const rules = parseGitattributesGenerated([
      "*.pb.go gitlab-generated",
      "api/*.json gitlab-generated=true",
      "api/keep.pb.go -gitlab-generated",
      "api/also.pb.go !gitlab-generated",
      "api/third.pb.go gitlab-generated=false",
      "dist/** linguist-generated gitlab-generated",
      "*.md text",
    ].join("\n"));
    expect(rules).toEqual([
      { pattern: "*.pb.go", attribute: "gitlab-generated", generated: true },
      { pattern: "api/*.json", attribute: "gitlab-generated", generated: true },
      { pattern: "api/keep.pb.go", attribute: "gitlab-generated", generated: false },
      { pattern: "api/also.pb.go", attribute: "gitlab-generated", generated: false },
      { pattern: "api/third.pb.go", attribute: "gitlab-generated", generated: false },
      { pattern: "dist/**", attribute: "linguist-generated", generated: true },
      { pattern: "dist/**", attribute: "gitlab-generated", generated: true },
    ]);
    const options = { gitattributesGenerated: rules };
    expect(generatedReason("x/service.pb.go", options)).toBe("gitlabGenerated");
    expect(generatedReason("api/keep.pb.go", options)).toBeUndefined();
    expect(generatedReason("api/also.pb.go", options)).toBeUndefined();
    expect(generatedReason("api/third.pb.go", options)).toBeUndefined();
    expect(generatedReason("api/swagger.json", options)).toBe("gitlabGenerated");
    expect(generatedReason("dist/a.js", options)).toBe("linguistGenerated");
  });

  it("decides each attribute on its own: unsetting one does not undo the other", () => {
    const rules = parseGitattributesGenerated([
      "gen/** linguist-generated gitlab-generated",
      "gen/a.ts -linguist-generated",
      "gen/b.ts -gitlab-generated",
    ].join("\n"));
    expect(generatedReason("gen/a.ts", { gitattributesGenerated: rules })).toBe("gitlabGenerated");
    expect(generatedReason("gen/b.ts", { gitattributesGenerated: rules })).toBe("linguistGenerated");
    expect(generatedReason("gen/c.ts", { gitattributesGenerated: rules })).toBe("linguistGenerated");
  });
});

describe("generatedReason: merging V3's sources", () => {
  const gitlabGenerated = new Set(["api/service.pb.go", "go.sum", "gen/x.ts", "web/kept.pb.go", "web/lin.pb.go"]);

  it("takes GitLab's flag when V3's own rules say nothing", () => {
    expect(generatedReason("api/service.pb.go", { gitlabGenerated })).toBe("gitlab");
    expect(generatedReason("api/service.proto", { gitlabGenerated })).toBeUndefined();
    // Without the API, nothing changes.
    expect(generatedReason("api/service.pb.go")).toBeUndefined();
  });

  it("records the first source that applies: rename, lock file, glob, attributes, GitLab", () => {
    expect(generatedReason("go.sum", { gitlabGenerated, pureRename: true })).toBe("rename");
    expect(generatedReason("go.sum", { gitlabGenerated })).toBe("lockfile");
    expect(generatedReason("gen/x.ts", { gitlabGenerated, globs: ["gen/**"] })).toBe("glob");
    const rules = parseGitattributesGenerated("web/lin.pb.go linguist-generated\n");
    expect(generatedReason("web/lin.pb.go", { gitlabGenerated, gitattributesGenerated: rules })).toBe("linguistGenerated");
  });

  it("lets an explicit -gitlab-generated override GitLab's detection, but not -linguist-generated", () => {
    const rules = parseGitattributesGenerated("web/kept.pb.go -gitlab-generated\nweb/lin.pb.go -linguist-generated\n");
    expect(generatedReason("web/kept.pb.go", { gitlabGenerated, gitattributesGenerated: rules })).toBeUndefined();
    expect(generatedReason("web/lin.pb.go", { gitlabGenerated, gitattributesGenerated: rules })).toBe("gitlab");
  });

  it("stores the reason on the snapshot, and an ignore rule records its own", () => {
    const ignoreRules: EffectiveReviewViewIgnoreRule[] = [
      { id: "glob:docs/**", match: { kind: "glob", pattern: "docs/**" }, source: { layer: "system" } } as EffectiveReviewViewIgnoreRule,
    ];
    const snapshot = parseUnifiedDiff(
      [addedFile("api/service.pb.go"), addedFile("docs/a.md"), addedFile("src/a.ts"), addedFile("pnpm-lock.yaml")].join(""),
      refs,
      { generated: { gitlabGenerated }, ignoreRules },
    );
    expect(snapshot.files.map((file) => [file.newPath, file.generated, file.generatedBy ?? null])).toEqual([
      ["api/service.pb.go", true, "gitlab"],
      ["docs/a.md", true, "ignoreRule"],
      ["pnpm-lock.yaml", true, "lockfile"],
      ["src/a.ts", false, null],
    ]);
    expect(snapshot.files.map(generatedReasonText)).toEqual([
      "GitLab 判定为生成文件",
      "命中忽略规则 docs/**",
      "锁文件",
      null,
    ]);
  });
});

describe("generatedReasonText", () => {
  it("names every reason, and stays silent on snapshots stored before the field", () => {
    expect(generatedReasonText({ generated: true, generatedBy: "gitlab" })).toBe("GitLab 判定为生成文件");
    expect(generatedReasonText({ generated: true, generatedBy: "gitlabGenerated" })).toBe(".gitattributes 标记 gitlab-generated");
    expect(generatedReasonText({ generated: true, generatedBy: "linguistGenerated" })).toBe(".gitattributes 标记 linguist-generated");
    expect(generatedReasonText({ generated: true, generatedBy: "rename" })).toBe("纯重命名，内容未改动");
    expect(generatedReasonText({ generated: true })).toBeNull();
    // An older snapshot with an ignore rule still says which rule.
    expect(generatedReasonText({ generated: true, ignoredBy: { rule: "type:binary", source: { layer: "system" } } })).toBe("命中忽略规则 binary");
    expect(generatedReasonText({ generated: false, generatedBy: "gitlab" })).toBeNull();
  });
});

describe("gitlabGeneratedPaths: fallback", () => {
  const log = () => {
    const messages: string[] = [];
    return { messages, log: async (message: string) => { messages.push(message); } };
  };

  it("collects the flagged paths, a deleted file under its old path", async () => {
    const client: ReviewViewGitLabClient = {
      listMergeRequestDiffs: async () => ({
        items: [
          diffEntry("api/a.pb.go", true),
          diffEntry("api/a.proto", false),
          diffEntry("api/old.pb.go", true, { deleted_file: true, new_path: "api/old.pb.go" }),
          diffEntry("api/moved.pb.go", true, { old_path: "api/was.pb.go", renamed_file: true }),
        ],
        truncated: false,
      }),
    };
    const paths = await gitlabGeneratedPaths(viewTask(), client);
    expect([...paths!].sort()).toEqual(["api/a.pb.go", "api/moved.pb.go", "api/old.pb.go"]);
  });

  it("warns and gives up when the API fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { messages, log: logFn } = log();
    const client: ReviewViewGitLabClient = { listMergeRequestDiffs: async () => { throw new Error("GitLab API 404"); } };
    expect(await gitlabGeneratedPaths(viewTask(), client, logFn)).toBeUndefined();
    expect(messages).toEqual([expect.stringContaining("warning: GitLab generated_file flags unavailable")]);
    expect(messages[0]).toContain("GitLab API 404");
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("warns and gives up on an older GitLab that reports no generated_file", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { messages, log: logFn } = log();
    const client: ReviewViewGitLabClient = {
      listMergeRequestDiffs: async () => ({ items: [diffEntry("api/a.pb.go", undefined), diffEntry("b.go", undefined)], truncated: false }),
    };
    expect(await gitlabGeneratedPaths(viewTask(), client, logFn)).toBeUndefined();
    expect(messages[0]).toContain("no generated_file field");
    warn.mockRestore();
  });

  it("does nothing without the client method, and keeps a cut-short list", async () => {
    expect(await gitlabGeneratedPaths(viewTask(), undefined)).toBeUndefined();
    expect(await gitlabGeneratedPaths(viewTask(), {})).toBeUndefined();
    const { messages, log: logFn } = log();
    const client: ReviewViewGitLabClient = {
      listMergeRequestDiffs: async () => ({ items: [diffEntry("api/a.pb.go", true)], truncated: true }),
    };
    expect([...(await gitlabGeneratedPaths(viewTask(), client, logFn))!]).toEqual(["api/a.pb.go"]);
    expect(messages[0]).toContain("cut short");
  });
});

describe("GitLab-flagged protobuf output (V3)", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** A synthetic proto change with generated Go, TS and OpenAPI outputs. */
  function catalogRepo(): { view: ReviewViewRecord } {
    dir = mkdtempSync(path.join(tmpdir(), "review-view-catalog-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
    git("init", "-q", "-b", "master");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    mkdirSync(path.join(dir, "api/serving"), { recursive: true });
    mkdirSync(path.join(dir, "web/src/api"), { recursive: true });
    mkdirSync(path.join(dir, "docs"), { recursive: true });
    writeFileSync(path.join(dir, "api/serving/catalog.proto"), "syntax = \"proto3\";\npackage serving;\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(path.join(dir, "api/serving/catalog.proto"), "syntax = \"proto3\";\npackage serving;\nmessage Model { string name = 1; }\n");
    const generatedGo = "// Code generated by protoc-gen-go. DO NOT EDIT.\npackage serving\n\ntype Model struct{ Name string }\n";
    writeFileSync(path.join(dir, "api/serving/catalog.pb.go"), generatedGo);
    writeFileSync(path.join(dir, "api/serving/catalog.pb.validate.go"), "// Code generated by protoc-gen-validate. DO NOT EDIT.\npackage serving\n");
    writeFileSync(path.join(dir, "api/serving/catalog_grpc.pb.go"), "// Code generated by protoc-gen-go-grpc. DO NOT EDIT.\npackage serving\n");
    writeFileSync(path.join(dir, "web/src/api/catalog.pb.ts"), "export interface Model {\n  name: string;\n}\n");
    writeFileSync(path.join(dir, "docs/swagger.json"), "{\n  \"swagger\": \"2.0\"\n}\n");
    git("add", ".");
    git("commit", "-qm", "head");
    const head = git("rev-parse", "HEAD");
    return { view: { id: "v86", baseSha: base, startSha: base, headSha: head } as ReviewViewRecord };
  }

  /** Synthetic diff records from GitLab. */
  const catalogDiffs: GitLabMergeRequestDiff[] = [
    diffEntry("api/serving/catalog.pb.go", true, { new_file: true }),
    diffEntry("api/serving/catalog.pb.validate.go", true, { new_file: true }),
    diffEntry("api/serving/catalog.proto", false),
    diffEntry("api/serving/catalog_grpc.pb.go", true, { new_file: true }),
    diffEntry("docs/swagger.json", false, { new_file: true }),
    diffEntry("web/src/api/catalog.pb.ts", false, { new_file: true }),
  ];

  const reviewLogs: AgentLog[] = [];

  it("puts the three .pb.go files in 「生成文件」 and keeps the .pb.ts and swagger.json for the agent", async () => {
    const { view } = catalogRepo();
    const prepared = await prepareReviewViewRun({
      task: viewTask({ workspacePath: dir! }),
      inputs: hostAgentInputWriter(dir!),
      workspacePath: dir!,
      view,
      reviewLogs,
      config: loadConfig({}),
      client: { listMergeRequestDiffs: async () => ({ items: catalogDiffs, truncated: false }) },
    });
    expect(prepared.diff.files.map((file) => [file.newPath, file.generated, file.generatedBy ?? null])).toEqual([
      ["api/serving/catalog.pb.go", true, "gitlab"],
      ["api/serving/catalog.pb.validate.go", true, "gitlab"],
      ["api/serving/catalog.proto", false, null],
      ["api/serving/catalog_grpc.pb.go", true, "gitlab"],
      ["docs/swagger.json", false, null],
      ["web/src/api/catalog.pb.ts", false, null],
    ]);
    // The agent never reads the generated Go.
    const manifest = JSON.parse(readFileSync(path.join(dir!, ".ci-agent/review-view/diff-manifest.json"), "utf8")) as { files: Array<{ newPath: string }> };
    expect(manifest.files.map((file) => file.newPath)).toEqual([
      "api/serving/catalog.proto",
      "docs/swagger.json",
      "web/src/api/catalog.pb.ts",
    ]);
  });

  it("still generates the view on V3's own rules when the diffs API fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { view } = catalogRepo();
    const logs: string[] = [];
    const prepared = await prepareReviewViewRun({
      task: viewTask({ workspacePath: dir! }),
      inputs: hostAgentInputWriter(dir!),
      workspacePath: dir!,
      view,
      reviewLogs,
      config: loadConfig({}),
      client: { listMergeRequestDiffs: async () => { throw new Error("GitLab API 500"); } },
      log: async (message) => { logs.push(message); },
    });
    expect(prepared.diff.files.filter((file) => file.generated)).toEqual([]);
    expect(logs.some((message) => message.includes("warning: GitLab generated_file flags unavailable"))).toBe(true);
    warn.mockRestore();
  });
});

describe("§16 incremental: flags come from each snapshot, never mixed", () => {
  function snapshotOf(generated: ReadonlySet<string>): DiffSnapshot {
    return parseUnifiedDiff(
      [addedFile("api/catalog.pb.go", "type Model struct{}"), addedFile("api/catalog.proto", "message Model {}")].join(""),
      refs,
      { generated: { gitlabGenerated: generated } },
    );
  }

  it("carries nothing into a file the new head calls generated, and organizes afresh one it no longer does", () => {
    const before = snapshotOf(new Set());
    const after = snapshotOf(new Set(["api/catalog.pb.go"]));
    // The baseline organized the .pb.go hunk; the new snapshot hides it, so it pairs with nothing.
    expect(codeHunkInfos(before).map((hunk) => hunk.path)).toEqual(["api/catalog.pb.go", "api/catalog.proto"]);
    expect(codeHunkInfos(after).map((hunk) => hunk.path)).toEqual(["api/catalog.proto"]);
    expect([...matchHunks(codeHunkInfos(before), codeHunkInfos(after)).entries()]).toEqual([["f2.h1", "f2.h1"]]);
    // The other way round, the .pb.go hunk has no baseline to come from and goes to the agent.
    expect([...matchHunks(codeHunkInfos(after), codeHunkInfos(before)).values()]).toEqual(["f2.h1"]);
  });
});
