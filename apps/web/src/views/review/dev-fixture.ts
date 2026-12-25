/**
 * Dev-only fixtures for `/reviews/sample*`. Loaded through a dynamic import
 * behind `import.meta.env.DEV` (see `loadReviewView` in ReviewViewPage.tsx),
 * so neither this module nor the sample JSON reaches a production build
 * (guarded by tests/ui-review-view.test.ts).
 *
 * Built on the §13 multi-group design sample (two business groups plus
 * 「生成文件」, whitespace / format / moved hunks). Comments run against an
 * in-memory backend with the same interface as the real routes, so every
 * interaction (drag-select, suggestion, drafts, publish, reactions) works
 * without a server; nothing leaves the browser.
 *
 *   /reviews/sample                     READY · groups, trivia, discussions, every capability on
 *   /reviews/sample-review              READY · a batch review under way (2 drafts)
 *   /reviews/sample-profile-filtered    READY · project-profile §2.2.10「已按项目画像过滤 · 2」+ grey line dots (`-reporter`: no restore)
 *   /reviews/sample-single              READY · the single-group v3 sample (no group level)
 *   /reviews/sample-failed-group        READY · group g2 failed,「未整理」synthetic unit
 *   /reviews/sample-lazy                READY · diffLinesOmitted; per-file loading, f6 fails once
 *   /reviews/sample-conflict-doc        READY · two doc sides of one .md file in conflict (the the grouped sample model-serving-form case)
 *   /reviews/sample-wrap                READY · §13.9 a <div> wrapped around reindented JSX (f8.h1), a format hunk (f9.h1)
 *   /reviews/sample-mostly-trivia       READY · §13.9「此 MR 主要是格式调整或代码移动」banner (demo counts)
 *   /reviews/sample-anonymous           READY · not signed in: comments off
 *   /reviews/sample-coming-soon         READY · approve / adopt off (P1 default)
 *   /reviews/sample-newer-generating    READY · a newer view is generating
 *   /reviews/sample-newer-files         READY · §19.2 a newer view is generating and its file view is already open
 *   /reviews/sample-superseded          SUPERSEDED · replies yes, new comments no
 *   /reviews/sample-closed              CLOSED (merged) · read-only
 *   /reviews/sample-generating          GENERATING · one round
 *   /reviews/sample-planning            GENERATING · §13.2 planning round
 *   /reviews/sample-generating-groups   GENERATING · 整理中 · 已完成 2/8 组, nothing published yet
 *   /reviews/sample-files-only          GENERATING · §19.2 planning; the diff is out, the file view opens before the units
 *   /reviews/sample-files-only-failed   FAILED · §19.2 the units failed; the file view stays
 *   /reviews/sample-partial             GENERATING · §17.1 partial content: g1 g2 done, g3 failed, 3 running, 2 waiting
 *   /reviews/sample-partial-progress    GENERATING · like sample-partial, one more group done on every poll, then READY
 *   /reviews/sample-large               READY · §18.13 a large batched view shaped like the grouped sample: 14 groups, 75 units, 527 hunks; groups linked by the plan's dependsOn
 *   /reviews/sample-large-unlinked      READY · the same view planned before group dependsOn (as the grouped sample is): groups in reading order
 *   /reviews/sample-coarser             READY · §18.13.9 the single-group sample with V21 applied: the test unit u5 folded into u1 (「测试」, 并入了 1 个原单元)
 *   /reviews/sample-partial-closed      CLOSED while generating · pending groups read「未完成」
 *   /reviews/sample-failed              FAILED with a fatal validation issue
 *   /reviews/sample-expired             404, deleted by retention
 *   /reviews/sample-moved               READY · §13.11 real partial moves edited on the way (sample-console ServingCreate.vue → servingForm.ts / PreflightConfig.vue)
 *   /reviews/sample-small               READY · §15 diff-first layout (the compact sample, real answer)
 *   /reviews/sample-order               READY · §15 overview, reading order, chain bar (the ordered sample, real answers)
 *   /reviews/sample-reading-path        READY · §18.15 the ordered sample read outside in: entries, 「从 … 进入 → 接着看」, 阅读路径 i / N, an islands notice
 *   /reviews/sample-order-v1            SUPERSEDED · §15.3 version 1 of the ordered sample (see dev-compare-fixture.ts)
 *   /reviews/sample-compare             READY · §15.3「上一版建议」demo; its comparison page has an explanation
 *   /reviews/sample-reopened            READY · §18.3 round 2 of a reopened MR; round 1 partly expired (see dev-compare-fixture.ts)
 *   /reviews/sample-hover*              READY · §18.8 hover types and new diagnostics on the ordered sample (see dev-hover-fixture.ts)
 *   /reviews/sample-hover-superseded    SUPERSEDED · §18.8.3 a historical view: no types, one quiet line
 *   /reviews/sample-carried             READY · §19.5.1 已看 carried from an earlier version, 3 hunks changed since
 *   /reviews/sample-run                 READY · §18.4 run evidence on u3's criteria: passed, failed, screenshot, unverified, V20.status gap
 *
 * The two §15 samples were normalized by the server code from
 * tests/fixtures/review-view-readability (the agents' real answers), then
 * given synthetic roles, reading order, dependencies and — for
 * the ordered sample g1.u4 — trace, pseudocode and risks, which those answers predate.
 */

import { DEFAULT_TRIVIA_MAX_CHANGED_LINES, summarizeDiffTrivia } from "@ci-agent/shared";

import { devComparison, devComparisonFile, withDevCommits } from "./dev-commits-fixture.ts";
import type {
  DiffFile,
  DiffHunk,
  NormalizedUnit,
  ReviewGroup,
  ReviewTier,
  ReviewViewProgressGroup,
  ReviewViewCapabilities,
  ReviewViewCommentResult,
  ReviewViewDiscussion,
  ReviewViewDraft,
  ReviewViewNote,
  ReviewViewResponse,
  ReviewViewRouteTable,
  ReviewViewUser,
} from "@ci-agent/shared";

import { ApiError } from "../../api.ts";
import multiGroupSample from "./fixtures/sample-review-view-multi-group.json";
import orderSample from "./fixtures/readability-order.json";
import routes688 from "./fixtures/routes-sample.json";
import smallSample from "./fixtures/readability-small.json";
import moveGroupsDiff from "./fixtures/move-groups.json";
import smallImage from "./fixtures/not-found-illustration.png";
import singleSample from "./fixtures/sample-review-view.json";
import type { ReviewViewBackend } from "./backend.ts";
import {
  FULL_FILE_SAMPLES,
  HOVER_SAMPLES,
  SLOW_HOVER_FAIL_ONCE,
  SLOW_HOVER_FILE_MS,
  devGapText,
  devHoverDefinition,
  devHoverFile,
  devHoverReferenceSource,
  devHoverLookup,
  devHoverReferences,
  devHoverView,
  devComponentDoc,
} from "./dev-hover-fixture.ts";
import { COMPARE_SAMPLES, DEV_VIEW_TOKENS, devCompare, devExplain, devPreviousComparison, devVersions } from "./dev-compare-fixture.ts";
import { largeSample, withoutGroupDeps, withPlannedGroupDeps } from "./dev-large-fixture.ts";
import { commentErrorMessage } from "./comments.ts";
import { escapeHtml } from "./sanitize.ts";

const NONE: ReviewViewCapabilities = { regenerate: false, approve: false, adopt: false, editViewer: false, comment: false, reply: false };
const ALL: ReviewViewCapabilities = { regenerate: true, approve: true, adopt: true, editViewer: true, comment: true, reply: true };
const ME: ReviewViewUser = { username: "sample-maintainer", name: "Sample Maintainer" };
const BOT = "dev-agent-bot";
const OLD_SHA = "3f9c2e1a7b5d4c6e8f0a2b4c6d8e0f1a3b5c7d9e";

function multi(): ReviewViewResponse {
  const response = structuredClone(multiGroupSample) as unknown as ReviewViewResponse;
  return withSummary({ ...response, currentUser: ME, capabilities: ALL });
}

/**
 * §18.4: u3's acceptance criteria answered by real runs. The dev server has
 * no browser artifacts, so the screenshot falls back to「截图已清理」.
 */
function withRunEvidence(response: ReviewViewResponse): ReviewViewResponse {
  const content = response.content!;
  const pipeline = { pipelineWebUrl: "https://gitlab.com/demo/indexer/-/pipelines/48213" };
  content.evidence.push(
    {
      id: "r1", kind: "run", label: "JUnit · 繁忙时重试三次", verification: "verified",
      test: { pipelineId: 48213, jobId: 991204, suite: "test:unit", classname: "index/commit_test.go", name: "TestCommitRetriesWhenBusy", status: "passed" },
      run: { test: { status: "passed", suite: "test:unit", classname: "index/commit_test.go", jobName: "test:unit", jobWebUrl: "https://gitlab.com/demo/indexer/-/jobs/991204", ...pipeline, durationMs: 412 } },
    },
    {
      id: "r2", kind: "run", label: "JUnit · 超时返回 ErrIndexBusy", verification: "verified",
      test: { pipelineId: 48213, jobId: 991204, suite: "test:unit", classname: "index/commit_test.go", name: "TestCommitReturnsBusyAfterRetries", status: "failed" },
      run: { test: { status: "failed", suite: "test:unit", classname: "index/commit_test.go", jobName: "test:unit", jobWebUrl: "https://gitlab.com/demo/indexer/-/jobs/991204", ...pipeline, durationMs: 1530,
        failureMessage: "commit_test.go:48: expected ErrIndexBusy, got context.DeadlineExceeded" } },
    },
    {
      id: "r3", kind: "run", label: "截图 · 索引状态页", verification: "verified",
      test: { pipelineId: 48213, jobId: 991207, suite: "test:e2e", classname: "e2e/index-status.e2e.ts", name: "繁忙时状态页显示重试中", status: "passed" },
      browser: { taskId: "t_9f2c0000", operationId: "op-12" },
      run: {
        test: { status: "passed", suite: "test:e2e", classname: "e2e/index-status.e2e.ts", jobName: "test:e2e", jobWebUrl: "https://gitlab.com/demo/indexer/-/jobs/991207", ...pipeline, durationMs: 8200 },
        browser: { screenshotPath: "sessions/s1/screenshots/op-12.png", videoPath: "sessions/s1/videos/session.mp4", videoTimeMs: 12400, action: "click 重新索引", url: "http://console.test/index" },
      },
    },
    {
      id: "r4", kind: "run", label: "JUnit · 并发写入", verification: "unverified",
      verificationNote: "流水线 #48213 的 JUnit 报告超过 8 MB，无法核实",
      test: { pipelineId: 48213, jobId: 991209, name: "TestConcurrentWrites", status: "passed" },
    },
    {
      id: "r5", kind: "gap", label: "JUnit · 关闭后不再重试", verification: "not_applicable",
      description: "agent 称用例「TestNoRetryAfterClose」为『通过』，实际为『失败』：流水线 #48213 作业 test:unit 的 JUnit 报告：expected 1 attempt, got 3",
    },
  );
  const u3 = content.units.find((unit) => unit.unitId === "u3");
  if (u3?.criteria) {
    u3.criteria.items = [
      { text: "数据库繁忙时最多重试三次", status: "done", detail: "单测覆盖重试分支，并有状态页截图。", evidenceIds: ["r1", "r3"] },
      { text: "重试用尽后返回 ErrIndexBusy", status: "not_done", detail: "对应用例在本 head 上失败。", evidenceIds: ["r2"] },
      { text: "并发写入不丢数据", status: "no_evidence", detail: "（证据未核实）报告过大，未能核实。", evidenceIds: ["r4"] },
      { text: "关闭后不再重试", status: "no_evidence", detail: "（证据未核实）agent 所称状态与报告不符。", evidenceIds: ["r5"] },
    ];
  }
  // §18.14: the self-assessment cites runs too, so the unit sidebar shows run chips with「失败」.
  if (u3?.selfAssessment) {
    u3.selfAssessment = { ...u3.selfAssessment, evidenceIds: [...u3.selfAssessment.evidenceIds, "r1", "r2"] };
  }
  return response;
}

/** The server adds `triviaSummary` on every read (§13.9). */
/**
 * §13.11 sample-moved: the small sample's frame around three files of a real
 * view whose form code moved out of ServingCreate.vue with a few lines edited
 * on the way. Two units: the destinations, then the source.
 */
function movedView(id: string): ReviewViewResponse {
  const sample = structuredClone(smallSample) as unknown as ReviewViewResponse;
  const { $comment: _comment, ...diff } = moveGroupsDiff as unknown as ReviewViewResponse["diff"] & { $comment: string };
  sample.diff = diff as NonNullable<ReviewViewResponse["diff"]>;
  const hunksOf = (fileIds: string[]) => sample.diff!.files.filter((file) => fileIds.includes(file.fileId)).flatMap((file) => file.hunks.map((hunk) => hunk.hunkId));
  const content = sample.content!;
  const [first, second] = content.units as [NormalizedUnit, NormalizedUnit];
  const unit = (base: NormalizedUnit, unitId: string, title: string, hunkIds: string[]): NormalizedUnit => ({ ...base, unitId, title, hunkIds, hunkCount: hunkIds.length, keyLines: [], conflicts: [], groupId: "g1" });
  content.units = [unit(first, "u1", "表单逻辑拆到 servingForm.ts 与 PreflightConfig.vue", hunksOf(["f15", "f9"])), unit(second, "u2", "ServingCreate.vue 删去搬走的代码", hunksOf(["f4"]))];
  content.readingOrder = ["u1", "u2"];
  content.groups = [{ ...content.groups[0]!, unitIds: ["u1", "u2"], hunkCount: content.units.reduce((sum, entry) => sum + entry.hunkIds.length, 0) }];
  content.coverage = { unassignedFiles: [], truncatedFiles: [] };
  const changedLines = sample.diff!.files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
  sample.view = { ...sample.view, id, stats: { ...sample.view.stats!, units: 2, humanUnits: 2, hunks: content.groups[0]!.hunkCount, changedLines } };
  return withSummary({ ...sample, currentUser: ME, capabilities: ALL });
}

function withSummary(response: ReviewViewResponse): ReviewViewResponse {
  return response.diff ? { ...response, triviaSummary: summarizeDiffTrivia(response.diff.files, DEFAULT_TRIVIA_MAX_CHANGED_LINES) } : response;
}

/**
 * §13.9: the share card wrapped in a `<div>`, marked as the server marks it —
 * the four children pair with their re-indented copies, the `<div>` /
 * `</div>` are the real change. Filed under g2.u1 (the share page front end).
 */
/**
 * sample-conflict-doc: the single sample plus a design-doc hunk whose line 95
 * carries a conflict between two places in that same doc (the grouped sample), so
 * the conflict popover has two 「打开」 links into one file.
 */
function withDocConflict(response: ReviewViewResponse): ReviewViewResponse {
  const path = "docs/design/model-serving-form.md";
  const lines = [
    "## JSON 更新",
    "",
    "更新请求只携带变更的字段。",
    "服务端按基底选择表合并：未出现的字段保留原值。",
    "",
    "提交前，前端用默认值补齐缺省字段，",
    "保证每次更新都是完整对象。",
    "",
    "| 字段 | 基底 |",
    "| --- | --- |",
    "| replicas | 现值 |",
  ];
  const file: DiffFile = {
    fileId: "f9",
    oldPath: path,
    newPath: path,
    change: "modified",
    binary: false,
    generated: false,
    additions: 2,
    deletions: 0,
    truncated: false,
    oldLineCount: 160,
    newLineCount: 162,
    hunks: [
      {
        hunkId: "f9.h1",
        oldStart: 90,
        oldLines: 9,
        newStart: 90,
        newLines: lines.length,
        header: "## JSON 更新",
        lines: lines.map((text, position) => {
          const newLine = 90 + position;
          const added = newLine === 95 || newLine === 96;
          return added ? { kind: "add" as const, newLine, text } : { kind: "context" as const, oldLine: newLine > 96 ? newLine - 2 : newLine, newLine, text };
        }),
      },
    ],
  };
  const content = response.content!;
  content.evidence.push(
    { id: "ed1", kind: "doc", label: "正文规则 · model-serving-form.md", path, quote: "提交前，前端用默认值补齐缺省字段", at: { path, line: 95 }, verification: "verified", anchor: { hunkId: "f9.h1", newLine: 95 } },
    { id: "ed2", kind: "doc", label: "基底选择表 · model-serving-form.md", path, quote: "未出现的字段保留原值", at: { path, line: 93 }, verification: "verified", anchor: { hunkId: "f9.h1", newLine: 93 } },
  );
  const unit = content.units[0]!;
  unit.hunkIds = [...unit.hunkIds, "f9.h1"];
  unit.hunkCount = unit.hunkIds.length;
  unit.conflicts = [
    ...unit.conflicts,
    {
      conflictId: "c-doc",
      title: "JSON 更新是否补齐默认字段",
      anchor: { path, line: 95 },
      sides: [
        { label: "正文规则 · model-serving-form.md", statement: "提交前用默认值补齐缺省字段，每次更新都是完整对象。", evidenceId: "ed1" },
        { label: "基底选择表 · model-serving-form.md", statement: "更新只带变更字段，未出现的字段保留原值。", evidenceId: "ed2" },
      ],
      current: null,
      note: "新增的两行要求补齐默认值，会把用户未改的字段覆盖为默认值，与同一文档的基底选择表相反。",
    },
  ];
  return { ...response, diff: { ...response.diff!, files: [...response.diff!.files, file] } };
}

function withWrap(response: ReviewViewResponse): ReviewViewResponse {
  const children = ["<h2>{link.title}</h2>", "<p className=\"share-owner\">{link.owner}</p>", "<ExpiryNote at={link.expiresAt} />", "{actions}"];
  const card: DiffFile = {
    fileId: "f8",
    oldPath: "src/web/share/ShareCard.tsx",
    newPath: "src/web/share/ShareCard.tsx",
    change: "modified",
    binary: false,
    generated: false,
    additions: 6,
    deletions: 4,
    truncated: false,
    oldLineCount: 30,
    newLineCount: 32,
    hunks: [
      {
        hunkId: "f8.h1",
        oldStart: 11,
        oldLines: 6,
        newStart: 11,
        newLines: 8,
        header: "export function ShareCard({ link, actions }: Props) {",
        trivia: "wrap",
        wrap: { reindentedLines: children.length, changedLines: 2 },
        lines: [
          { kind: "context", oldLine: 11, newLine: 11, text: "  return (" },
          ...children.map((text, offset) => ({ kind: "del" as const, oldLine: 12 + offset, text: `    ${text}`, reindent: true as const, reindentPair: 13 + offset })),
          { kind: "add", newLine: 12, text: '    <div className="share-card">' },
          ...children.map((text, offset) => ({ kind: "add" as const, newLine: 13 + offset, text: `      ${text}`, reindent: true as const, reindentPair: 12 + offset })),
          { kind: "add", newLine: 17, text: "    </div>" },
          { kind: "context", oldLine: 16, newLine: 18, text: "  );" },
        ],
      },
    ],
  };
  const diff = response.diff!;
  // The sample's rewrap lives in SharePage.tsx, where JSX gets no format mark (§13.3「判定原则」):
  // the same hunk in a .ts file shows the smart view's format band.
  const rewrap = diff.files.find((file) => file.fileId === "f5")!.hunks[1]!;
  const track: DiffFile = {
    fileId: "f9",
    oldPath: "src/web/share/track.ts",
    newPath: "src/web/share/track.ts",
    change: "modified",
    binary: false,
    generated: false,
    additions: rewrap.lines!.filter((line) => line.kind === "add").length,
    deletions: rewrap.lines!.filter((line) => line.kind === "del").length,
    truncated: false,
    oldLineCount: 60,
    newLineCount: 63,
    hunks: [{ ...structuredClone(rewrap), hunkId: "f9.h1", trivia: "format" }],
  };
  const files = [...diff.files];
  files.splice(files.findIndex((file) => file.newPath === "src/demo/part-393.tsx"), 0, card);
  files.splice(files.findIndex((file) => file.newPath === "src/demo/part-395.ts") + 1, 0, track);
  const content = response.content!;
  const units = content.units.map((unit) =>
    unit.unitId === "g2.u1"
      ? { ...unit, hunkIds: ["f8.h1", ...unit.hunkIds], hunkCount: unit.hunkCount + 1 }
      : unit.unitId === "g2.u2"
        ? { ...unit, hunkIds: [...unit.hunkIds, "f9.h1"], hunkCount: unit.hunkCount + 1 }
        : unit,
  );
  const groups = content.groups.map((group) => (group.groupId === "g2" ? { ...group, hunkCount: group.hunkCount + 2 } : group));
  return withSummary({ ...response, diff: { ...diff, files }, content: { ...content, units, groups } });
}

function withoutContent(response: ReviewViewResponse): ReviewViewResponse {
  const { diff: _diff, content: _content, validation: _validation, viewer: _viewer, findingDiscussions: _discussions, diffLinesOmitted: _omitted, ...rest } = response;
  return rest;
}

/** g2's round "failed": its hunks go to one synthetic human unit, as the server's V11 fallback does. */
function withFailedGroup(response: ReviewViewResponse): ReviewViewResponse {
  const content = response.content!;
  const group = content.groups.find((candidate) => candidate.groupId === "g2")!;
  const hunkIds = content.units.filter((unit) => unit.groupId === "g2").flatMap((unit) => unit.hunkIds);
  const unorganized: NormalizedUnit = {
    unitId: "g2.u1",
    title: `未整理：${group.title}`,
    tier: "human",
    tierReason: "这一组的整理轮失败（演示：输出不是合法 JSON），服务端保留了它的全部 diff，请直接查看。",
    hunkIds,
    hunkCount: hunkIds.length,
    groupId: "g2",
    synthetic: true,
    narrative: {
      facts: [{ text: "这一组没有整理成单元，以下是它的全部改动。" }],
      briefed: [{ text: "这一组没有整理成单元，以下是它的全部改动。" }],
      explained: [{ text: "这一组的整理轮失败（V11.group_failed），服务端把它的 hunk 放进这个合成单元，未做叙述与证据核实。" }],
      guided: [{ text: "逐个 hunk 查看；需要时在行上直接评论。" }],
    },
    keyLines: [],
    blastRadius: [],
    conflicts: [],
    suggestion: { verdict: "needs_decision", items: [], findingIndexes: [] },
  };
  content.units = [...content.units.filter((unit) => unit.groupId !== "g2"), unorganized];
  content.groups = content.groups.map((candidate) =>
    candidate.groupId === "g2" ? { ...candidate, unitIds: ["g2.u1"], status: "failed" as const } : candidate,
  );
  response.validation = {
    ...response.validation!,
    repairs: [
      ...(response.validation?.repairs ?? []),
      { rule: "V11.group_failed", path: "groups[1]", message: `第 2 组「${group.title}」整理失败（演示），其 ${hunkIds.length} 个 hunk 已归入合成单元「${unorganized.title}」。` },
    ],
  };
  return response;
}

// ---------------------------------------------------------------------------
// §17.1 partial content: eight planned groups published one by one
// ---------------------------------------------------------------------------

interface DemoGroup {
  groupId: string;
  title: string;
  summary: string;
  /** Groups g1 / g2 reuse the sample's units; the others get one demo file each. */
  file?: { fileId: string; path: string; lines: string[] };
  tier?: ReviewTier;
}

const DEMO_GROUPS: DemoGroup[] = [
  { groupId: "g1", title: "撤销链接的服务端改动", summary: "撤销接口与链接仓储。" },
  { groupId: "g2", title: "分享页前端", summary: "分享页的撤销状态与请求。" },
  {
    groupId: "g3",
    title: "索引写入重试",
    summary: "写索引失败后的退避重试。",
    file: { fileId: "f10", path: "src/server/search/indexWriter.ts", lines: ["export async function writeIndex(doc: Doc, attempt = 0) {", "  try {", "    await index.put(doc);", "Synthetic text 497", "    if (attempt >= 3) throw error;", "    await sleep(2 ** attempt * 200);", "    return writeIndex(doc, attempt + 1);", "  }", "}"] },
  },
  {
    groupId: "g4",
    title: "数据库迁移",
    summary: "share_links 增加 revoked_at 列。",
    tier: "human",
    file: { fileId: "f11", path: "db/migrations/0042_share_link_revoked.sql", lines: ["ALTER TABLE share_links ADD COLUMN revoked_at timestamptz;", "CREATE INDEX share_links_revoked_at ON share_links (revoked_at) WHERE revoked_at IS NULL;"] },
  },
  {
    groupId: "g5",
    title: "权限调用方",
    summary: "管理撤销权限的调用方。",
    tier: "human",
    file: { fileId: "f12", path: "src/server/permissions/shareLinks.ts", lines: ["export function canRevoke(user: User, link: ShareLink): boolean {", "  return link.ownerId === user.id || user.roles.includes(\"workspace-admin\");", "}"] },
  },
  {
    groupId: "g6",
    title: "索引消费方",
    summary: "撤销后从搜索结果里移除。",
    tier: "agentic",
    file: { fileId: "f13", path: "src/server/search/consumer.ts", lines: ["consumer.on(\"share-link.revoked\", async ({ linkId }) => {", "  await index.remove(`share:${linkId}`);", "});"] },
  },
  {
    groupId: "g7",
    title: "回归测试",
    summary: "撤销后已打开的会话失效。",
    tier: "agentic",
    file: { fileId: "f14", path: "tests/share-link-revoke.test.ts", lines: ["it(\"ends open sessions when a link is revoked\", async () => {", "  const session = await openShare(link);", "  await revoke(link);", "  await expect(session.fetch()).rejects.toThrow(\"410\");", "});"] },
  },
  {
    groupId: "g8",
    title: "文档与配置",
    summary: "撤销说明与开关。",
    tier: "agentic",
    file: { fileId: "f15", path: "docs/share-links.md", lines: ["## 撤销链接", "", "撤销后，已打开的分享页会在下一次请求时失效。"] },
  },
];

/** The order the demo groups finish in after g1–g3 (parallel rounds finish in any order). */
const FINISH_ORDER = ["g4", "g7", "g5", "g8", "g6"];
/** Rounds that run at once (the server's default). */
const PARALLEL = 3;

function demoFile({ fileId, path, lines }: NonNullable<DemoGroup["file"]>): DiffFile {
  return {
    fileId,
    oldPath: null,
    newPath: path,
    change: "added",
    binary: false,
    generated: false,
    additions: lines.length,
    deletions: 0,
    truncated: false,
    oldLineCount: null,
    newLineCount: lines.length,
    hunks: [
      {
        hunkId: `${fileId}.h1`,
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: lines.length,
        header: "",
        lines: lines.map((text, position) => ({ kind: "add" as const, newLine: position + 1, text })),
      },
    ],
  };
}

function demoUnit(groupId: string, unitId: string, title: string, tier: ReviewTier, tierReason: string, hunkIds: string[], extra: Partial<NormalizedUnit> = {}): NormalizedUnit {
  const said = [{ text: tierReason }];
  return {
    unitId,
    title,
    tier,
    tierReason,
    hunkIds,
    hunkCount: hunkIds.length,
    groupId,
    narrative: { facts: said, briefed: said, explained: said, guided: said },
    keyLines: [],
    blastRadius: [],
    conflicts: [],
    suggestion: { verdict: tier === "human" ? "needs_decision" : "approve", items: [], findingIndexes: [] },
    ...extra,
  };
}

type DemoStatus = ReviewViewProgressGroup["status"];

/** Each group's status once `finished` of FINISH_ORDER are done; g1 / g2 are done and g3 failed from the start. */
function demoStatuses(finished: number): Map<string, DemoStatus> {
  const statuses = new Map<string, DemoStatus>([
    ["g1", "done"],
    ["g2", "done"],
    ["g3", "failed"],
  ]);
  FINISH_ORDER.forEach((groupId, position) => {
    statuses.set(groupId, position < finished ? "done" : position < finished + PARALLEL ? "running" : "pending");
  });
  return statuses;
}

/**
 * Partial content as the server publishes it (§17.1): every planned group
 * present with stable ids; a group not done yet is `pending` with one
 * placeholder unit `gX.p1` covering its hunks; the generated files trail as g9.
 * `finished` = how many of FINISH_ORDER are done; all of them gives the READY content.
 */
function withPartial(response: ReviewViewResponse, finished: number, statusOf: "generating" | "closed" = "generating"): ReviewViewResponse {
  const content = response.content!;
  const diff = response.diff!;
  const statuses = demoStatuses(finished);
  const units: NormalizedUnit[] = [];
  const groups: ReviewGroup[] = [];
  for (const demo of DEMO_GROUPS) {
    const status = statuses.get(demo.groupId)!;
    const sampleUnits = content.units.filter((unit) => unit.groupId === demo.groupId);
    const hunkIds = demo.file ? [`${demo.file.fileId}.h1`] : sampleUnits.flatMap((unit) => unit.hunkIds);
    let members: NormalizedUnit[];
    if (status === "done") {
      members = demo.file
        ? [demoUnit(demo.groupId, `${demo.groupId}.u1`, demo.summary.replace(/。$/, ""), demo.tier ?? "agentic", `演示：「${demo.title}」组整理完成后发布的单元。`, hunkIds)]
        : sampleUnits;
    } else if (status === "failed") {
      members = [
        demoUnit(demo.groupId, `${demo.groupId}.u1`, `未整理：${demo.title}`, "human", "这一组的整理轮失败（演示），服务端保留了它的全部 diff，请直接查看。", hunkIds, { synthetic: true }),
      ];
    } else {
      members = [
        demoUnit(demo.groupId, `${demo.groupId}.p1`, `整理中：${demo.title}`, "human", "这一组还在整理中，完成后替换为它的单元。", hunkIds, { synthetic: true, placeholder: true }),
      ];
    }
    units.push(...members);
    groups.push({
      groupId: demo.groupId,
      title: demo.title,
      summary: demo.summary,
      unitIds: members.map((unit) => unit.unitId),
      hunkCount: hunkIds.length,
      status: status === "done" ? "ok" : status === "failed" ? "failed" : "pending",
    });
  }
  // The sample's「生成文件」group (g3) trails as g9.
  const generated = content.units
    .filter((unit) => unit.groupId === "g3")
    .map((unit) => ({ ...unit, unitId: unit.unitId.replace(/^g3\./, "g9."), groupId: "g9" }));
  const generatedGroup = content.groups.find((group) => group.groupId === "g3")!;
  units.push(...generated);
  groups.push({ ...generatedGroup, groupId: "g9", unitIds: generated.map((unit) => unit.unitId) });

  const files = [...diff.files, ...DEMO_GROUPS.flatMap((demo) => (demo.file ? [demoFile(demo.file)] : []))].sort((a, b) =>
    (a.newPath ?? a.oldPath ?? "").localeCompare(b.newPath ?? b.oldPath ?? ""),
  );
  const ready = finished >= FINISH_ORDER.length;
  const progressGroups = DEMO_GROUPS.map((demo) => ({ groupId: demo.groupId, title: demo.title, status: statuses.get(demo.groupId)! }));
  const result: ReviewViewResponse = {
    ...response,
    diff: { ...diff, files },
    content: { ...content, units, groups },
  };
  if (ready && statusOf === "generating") {
    result.view = { ...response.view, status: "READY", progress: null, stats: { ...response.view.stats!, units: units.length, hunks: files.reduce((sum, file) => sum + file.hunks.length, 0) } };
  } else if (statusOf === "closed") {
    result.view = { ...response.view, status: "CLOSED", closedAt: "2026-11-05T06:20:00.000Z", readyAt: null, stats: null, progress: null };
    result.mergeRequest = { ...response.mergeRequest, state: "closed" };
    result.readOnly = true;
    result.expiresAt = "2026-12-05T06:20:00.000Z";
    result.capabilities = NONE;
  } else {
    result.view = {
      ...response.view,
      status: "GENERATING",
      readyAt: null,
      stats: null,
      progress: { phase: "units", groupsDone: progressGroups.filter((group) => group.status === "done" || group.status === "failed").length, groupsTotal: DEMO_GROUPS.length, groups: progressGroups },
    };
    // Approve / adopt are READY-only (reviewViewCapabilities); comments stay on.
    result.capabilities = { ...response.capabilities, approve: false, adopt: false, regenerate: false };
  }
  return withSummary(result);
}

/** sample-partial-progress: one more group finishes per poll (5 s), counted from the first load of this page session. */
const progressStartedAt = new Map<string, number>();
function partialStep(id: string): number {
  const started = progressStartedAt.get(id) ?? Date.now();
  progressStartedAt.set(id, started);
  // A little under the poll interval, so every refresh lands on the next step.
  return Math.floor((Date.now() - started) / 4_500);
}

/**
 * §18.15 `sample-reading-path`: the ordered sample turned outside in for the demo — every
 * `dependsOn` reversed (the reader now comes from the caller), the reading
 * order with callers first, entries read off the reversed dependencies, and
 * one unit whose files fall apart (V22).
 */
function readingPathView(id: string): ReviewViewResponse {
  const sample = structuredClone(orderSample) as unknown as ReviewViewResponse;
  sample.view = { ...sample.view, id };
  const content = sample.content!;
  const leadsTo = new Map<string, string[]>();
  for (const unit of content.units) for (const upstream of unit.dependsOn ?? []) leadsTo.set(upstream, [...(leadsTo.get(upstream) ?? []), unit.unitId]);
  content.units = content.units.map((unit) => {
    const next = { ...unit };
    const from = leadsTo.get(unit.unitId);
    if (from?.length) next.dependsOn = from;
    else delete next.dependsOn;
    return next;
  });
  const synthetic = new Set(content.units.filter((unit) => unit.synthetic).map((unit) => unit.unitId));
  const order = content.readingOrder ?? content.units.map((unit) => unit.unitId);
  content.readingOrder = [...order.filter((unitId) => !synthetic.has(unitId)).reverse(), ...order.filter((unitId) => synthetic.has(unitId))];
  const hasUpstream = new Set(content.units.filter((unit) => unit.dependsOn?.length).map((unit) => unit.unitId));
  const entries = content.readingOrder.filter((unitId) => !hasUpstream.has(unitId) && leadsTo.size > 0 && content.units.some((unit) => unit.dependsOn?.includes(unitId)));
  content.readingPath = { direction: "outside-in", source: "code-index", entries, reordered: 0 };
  // V22: the first unit with files in two directories gets them as islands.
  const paths = (unit: NormalizedUnit) => [...new Set(unit.hunkIds.map((hunkId) => sample.diff!.files.find((file) => file.hunks.some((hunk) => hunk.hunkId === hunkId))?.newPath).filter((path): path is string => Boolean(path)))];
  const loose = content.units.find((unit) => !unit.synthetic && new Set(paths(unit).map((path) => path.split("/").slice(0, -1).join("/"))).size > 1);
  if (loose) {
    const all = paths(loose);
    const dir = all[0]!.split("/").slice(0, -1).join("/");
    loose.islands = [all.filter((path) => path.startsWith(`${dir}/`)), all.filter((path) => !path.startsWith(`${dir}/`))];
  }
  const changedLines = sample.diff!.files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
  sample.view.stats = { ...sample.view.stats!, changedLines };
  return withSummary({ ...sample, currentUser: ME, capabilities: ALL });
}

/** §18.13 `sample-large`: the multi-group response with the large sample's diff and content. */
function largeView(id: string): ReviewViewResponse {
  const response = multi();
  const sample = largeSample();
  const files = sample.files;
  const content = id === "sample-large-unlinked" ? withoutGroupDeps(sample.content) : withPlannedGroupDeps(sample.content);
  const hunks = files.reduce((sum, file) => sum + file.hunks.length, 0);
  const changedLines = files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
  response.view = {
    ...response.view,
    id,
    mergeRequestIid: 86,
    stats: { ...response.view.stats!, units: content.units.length, humanUnits: content.units.length - 1, hunks, changedLines, evidence: 0, unverified: 0 },
  };
  return withSummary({ ...response, diff: { ...response.diff!, files }, content, validation: { fatal: [], repairs: [], warnings: [] }, findingDiscussions: [] });
}

export function devReviewView(id: string): ReviewViewResponse {
  const response = devReviewViewOf(id === "sample-carried" ? "sample-order" : id);
  // §19.3.2: every sample's diff gets the made-up commit list for the version switch.
  withDevCommits(response.diff);
  if (id === "sample-carried") return withCarry(response, id);
  if (id === "sample-profile-filtered" || id === "sample-profile-filtered-reporter") return withProfileFiltered(response, id === "sample-profile-filtered");
  return response;
}

/**
 * project-profile-design §2.2.10 `/reviews/sample-profile-filtered`: three
 * findings the project profile kept off GitLab: two on lines of the second
 * code file (grey dots), one on the first, already restored; `-reporter` without the
 * restore button.
 */
function withProfileFiltered(response: ReviewViewResponse, canRestore: boolean): ReviewViewResponse {
  const files = response.diff!.files.filter((file) => !file.generated && file.newPath && file.hunks.some((hunk) => (hunk.lines ?? []).some((line) => line.kind === "add")));
  const lineOf = (fileIndex: number, nth: number) => {
    const file = files[Math.min(fileIndex, files.length - 1)]!;
    const added = file.hunks.flatMap((hunk) => hunk.lines ?? []).filter((line) => line.kind === "add" && line.newLine !== undefined);
    return { path: file.newPath!, line: added[Math.min(nth, added.length - 1)]!.newLine! };
  };
  const mr = "https://gitlab.example/demo/hydra/sample-console/-/merge_requests";
  return {
    ...response,
    profileFiltered: {
      taskId: "sample-review-task",
      projectId: 2048,
      canRestore,
      findings: [
        {
          index: 2, title: "建议把调用包在 try/catch 里并补一条日志", body: "失败时没有任何日志，排查困难。", ...lineOf(1, 0),
          category: "correctness", severity: "low", similarity: 0.91,
          sample: { kind: "rejected_finding", id: "o-471", text: "这里 catch 之后建议补一条日志", label: "!471", url: `${mr}/471` },
        },
        {
          index: 4, title: "props 解构建议移到 setup 顶部，提高可读性", body: "可读性建议。", ...lineOf(1, 1),
          category: "style", severity: "low", similarity: 0.94,
          sample: { kind: "avoid_rule", id: "rule-2", text: "不要提模板里属性顺序、空行之类的格式意见\n只关注行为。", label: "P-2", url: "/profile/2048/rules/2" },
        },
        {
          index: 5, title: "按钮文案建议抽成常量", body: "文案硬编码。", ...lineOf(0, 0),
          category: "style", severity: "low", similarity: 0.88,
          sample: { kind: "rejected_finding", id: "o-462", text: "文案不用抽常量，i18n 已经管了", label: "!462", url: `${mr}/462` },
          overriddenBy: { username: "li.wei", at: "2026-11-17T03:00:00.000Z", noteUrl: `${mr}/688#note_2` },
        },
      ],
    },
  };
}

/**
 * §19.5.1 `/reviews/sample-carried`: the ordered sample read on an earlier version (the
 * third commit): its first 30 hunks carried as seen, three changed since.
 */
function withCarry(response: ReviewViewResponse, id: string): ReviewViewResponse {
  const diff = response.diff!;
  const fromHeadSha = diff.commits![2]!.sha;
  const hunkIds = diff.files.filter((file) => !file.generated).flatMap((file) => file.hunks.map((hunk) => hunk.hunkId));
  const changed = [hunkIds[1]!, hunkIds[2]!, hunkIds[40]!].filter(Boolean);
  diff.lineage = { fromViewId: "sample-order-v1", fromHeadSha, same: {}, changedFrom: {}, heads: [fromHeadSha] };
  // §19.6.1: four findings of the previous review, one of each fate, on the first file's lines (demo).
  const first = diff.files[0]!;
  const path = first.newPath ?? first.oldPath!;
  const finding = (title: string, fate: "maybe_resolved" | "persists" | "moved" | "not_reported", line: number, was = line) => ({
    title, severity: "medium", category: "issue", excerpt: `${title}：上一轮 review 的说明（演示）。`, was: { path, line: was }, at: { path, line }, fate,
    noteUrl: "https://gitlab.example/demo/hydra/sample-console/-/merge_requests/688#note_1",
  });
  diff.findingTrack = {
    fromViewId: "sample-order-v1",
    fromHeadSha,
    items: [
      finding("默认入口不应跳转到无权限的页面", "maybe_resolved", 9),
      finding("权限 store 未区分作用域", "persists", 11),
      finding("canAccess 未处理父路由", "not_reported", 14),
      finding("跳转前未等待权限加载", "moved", 13, 12),
    ],
  };
  return {
    ...response,
    view: { ...response.view, id },
    viewer: {
      viewedHunkIds: hunkIds.slice(3, 33),
      decidedUnitIds: [],
      fold: {},
      carry: { fromViewId: "sample-order-v1", fromHeadSha, changedSinceSeen: changed, carried: 30 },
    },
  };
}

function devReviewViewOf(id: string): ReviewViewResponse {
  if (HOVER_SAMPLES.has(id)) {
    const sample = structuredClone(orderSample) as unknown as ReviewViewResponse;
    const changedLines = sample.diff!.files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
    sample.view.stats = { ...sample.view.stats!, changedLines };
    return devHoverView(id, withSummary({ ...sample, currentUser: ME, capabilities: ALL }));
  }
  if (id === "sample-reading-path") return readingPathView(id);
  if (id === "sample-moved") return movedView(id);
  if (id === "sample-small" || COMPARE_SAMPLES.has(id)) {
    const sample = structuredClone(id === "sample-small" ? smallSample : orderSample) as unknown as ReviewViewResponse;
    const changedLines = sample.diff!.files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
    sample.view.stats = { ...sample.view.stats!, changedLines };
    if (COMPARE_SAMPLES.has(id)) {
      // §15.3: two versions of the ordered sample; version 1 shows version 2's content (demo), with its own head and tokens.
      const version = devVersions(id).find((entry) => entry.id === id)!;
      sample.view = { ...sample.view, id, headSha: version.headSha, status: version.status, createdAt: version.createdAt, readyAt: version.readyAt };
      sample.view.stats = { ...sample.view.stats!, tokens: DEV_VIEW_TOKENS[id], compareTokens: id === "sample-compare" ? 42_180 : 0 };
      if (id === "sample-order-v1") sample.newer = { id: "sample-order", status: "READY" };
      if (id === "sample-reopened-g1") {
        // §18.3: round 1 was closed; the MR has since been reopened.
        sample.view = { ...sample.view, generation: 1, closedAt: version.closedAt };
      }
      if (id === "sample-reopened") sample.view = { ...sample.view, generation: 2 };
      if (id === "sample-compare") sample.previousComparison = devPreviousComparison();
    }
    return withSummary({ ...sample, currentUser: ME, capabilities: ALL });
  }
  if (id === "sample-large" || id === "sample-large-unlinked") return largeView(id);
  const response = multi();
  response.view.id = id;
  switch (id) {
    case "sample":
    case "sample-review":
    case "sample-profile-filtered":
    case "sample-profile-filtered-reporter":
      return response;
    case "sample-run": {
      const single = structuredClone(singleSample) as unknown as ReviewViewResponse;
      single.view.id = id;
      return withRunEvidence({ ...single, currentUser: ME, capabilities: ALL });
    }
    case "sample-coarser": {
      // §18.13.9: what V21 makes of the single-group sample — u5 (revoke.test.ts only, clean) folds into u1 (revoke.ts).
      const single = structuredClone(singleSample) as unknown as ReviewViewResponse;
      single.view.id = id;
      const content = single.content!;
      const test = content.units.find((unit) => unit.unitId === "u5")!;
      const target = content.units.find((unit) => unit.unitId === "u1")!;
      target.hunkIds = [...target.hunkIds, ...test.hunkIds];
      target.hunkCount = target.hunkIds.length;
      target.absorbed = [{ unitId: test.unitId, title: test.title, kind: "test", hunkIds: [...test.hunkIds], summary: test.narrative.briefed.map((segment) => segment.text).join("") }];
      content.units = content.units.filter((unit) => unit !== test);
      content.readingOrder = content.readingOrder?.filter((unitId) => unitId !== test.unitId);
      content.groups = content.groups.map((group) => ({ ...group, unitIds: group.unitIds.filter((unitId) => unitId !== test.unitId) }));
      return { ...single, currentUser: ME, capabilities: ALL };
    }
    case "sample-single": {
      const single = structuredClone(singleSample) as unknown as ReviewViewResponse;
      single.view.id = id;
      return { ...single, currentUser: ME, capabilities: ALL };
    }
    case "sample-conflict-doc": {
      const single = structuredClone(singleSample) as unknown as ReviewViewResponse;
      single.view.id = id;
      return withDocConflict({ ...single, currentUser: ME, capabilities: ALL });
    }
    case "sample-failed-group":
      return withFailedGroup(response);
    case "sample-lazy":
      return {
        ...response,
        diffLinesOmitted: true,
        diff: { ...response.diff!, files: response.diff!.files.map((file) => ({ ...file, hunks: file.hunks.map(({ lines: _lines, ...hunk }) => hunk) })) },
      };
    case "sample-wrap":
      return withWrap(response);
    case "sample-mostly-trivia":
      // Demo counts: the sample itself has more real changes than the banner allows.
      return {
        ...withWrap(response),
        triviaSummary: { mostlyTrivia: true, whitespace: 1, format: 1, moved: 2, wrap: 1, explainedLines: 41, changedLines: 6, unknownFiles: 0, maxChangedLines: DEFAULT_TRIVIA_MAX_CHANGED_LINES },
      };
    case "sample-anonymous":
      return { ...response, currentUser: null, capabilities: { ...response.capabilities, approve: false, adopt: false, editViewer: false, comment: false, reply: false } };
    case "sample-coming-soon":
      response.capabilities = { ...response.capabilities, approve: false, adopt: false };
      return response;
    case "sample-newer-generating":
      response.newer = { id: "sample-generating-groups", status: "GENERATING" };
      return response;
    case "sample-newer-files":
      response.newer = { id: "sample-files-only", status: "GENERATING", files: true };
      return response;
    case "sample-files-only": {
      response.view.status = "GENERATING";
      response.view.readyAt = null;
      response.view.stats = null;
      response.view.progress = { phase: "plan", groupsDone: 0, groupsTotal: 0 };
      const { content: _content, validation: _validation, ...rest } = response;
      return rest;
    }
    case "sample-files-only-failed": {
      response.view.status = "FAILED";
      response.view.readyAt = null;
      response.view.stats = null;
      response.view.statusReason = "Runner exited with code 1";
      const { content: _content, ...rest } = response;
      return rest;
    }
    case "sample-superseded":
      response.view.status = "SUPERSEDED";
      response.capabilities = { ...response.capabilities, approve: false, adopt: false, comment: false, reply: true };
      response.newer = { id: "sample", status: "READY" };
      return response;
    case "sample-closed":
      response.view.status = "CLOSED";
      response.view.closedAt = "2026-11-05T02:23:00.000Z";
      response.mergeRequest.state = "merged";
      response.readOnly = true;
      response.expiresAt = "2026-12-05T02:23:00.000Z";
      response.capabilities = NONE;
      return response;
    case "sample-generating":
      response.view.status = "GENERATING";
      response.view.readyAt = null;
      response.view.stats = null;
      response.capabilities = NONE;
      return withoutContent(response);
    case "sample-planning":
      response.view.status = "GENERATING";
      response.view.readyAt = null;
      response.view.stats = null;
      response.view.progress = { phase: "plan", groupsDone: 0, groupsTotal: 0 };
      response.capabilities = NONE;
      return withoutContent(response);
    case "sample-generating-groups": {
      response.view.status = "GENERATING";
      response.view.readyAt = null;
      response.view.stats = null;
      const titles = ["撤销链接的服务端改动", "索引写入重试", "分享页前端", "数据库迁移", "权限调用方", "索引消费方", "回归测试", "文档与配置"];
      const status = (position: number) => (position === 1 ? "failed" : position < 2 ? "done" : position === 2 ? "running" : "pending") as "done" | "failed" | "running" | "pending";
      response.view.progress = {
        phase: "units",
        groupsDone: 2,
        groupsTotal: titles.length,
        groups: titles.map((title, position) => ({ groupId: `g${position + 1}`, title, status: status(position) })),
      };
      response.capabilities = NONE;
      return withoutContent(response);
    }
    case "sample-partial":
      return withPartial(response, 0);
    case "sample-partial-progress":
      return withPartial(response, Math.min(partialStep(id), FINISH_ORDER.length));
    case "sample-partial-closed":
      return withPartial(response, 1, "closed");
    case "sample-failed":
      response.view.status = "FAILED";
      response.view.statusReason = "服务端校验发现无法自动修正的问题";
      response.view.readyAt = null;
      response.capabilities = { ...NONE, regenerate: true };
      return {
        ...withoutContent(response),
        validation: {
          fatal: [{ rule: "V11.all_groups_failed", path: "groups", message: "全部 3 组的整理轮都失败了（演示），没有可发布的单元。" }],
          repairs: [],
          warnings: [],
        },
      };
    default:
      throw new ApiError(404, "review view not found");
  }
}

// ---------------------------------------------------------------------------
// In-memory comment backend
// ---------------------------------------------------------------------------

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Just enough Markdown for the sample: fenced blocks (suggestions shown as GitLab does), bold, code, links. */
function renderMarkdown(text: string): string {
  const blocks = text.split(/```/);
  return blocks
    .map((block, position) => {
      if (position % 2 === 1) {
        const [head, ...rest] = block.split("\n");
        const body = escapeHtml(rest.join("\n").replace(/\n$/, ""));
        return head?.startsWith("suggestion")
          ? `<div class="suggestion"><p><strong>建议的修改</strong></p><pre class="code highlight"><code>${body}</code></pre></div>`
          : `<pre class="code highlight"><code>${body}</code></pre>`;
      }
      return block
        .split(/\n{2,}/)
        .filter((paragraph) => paragraph.trim())
        .map(
          (paragraph) =>
            `<p>${escapeHtml(paragraph.trim())
              .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
              .replace(/`([^`]+)`/g, "<code>$1</code>")
              .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>')
              .replace(/\n/g, "<br>")}</p>`,
        )
        .join("");
    })
    .join("");
}

function note(id: string, author: string, body: string, at: string, extra: Partial<ReviewViewNote> = {}): ReviewViewNote {
  return {
    noteId: id,
    author: { username: author, name: author, bot: author === BOT },
    bodyHtml: renderMarkdown(body),
    body,
    createdAt: at,
    updatedAt: at,
    webUrl: `https://gitlab.example.com/acme/docs-app/-/merge_requests/318#note_${id}`,
    canEdit: author === ME.username,
    resolvable: true,
    resolved: false,
    awards: [],
    ...extra,
  };
}

function initialDiscussions(): ReviewViewDiscussion[] {
  const path = (value: string) => ({ oldPath: value, newPath: value });
  return [
    {
      discussionId: "d1bot",
      resolvable: true,
      resolved: false,
      outdated: false,
      anchor: { hunkId: "f3.h1", side: "new", line: 14, endLine: 15 },
      file: { fileId: "f3" },
      path: path("src/demo/part-391.ts"),
      notes: [
        note("101", BOT, "**辅助函数尚未获批**：请确认管理员撤销权限与已打开会话的行为符合 SHR-318。", "2026-11-05T02:10:00.000Z"),
        note("102", "wangbo", "补充：`assertCanManage` 对工作区管理员也放行。", "2026-11-05T02:14:00.000Z", { awards: [{ name: "thumbsup", count: 2, mine: true }, { name: "eyes", count: 1, mine: false }] }),
      ],
    },
    {
      discussionId: "d2own",
      resolvable: true,
      resolved: false,
      outdated: false,
      anchor: { hunkId: "f3.h1", side: "new", line: 16 },
      file: { fileId: "f3" },
      path: path("src/demo/part-391.ts"),
      notes: [note("201", ME.username, "我会补充撤销后继续访问的测试，并在这里贴出结果。", "2026-11-05T02:20:00.000Z")],
    },
    {
      discussionId: "d3resolved",
      resolvable: true,
      resolved: true,
      outdated: false,
      anchor: { hunkId: "f5.h1", side: "new", line: 16 },
      file: { fileId: "f5" },
      path: path("src/demo/part-393.tsx"),
      notes: [
        note("301", "wangbo", "已撤销时是否需要单独的页面？", "2026-11-05T01:40:00.000Z", { resolved: true }),
        note("302", ME.username, "加了 `<Revoked />`。", "2026-11-05T01:52:00.000Z", { resolved: true }),
      ],
    },
    {
      discussionId: "d4outdated",
      resolvable: true,
      resolved: false,
      outdated: true,
      file: { fileId: "f3" },
      path: path("src/demo/part-391.ts"),
      originalPosition: { oldPath: "src/demo/part-391.ts", newPath: "src/demo/part-391.ts", newLine: 21, headSha: OLD_SHA },
      notes: [note("401", "wangbo", "旧提交的访问检查是否需要与撤销事务保持一致？", "2026-11-04T09:05:00.000Z")],
    },
    {
      discussionId: "d5elsewhere",
      resolvable: false,
      resolved: false,
      outdated: true,
      path: { oldPath: "src/legacy/share.ts", newPath: null },
      originalPosition: { oldPath: "src/legacy/share.ts", oldLine: 8, headSha: OLD_SHA },
      notes: [note("501", "wangbo", "这个文件删掉后，旧的分享页入口还在吗？", "2026-11-04T08:30:00.000Z", { resolvable: false })],
    },
  ];
}

function initialDrafts(id: string): ReviewViewDraft[] {
  if (id !== "sample-review") return [];
  return [
    {
      draftId: "9001",
      body: "请补充撤销后已打开会话立即失效的回归用例。",
      anchor: { hunkId: "f5.h1", side: "new", line: 15, endLine: 16 },
      file: { fileId: "f5" },
      path: { oldPath: "src/demo/part-393.tsx", newPath: "src/demo/part-393.tsx" },
      outdated: false,
      resolveDiscussion: false,
    },
    { draftId: "9002", body: "同意，合并前补上。", discussionId: "d1bot", outdated: false, resolveDiscussion: false },
  ];
}

interface DevState {
  discussions: ReviewViewDiscussion[];
  drafts: ReviewViewDraft[];
  next: number;
  failOnce: Set<string>;
}

const backends = new Map<string, ReviewViewBackend>();

/** One backend per sample id, so polling and remounts keep what the user did. */
export function devBackend(id: string): ReviewViewBackend {
  const existing = backends.get(id);
  if (existing) return existing;
  const hoverSample = HOVER_SAMPLES.has(id);
  const fullDiff = hoverSample ? (structuredClone(orderSample) as unknown as ReviewViewResponse).diff! : id.startsWith("sample-large") ? { files: largeSample().files } : multi().diff!;
  const state: DevState = {
    discussions: id === "sample-single" || id.startsWith("sample-large") ? [] : initialDiscussions(),
    drafts: initialDrafts(id),
    next: 1000,
    failOnce: new Set(id === "sample-lazy" ? ["f6"] : id === "sample-hover-slow" ? [SLOW_HOVER_FAIL_ONCE] : []),
  };
  const fresh = () => String((state.next += 1));
  const discussion = (discussionId: string) => {
    const found = state.discussions.find((candidate) => candidate.discussionId === discussionId);
    if (!found) throw new ApiError(404, commentErrorMessage(404, { error: "gitlab_request_failed", gitlabStatus: 404, message: "404 Discussion Not Found" }));
    return found;
  };
  const noteOf = (noteId: string) => {
    for (const candidate of state.discussions) {
      const found = candidate.notes.find((entry) => entry.noteId === noteId);
      if (found) return { discussion: candidate, note: found };
    }
    throw new ApiError(404, commentErrorMessage(404, { error: "gitlab_request_failed", gitlabStatus: 404, message: "404 Note Not Found" }));
  };
  const now = () => new Date().toISOString();
  const addNote = (target: ReviewViewDiscussion, body: string) => {
    target.notes.push(note(fresh(), ME.username, body, now(), { resolvable: target.resolvable, resolved: target.resolved }));
  };
  // §19.3: comparisons over the view's own diff; the first read of each answers PENDING.
  const asked = new Set<string>();
  const viewDiff = () => devReviewView(id).diff!;
  const backend: ReviewViewBackend = {
    comparison: async (fromSha, toSha) => {
      await delay(300);
      const key = `${fromSha}..${toSha}`;
      if (!asked.has(key)) {
        asked.add(key);
        return { status: "PENDING" };
      }
      return devComparison(viewDiff(), fromSha, toSha);
    },
    comparisonFile: async (fromSha, toSha, fileId) => {
      await delay(300);
      const found = devComparisonFile(devComparison(viewDiff(), fromSha, toSha), fileId);
      if (!found) throw new ApiError(404, "review_view_file_not_found");
      return found;
    },
    file: async (fileId) => {
      await delay(id === "sample-hover-slow" ? SLOW_HOVER_FILE_MS : 700);
      if (state.failOnce.delete(fileId)) throw new ApiError(502, "GitLab 暂时不可用（演示：第一次加载失败）");
      const file = fullDiff.files.find((candidate) => candidate.fileId === fileId);
      if (!file) throw new ApiError(404, "review_view_file_not_found");
      if (hoverSample) return devHoverFile(id, file);
      return { fileId, hunks: structuredClone(file.hunks) as DiffHunk[] };
    },
    discussions: async () => {
      await delay(120);
      return { currentUser: ME, discussions: structuredClone(state.discussions) };
    },
    drafts: async () => structuredClone(state.drafts),
    comment: async ({ anchor, body, draft }): Promise<ReviewViewCommentResult> => {
      await delay(200);
      const hunk = anchor.hunkId
        ? fullDiff.files.flatMap((file) => file.hunks.map((candidate) => ({ file, hunk: candidate }))).find((entry) => entry.hunk.hunkId === anchor.hunkId)
        : undefined;
      const file = hunk?.file ?? (anchor.fileId ? fullDiff.files.find((candidate) => candidate.fileId === anchor.fileId) : undefined);
      const location = { file: { fileId: file?.fileId ?? "" }, path: { oldPath: file?.oldPath ?? null, newPath: file?.newPath ?? null } };
      if (draft) {
        const draftId = fresh();
        state.drafts.push({ draftId, body, anchor, ...location, outdated: false, resolveDiscussion: false });
        return { draft: true, draftId };
      }
      const discussionId = `d${fresh()}`;
      const created = note(fresh(), ME.username, body, now());
      state.discussions.push({ discussionId, resolvable: true, resolved: false, outdated: false, anchor, ...location, notes: [created] });
      return { draft: false, discussionId, noteId: created.noteId };
    },
    reply: async (discussionId, body, draft) => {
      await delay(200);
      const target = discussion(discussionId);
      if (draft) {
        const draftId = fresh();
        state.drafts.push({ draftId, body, discussionId, outdated: false, resolveDiscussion: false });
        return { draft: true, draftId };
      }
      addNote(target, body);
      return { draft: false, discussionId, noteId: target.notes.at(-1)!.noteId };
    },
    resolve: async (discussionId, resolved) => {
      await delay(150);
      const target = discussion(discussionId);
      target.resolved = resolved;
      target.notes.forEach((entry) => {
        entry.resolved = resolved;
      });
    },
    editNote: async (noteId, body) => {
      await delay(150);
      const { note: target } = noteOf(noteId);
      target.body = body;
      target.bodyHtml = renderMarkdown(body);
      target.updatedAt = now();
    },
    deleteNote: async (noteId) => {
      await delay(150);
      const { discussion: owner } = noteOf(noteId);
      owner.notes = owner.notes.filter((entry) => entry.noteId !== noteId);
      state.discussions = state.discussions.filter((candidate) => candidate.notes.length > 0);
    },
    editDraft: async (draftId, body) => {
      await delay(120);
      state.drafts = state.drafts.map((draft) => (draft.draftId === draftId ? { ...draft, body } : draft));
    },
    deleteDraft: async (draftId) => {
      await delay(120);
      state.drafts = state.drafts.filter((draft) => draft.draftId !== draftId);
    },
    publish: async () => {
      await delay(400);
      for (const draft of state.drafts) {
        if (draft.discussionId) {
          addNote(discussion(draft.discussionId), draft.body);
        } else if (draft.anchor) {
          state.discussions.push({
            discussionId: `d${fresh()}`,
            resolvable: true,
            resolved: false,
            outdated: false,
            anchor: draft.anchor,
            ...(draft.file ? { file: draft.file } : {}),
            path: draft.path ?? { oldPath: null, newPath: null },
            notes: [note(fresh(), ME.username, draft.body, now())],
          });
        }
      }
      // The optional summary becomes an MR-level note, which the diff never shows.
      state.drafts = [];
    },
    markdown: async (text) => {
      await delay(250);
      return renderMarkdown(text);
    },
    award: async (noteId, name, add) => {
      await delay(100);
      const { note: target } = noteOf(noteId);
      const existing = target.awards.find((award) => award.name === name);
      if (add) {
        if (existing) {
          if (!existing.mine) target.awards = target.awards.map((award) => (award.name === name ? { ...award, count: award.count + 1, mine: true } : award));
        } else {
          target.awards = [...target.awards, { name, count: 1, mine: true }];
        }
      } else if (existing?.mine) {
        target.awards = target.awards
          .map((award) => (award.name === name ? { ...award, count: award.count - 1, mine: false } : award))
          .filter((award) => award.count > 0);
      }
    },
    upload: (file, onProgress, signal) =>
      new Promise((resolve, reject) => {
        // GitLab's default attachment limit is 100 MB; the sample refuses above 5 MB to show the error path.
        if (file.size > 5 * 1024 * 1024) {
          const megabytes = (file.size / 1024 / 1024).toFixed(1);
          window.setTimeout(
            () =>
              reject(new ApiError(413, commentErrorMessage(413, { error: "gitlab_request_failed", gitlabStatus: 413, message: `File is too big (${megabytes}MiB). Max filesize: 5MiB.` }))),
            300,
          );
          return;
        }
        let percent = 0;
        const timer = window.setInterval(() => {
          percent = Math.min(100, percent + 20);
          onProgress(percent);
          if (percent === 100) {
            window.clearInterval(timer);
            const secret = Array.from({ length: 32 }, (_, position) => "0123456789abcdef"[(position * 7 + file.size) % 16]).join("");
            const url = `/uploads/${secret}/${encodeURIComponent(file.name)}`;
            resolve({ markdown: `[${file.name}](${url})`, url, alt: file.name });
          }
        }, 220);
        signal?.addEventListener("abort", () => {
          window.clearInterval(timer);
          reject(new ApiError(0, "已取消上传"));
        });
      }),
    // §15.1.4: the the compact sample sample's PNG; anything else fails like an unreadable blob.
    imageUrl: (fileId) => (id === "sample-small" && fileId === "f1" ? smallImage : `/dev-sample-missing/${fileId}.png`),
    // §18.9: the samples carry no file text, so unchanged lines are made up; a file of unknown length ends 40 lines after its last hunk.
    readLines: async (fileId, side, start, end) => {
      await delay(300);
      const file = (devReviewView(id).diff ?? fullDiff).files.find((candidate) => candidate.fileId === fileId);
      if (!file || file.binary) throw new ApiError(404, "review_view_file_not_found");
      const last = file.hunks[file.hunks.length - 1];
      const known = side === "old" ? file.oldLineCount : file.newLineCount;
      const totalLines = known ?? (last ? (side === "old" ? last.oldStart + last.oldLines : last.newStart + last.newLines) + 39 : 0);
      const from = Math.max(1, start);
      const to = Math.min(totalLines, end);
      // §18.8.17 full-file samples: code with types on it.
      const text = FULL_FILE_SAMPLES.has(id) && side === "new" ? devGapText : (line: number) => `// 未改动的第 ${line} 行（示例）`;
      const lines = Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => text(from + index));
      return { start: from, end: to, totalLines, lines };
    },
    // §18.8.14: hover samples answer from their fixture; the others have no index, so no def.
    definition: async (request) => {
      await delay(400);
      if (!HOVER_SAMPLES.has(id)) throw new ApiError(404, "没有定义位置");
      return devHoverDefinition((devReviewView(id).diff ?? fullDiff).files, request);
    },
    // §18.8.18: hover samples list the fixture's tokens on the same definition, plus two places outside the diff.
    references: async (request) => {
      await delay(350);
      if (!HOVER_SAMPLES.has(id)) throw new ApiError(404, "没有定义位置");
      return devHoverReferences(id, (devReviewView(id).diff ?? fullDiff).files, request);
    },
    lookup: async (request) => {
      await delay(300);
      if (!HOVER_SAMPLES.has(id)) return { httpStatus: 200, body: { status: "unavailable", reason: "这个开发样例没有按需查询" } };
      return devHoverLookup(id, (devReviewView(id).diff ?? fullDiff).files, request);
    },
    // §18.14.9: the cited lines from the diff's new side where a hunk has them, made up elsewhere; no lookups.
    evidenceSource: async (evidenceId, range) => {
      await delay(250);
      const response = devReviewView(id);
      const evidence = response.content?.evidence.find((entry) => entry.id === evidenceId);
      if (!evidence || evidence.kind !== "source") throw new ApiError(404, "evidence_not_found");
      const file = (response.diff ?? fullDiff).files.find((candidate) => candidate.newPath === evidence.path);
      const known = new Map<number, string>();
      for (const hunk of file?.hunks ?? []) for (const line of hunk.lines ?? []) if (line.newLine !== undefined) known.set(line.newLine, line.text);
      const endLine = Math.max(evidence.startLine, evidence.endLine ?? evidence.startLine);
      const totalLines = file?.newLineCount ?? Math.max(endLine + 40, ...known.keys());
      const from = Math.max(1, range?.start ?? evidence.startLine - 8);
      const to = Math.min(totalLines, range?.end ?? endLine + 8);
      const lines = Array.from({ length: Math.max(0, to - from + 1) }, (_, offset) => known.get(from + offset) ?? `// 未改动的第 ${from + offset} 行（示例）`);
      return {
        origin: file ? "diff" : "repo",
        path: evidence.path,
        side: "new",
        sha: response.view.headSha,
        ...(file ? { fileId: file.fileId } : {}),
        declStart: evidence.startLine,
        declEnd: endLine,
        nameLine: evidence.startLine,
        start: from,
        end: to,
        totalLines,
        lines,
        // Hover samples: the words look up through the dev lookup (its anchors are `dev|path|line`).
        ...(HOVER_SAMPLES.has(id) ? { at: `dev|${evidence.path}|${evidence.startLine}` } : {}),
      };
    },
    componentDoc: async (key) => {
      await delay(300);
      return devComponentDoc(key);
    },
    referenceSource: async (request) => {
      await delay(250);
      return devHoverReferenceSource(id, (devReviewView(id).diff ?? fullDiff).files, request);
    },
    saveViewer: async () => undefined,
    versions: async () => {
      await delay(150);
      if (COMPARE_SAMPLES.has(id)) return devVersions(id);
      // The other samples are the only version of their MR.
      const { view } = devReviewView(id);
      return [{ id, version: 1, generation: view.generation, headSha: view.headSha, status: view.status, createdAt: view.createdAt, readyAt: view.readyAt, units: view.stats?.units ?? null, current: true, expired: false, closedAt: view.closedAt ?? null }];
    },
    compare: (fromViewId) => devCompare(id, fromViewId),
    explain: () => devExplain(id),
    // §18.5 ④: the ordered sample has a real route table; the other samples have no code index.
    routes: async () => {
      await delay(200);
      if (id === "sample-order") return routes688 as unknown as ReviewViewRouteTable;
      return { status: "unavailable", reason: "这个开发样例没有代码索引", headSha: devReviewView(id).view.headSha, vue: [], permissionKeys: [], http: [] };
    },
  };
  backends.set(id, backend);
  return backend;
}
