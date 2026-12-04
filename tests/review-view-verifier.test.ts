import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { computeDiffSnapshot } from "../apps/server/src/modules/review-view/diff.ts";
import { normalizeReviewView } from "../apps/server/src/modules/review-view/normalize.ts";
import {
  createGitReviewViewVerifier,
  isIssueLinked,
  normalizeMarkdownText,
  type ReviewViewTicketContext,
} from "../apps/server/src/modules/review-view/verifier.ts";

/** §4.1 against a real repository: base → (history) → head, plus an unrelated side branch. */

const ticket: ReviewViewTicketContext = {
  closesIssueIids: [212],
  mergeRequest: { title: "撤销的分享链接失效", description: "顺带处理 #318。", sourceBranch: "shr-405-revoke" },
  issues: [
    { iid: 212, description: "撤销后应**立即**结束访问，\n包括已打开的会话。", notes: [] },
    { iid: 318, description: "索引写入失败", notes: ["数据库繁忙时应当重试"] },
    { iid: 405, description: "分支里提到的 issue", notes: [] },
    { iid: 500, description: "无关的 issue", notes: [] },
  ],
};

import { CODE_INDEX_VERSION, CodeIndex } from "../apps/server/src/services/code-index/code-index.ts";

describe("createGitReviewViewVerifier", () => {
  let repo: string;
  let base: string;
  let history: string;
  let head: string;
  let side: string;

  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  const verifier = () => createGitReviewViewVerifier({ cwd: repo, headSha: head, findingCount: 2, ticket });
  const signal = () => new AbortController().signal;

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "review-view-verify-"));
    git("init", "-q", "-b", "master");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "README.md"), "# Index\n\nWriters **return** when `ctx`\nis done.\n");
    writeFileSync(join(repo, "src/revoke.ts"), "export async function revoke() {\n  return 204;\n}\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    base = git("rev-parse", "HEAD");

    writeFileSync(join(repo, "src/session.ts"), "export const keep = true;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "keep viewer sessions alive across permission changes");
    history = git("rev-parse", "HEAD");

    git("checkout", "-q", "-b", "side", base);
    writeFileSync(join(repo, "side.txt"), "side\n");
    git("add", "-A");
    git("commit", "-q", "-m", "side branch");
    side = git("rev-parse", "HEAD");
    git("checkout", "-q", "master");

    writeFileSync(
      join(repo, "src/revoke.ts"),
      "export async function revoke() {\n  await assertCanManage(actor);\n  await sessions.invalidateByLink(id);\n  return 204;\n}\n",
    );
    git("add", "-A");
    git("commit", "-q", "-m", "revoke ends sessions");
    head = git("rev-parse", "HEAD");
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("source: the file exists at headSha and the range is inside it", async () => {
    const v = verifier();
    const source = { id: "s", kind: "source" as const, label: "s", path: "src/revoke.ts" };
    expect(await v.source({ ...source, startLine: 2, endLine: 5 }, signal())).toEqual({ verified: true });
    expect(await v.source({ ...source, startLine: 4, endLine: 6 }, signal())).toMatchObject({ verified: false });
    expect(await v.source({ ...source, startLine: 3, endLine: 2 }, signal())).toMatchObject({ verified: false });
    expect(await v.source({ ...source, path: "src/missing.ts", startLine: 1 }, signal())).toMatchObject({ verified: false });
    expect(await v.source({ ...source, path: "../etc/passwd", startLine: 1 }, signal())).toMatchObject({ verified: false });
  });

  it("doc: the quote matches the file after collapsing whitespace and Markdown markup", async () => {
    const v = verifier();
    const doc = { id: "d", kind: "doc" as const, label: "d", path: "README.md" };
    expect(await v.doc({ ...doc, quote: "writers return when ctx is done" }, signal())).toMatchObject({ verified: false });
    expect(await v.doc({ ...doc, quote: "Writers return when ctx is done" }, signal())).toEqual({ verified: true });
    expect(await v.doc({ ...doc, quote: "Writers never return" }, signal())).toMatchObject({ verified: false });
  });

  it("history: an ancestor commit whose message or diff contains the quote", async () => {
    const v = verifier();
    const entry = { id: "h", kind: "history" as const, label: "h" };
    expect(await v.history({ ...entry, commitSha: history, quote: "keep viewer sessions  alive" }, signal())).toEqual({ verified: true });
    expect(await v.history({ ...entry, commitSha: history.slice(0, 7), quote: "export const keep = true;" }, signal())).toEqual({ verified: true });
    expect(await v.history({ ...entry, commitSha: history }, signal())).toEqual({ verified: true });
    expect(await v.history({ ...entry, commitSha: history, quote: "drop sessions" }, signal())).toMatchObject({ verified: false });
    expect(await v.history({ ...entry, commitSha: side }, signal())).toMatchObject({ verified: false, note: expect.stringContaining("祖先") });
    expect(await v.history({ ...entry, commitSha: "deadbeef" }, signal())).toMatchObject({ verified: false });
    expect(await v.history({ ...entry, commitSha: "--all" }, signal())).toMatchObject({ verified: false });
  });

  it("ticket: a linked issue of this project whose text contains the quote", async () => {
    const v = verifier();
    const entry = { id: "t", kind: "ticket" as const, label: "t" };
    expect(await v.ticket({ ...entry, issueIid: 212, quote: "撤销后应立即结束访问， 包括已打开的会话" }, signal())).toEqual({ verified: true });
    expect(await v.ticket({ ...entry, issueIid: 318, quote: "数据库繁忙时应当重试" }, signal())).toEqual({ verified: true });
    expect(await v.ticket({ ...entry, issueIid: 405, quote: "分支里提到的" }, signal())).toEqual({ verified: true });
    expect(await v.ticket({ ...entry, issueIid: 500, quote: "无关" }, signal())).toMatchObject({ verified: false, note: expect.stringContaining("没有关联") });
    expect(await v.ticket({ ...entry, issueIid: 999, quote: "x" }, signal())).toMatchObject({ verified: false });
    expect(await v.ticket({ ...entry, issueIid: 212, quote: "保留会话" }, signal())).toMatchObject({ verified: false });
  });

  it("graph: every caller line exists and mentions the symbol", async () => {
    const v = verifier();
    const entry = { id: "g", kind: "graph" as const, label: "g", symbol: "assertCanManage" };
    expect(await v.graph({ ...entry, callers: [{ path: "src/revoke.ts", line: 2 }] }, signal())).toEqual({ verified: true });
    expect(await v.graph({ ...entry, callers: [{ path: "src/revoke.ts", line: 2 }, { path: "src/revoke.ts", line: 3 }] }, signal()))
      .toMatchObject({ verified: false });
    expect(await v.graph({ ...entry, callers: [{ path: "src/revoke.ts", line: 40 }] }, signal())).toMatchObject({ verified: false });
  });

  it("§18.5 ③ graph: with a code index, an indexed caller line must really reference the symbol", async () => {
    const index = new CodeIndex({
      version: CODE_INDEX_VERSION,
      files: {
        "src/revoke.ts": {
          hash: "1",
          symbols: [{ id: "src/revoke.ts#revoke", kind: "function", line: 1, end: 3, nameLine: 1 }],
          // Line 2 calls the policy's assertCanManage (a method on an interface).
          edges: [{ from: "src/revoke.ts#revoke", to: "src/policy.ts#Policy.assertCanManage", kind: "call", line: 2 }],
        },
        "src/policy.ts": { hash: "2", symbols: [{ id: "src/policy.ts#Policy.assertCanManage", kind: "method", line: 2, end: 2, nameLine: 2 }], edges: [] },
      },
    }, head);
    const v = createGitReviewViewVerifier({ cwd: repo, headSha: head, findingCount: 2, ticket, codeIndex: index });
    const entry = { id: "g", kind: "graph" as const, label: "g" };
    expect(await v.graph({ ...entry, symbol: "assertCanManage", callers: [{ path: "src/revoke.ts", line: 2 }] }, signal())).toEqual({ verified: true });
    // Line 1 is revoke's own declaration: the index knows it, so it is no caller.
    expect(await v.graph({ ...entry, symbol: "revoke", callers: [{ path: "src/revoke.ts", line: 1 }] }, signal())).toMatchObject({
      verified: false,
      note: "调用方 src/revoke.ts:1 是 revoke 的声明，不是调用方（代码索引）",
    });
    // A call the index has no edge for (a library method of the same name, `store["save"]()`): the text check (!235 review).
    expect(await v.graph({ ...entry, symbol: "invalidateByLink", callers: [{ path: "src/revoke.ts", line: 3 }] }, signal())).toEqual({ verified: true });
    const named = new CodeIndex({ ...index.data, files: { ...index.data.files, "src/session.ts": { hash: "3", symbols: [{ id: "src/session.ts#Sessions.invalidateByLink", kind: "method", line: 1, end: 1, nameLine: 1 }], edges: [] } } }, head);
    const withName = createGitReviewViewVerifier({ cwd: repo, headSha: head, findingCount: 2, ticket, codeIndex: named });
    expect(await withName.graph({ ...entry, symbol: "invalidateByLink", callers: [{ path: "src/revoke.ts", line: 3 }] }, signal())).toEqual({ verified: true });
    // A name the index does not know (a library function), or a caller outside the index: the text check alone.
    expect(await v.graph({ ...entry, symbol: "return", callers: [{ path: "src/revoke.ts", line: 4 }] }, signal())).toEqual({ verified: true });
    expect(await v.graph({ ...entry, symbol: "Writers", callers: [{ path: "README.md", line: 3 }] }, signal())).toEqual({ verified: true });
    // An index of another head is not used.
    const stale = createGitReviewViewVerifier({ cwd: repo, headSha: head, findingCount: 2, ticket, codeIndex: new CodeIndex(index.data, "0".repeat(40)) });
    expect(await stale.graph({ ...entry, symbol: "revoke", callers: [{ path: "src/revoke.ts", line: 1 }] }, signal())).toEqual({ verified: true });
  });

  it("finding: the index points into the review comments", async () => {
    const v = verifier();
    const entry = { id: "f", kind: "finding" as const, label: "f" };
    expect(await v.finding({ ...entry, findingIndex: 1 }, signal())).toEqual({ verified: true });
    expect(await v.finding({ ...entry, findingIndex: 2 }, signal())).toMatchObject({ verified: false });
    expect(await v.finding({ ...entry, findingIndex: -1 }, signal())).toMatchObject({ verified: false });
  });

  it("drives a full normalization from the real diff to a READY view", async () => {
    const diff = await computeDiffSnapshot({ cwd: repo, baseSha: base, startSha: base, headSha: head });
    expect(diff.files.map((file) => [file.fileId, file.newPath])).toEqual([["f1", "src/revoke.ts"], ["f2", "src/session.ts"]]);

    const raw = {
      schemaVersion: 1,
      batch: { title: "撤销链接时结束会话", summary: "撤销前校验权限，并结束已打开的会话。" },
      units: [
        {
          unitId: "u1",
          title: "撤销会结束已打开的会话",
          selfAssessment: { level: "concern", reason: "与历史决定冲突。", evidenceIds: [] },
          hunkIds: ["f1.h1", "f2.h1"],
          narrative: {
            facts: [{ text: "撤销现在会结束会话", evidenceId: "e1" }],
            briefed: [{ text: "撤销现在会结束会话。" }],
            explained: [{ text: "撤销现在会结束会话，", evidenceId: "e1" }, { text: "测试没有覆盖。", evidenceId: "e4" }],
            guided: [{ text: "确认以哪个意图为准。" }],
          },
          keyLines: [{ path: "src/revoke.ts", line: 3, code: "await sessions.invalidateByLink(id);", note: "结束会话。" }],
          criteria: {
            source: { kind: "issue", iid: 212, title: "撤销立即失效" },
            items: [
              { text: "撤销后结束会话", status: "done", detail: "调用了 invalidateByLink。", evidenceIds: ["e1"] },
              { text: "文档同步", status: "done", detail: "README 已写明。", evidenceIds: ["e5"] },
            ],
          },
          blastRadius: [{ title: "权限校验更严格", detail: "调用方会多一次校验。", level: "risk", evidenceIds: ["e3"] }],
          conflicts: [
            {
              conflictId: "c1",
              title: "意图冲突",
              anchor: { path: "src/revoke.ts", line: 3 },
              sides: [
                { label: "#212 · 工单", statement: "立即结束访问。", evidenceId: "e2" },
                { label: "历史提交", statement: "保留会话。", evidenceId: "e6" },
              ],
              current: 0,
              note: "当前代码遵循工单。",
            },
          ],
          suggestion: { verdict: "needs_decision", items: [{ text: "确认以哪个意图为准。", evidenceIds: ["e2", "e6"] }], findingIndexes: [0] },
          role: "core",
        },
      ],
      readingOrder: ["u1"],
      evidence: [
        { id: "e1", kind: "source", label: "Source 2-3", path: "src/revoke.ts", startLine: 2, endLine: 3 },
        { id: "e2", kind: "ticket", label: "#212", issueIid: 212, quote: "包括已打开的会话" },
        { id: "e3", kind: "graph", label: "Graph", symbol: "assertCanManage", callers: [{ path: "src/revoke.ts", line: 2 }] },
        { id: "e4", kind: "gap", label: "Gap", description: "没有测试。" },
        { id: "e5", kind: "doc", label: "Doc", path: "README.md", quote: "this sentence is not there" },
        { id: "e6", kind: "history", label: "History", commitSha: history, quote: "keep viewer sessions alive" },
      ],
    };

    const result = await normalizeReviewView(
      `结果：\n${JSON.stringify(raw)}`,
      diff,
      { generation: 3, lifecycle: { status: "OPEN", generation: 3, headSha: head }, findings: [{ category: "issue", severity: "medium" }, { category: "nitpick" }] },
      verifier(),
    );

    expect(result.status).toBe("READY");
    expect(result.validation.warnings.map((issue) => [issue.rule, issue.path])).toEqual([["V4.unverified", "evidence[4]"]]);
    expect(result.validation.repairs.map((issue) => [issue.rule, issue.path])).toEqual([["V5.downgrade", "units[0].criteria.items[1]"]]);
    const [unit] = result.content!.units;
    expect(unit!.keyLines[0]!.code).toBe("  await sessions.invalidateByLink(id);");
    expect(unit!.conflicts).toHaveLength(1);
    expect(unit!.blastRadius[0]!.level).toBe("risk");
    expect(unit!.suggestion.items[0]!.itemId).toBe("u1.s1");
    expect(result.content!.evidence.map((item) => [item.id, item.verification])).toEqual([
      ["e1", "verified"],
      ["e2", "verified"],
      ["e3", "verified"],
      ["e4", "not_applicable"],
      ["e5", "unverified"],
      ["e6", "verified"],
    ]);
    expect(result.content!.evidence[0]!.anchor).toEqual({ hunkId: "f1.h1", newLine: 2 });
  });
});

describe("verifier helpers", () => {
  it("normalizes Markdown markup and whitespace", () => {
    expect(normalizeMarkdownText("- see [the **guide**](http://x)\n\n> `ctx`  done")).toBe("see the guide ctx done");
  });

  it("links an issue through closes_issues, #references, URLs and the branch name only", () => {
    const base = { closesIssueIids: [], mergeRequest: { title: "", description: null, sourceBranch: "main" }, issues: [] };
    expect(isIssueLinked(7, { ...base, closesIssueIids: [7] })).toBe(true);
    expect(isIssueLinked(7, { ...base, mergeRequest: { ...base.mergeRequest, title: "Fix #7" } })).toBe(true);
    expect(isIssueLinked(7, { ...base, mergeRequest: { ...base.mergeRequest, title: "Fix #77" } })).toBe(false);
    expect(isIssueLinked(7, { ...base, mergeRequest: { ...base.mergeRequest, title: "See !7" } })).toBe(false);
    expect(isIssueLinked(7, { ...base, mergeRequest: { ...base.mergeRequest, description: "https://g/x/-/issues/7" } })).toBe(true);
    expect(isIssueLinked(7, { ...base, mergeRequest: { ...base.mergeRequest, sourceBranch: "7-fix" } })).toBe(true);
    expect(isIssueLinked(7, { ...base, mergeRequest: { ...base.mergeRequest, sourceBranch: "v17-fix" } })).toBe(false);
  });
});
