import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import {
  PromptProvenancePanel,
  buildFunnelView,
  feSkillsStatusLabel,
  feSkillsStatusTone,
  promptBlockLabel,
  shortHash,
} from "../apps/web/src/components/PromptProvenancePanel.tsx";
import type { FeSkillsProbe, ReviewExtractionFunnel, Task } from "../apps/web/src/api.ts";
import { TaskDetail, tabAccessibleName } from "../apps/web/src/components/TaskDetail.tsx";
import { makeWebTask } from "./helpers/web-task.ts";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

describe("review extraction funnel presentation", () => {
  it("marks the parsed-blocks stage as an error when candidate blocks were dropped", () => {
    const view = buildFunnelView({ candidateBlocks: 7, parsedBlocks: 4, extractedComments: 4 });

    expect(view.hasParseLoss).toBe(true);
    expect(view.parseLoss).toBe(3);
    expect(view.stages.map((stage) => [stage.key, stage.tone])).toEqual([
      ["candidateBlocks", "normal"],
      ["parsedBlocks", "error"],
      ["extractedComments", "normal"],
    ]);
  });

  it("flags a 1/1/1 funnel as loss when the reporter counted a rejected comment", () => {
    // One block, one published comment, one comment whose body was written into
    // an unsupported field: block arithmetic sees nothing, the rejection count does.
    const view = buildFunnelView(
      { candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 },
      {
        kind: "schema",
        parseErrors: 0,
        schemaErrors: 1,
        rejectedComments: 1,
        details: [{ kind: "schema", message: "missing body", path: "comments.1.body" }],
        detectedAt: new Date(0).toISOString(),
      },
    );

    expect(view.hasParseLoss).toBe(true);
    expect(view.rejectedComments).toBe(1);
    expect(view.recoveredSchemaErrors).toBe(0);
    expect(view.stages.find((stage) => stage.key === "extractedComments")?.tone).toBe("error");
  });

  it("does not raise a false alarm when many blocks carry few comments", () => {
    // parsedBlocks > extractedComments purely because the units differ; the
    // reporter recorded no rejected comment, so this is not loss.
    const view = buildFunnelView(
      { candidateBlocks: 4, parsedBlocks: 4, extractedComments: 1 },
      {
        kind: "schema",
        parseErrors: 0,
        schemaErrors: 1,
        rejectedComments: 0,
        details: [{ kind: "schema", message: "missing category", path: "comments.0.category" }],
        detectedAt: new Date(0).toISOString(),
      },
    );

    expect(view.hasParseLoss).toBe(false);
    expect(view.recoveredSchemaErrors).toBe(1);
    expect(view.stages.find((stage) => stage.key === "extractedComments")?.tone).toBe("normal");
  });

  it("falls back to the block heuristic only for pre-counting records without the field", () => {
    // discussion e47552e6: the reporter now ALWAYS writes rejectedComments,
    // so an ABSENT field means "old record, rejections unknown" — only then may
    // the view fall back to parsedBlocks - extractedComments. The identical
    // funnel with an explicit 0 must stay neutral, which is exactly the
    // distinction the always-present field buys.
    const legacy = buildFunnelView(
      { candidateBlocks: 4, parsedBlocks: 4, extractedComments: 1 },
      {
        kind: "schema",
        parseErrors: 0,
        schemaErrors: 1,
        details: [{ kind: "schema", message: "missing category", path: "comments.0.category" }],
        detectedAt: new Date(0).toISOString(),
      },
    );
    const counted = buildFunnelView(
      { candidateBlocks: 4, parsedBlocks: 4, extractedComments: 1 },
      {
        kind: "schema",
        parseErrors: 0,
        schemaErrors: 1,
        rejectedComments: 0,
        details: [{ kind: "schema", message: "missing category", path: "comments.0.category" }],
        detectedAt: new Date(0).toISOString(),
      },
    );

    expect(legacy.hasParseLoss).toBe(true);
    expect(counted.hasParseLoss).toBe(false);
  });

  it("keeps a lossless funnel neutral", () => {
    const view = buildFunnelView({ candidateBlocks: 4, parsedBlocks: 4, extractedComments: 4 });

    expect(view.hasParseLoss).toBe(false);
    expect(view.parseLoss).toBe(0);
    expect(view.stages.every((stage) => stage.tone === "normal")).toBe(true);
    expect(view.stages.every((stage) => stage.dropped === 0)).toBe(true);
  });

  it("does not treat comment-level filtering after parsing as an error", () => {
    const view = buildFunnelView({ candidateBlocks: 5, parsedBlocks: 5, extractedComments: 2 });

    expect(view.hasParseLoss).toBe(false);
    const extracted = view.stages.find((stage) => stage.key === "extractedComments");
    // `parsedBlocks - extractedComments` subtracts comments from BLOCKS and so
    // counts nothing real: five blocks each reporting "no issues" would render
    // as a 5-comment loss. Only a reporter-recorded rejection is shown.
    expect(extracted).toMatchObject({ dropped: 0, tone: "normal" });
  });

  it("shows a comment drop only when the reporter recorded rejected comments", () => {
    const view = buildFunnelView(
      { candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 },
      {
        kind: "schema",
        parseErrors: 0,
        schemaErrors: 0,
        rejectedComments: 2,
        details: [],
        detectedAt: new Date(0).toISOString(),
      },
    );

    const extracted = view.stages.find((stage) => stage.key === "extractedComments");
    expect(extracted).toMatchObject({ dropped: 2, tone: "error" });
  });

  it("reports no drop for a clean block that found nothing to comment on", () => {
    const view = buildFunnelView({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 0 });

    expect(view.hasParseLoss).toBe(false);
    expect(view.stages.every((stage) => stage.dropped === 0)).toBe(true);
    expect(view.stages.every((stage) => stage.tone === "normal")).toBe(true);
  });

  it("never reports negative loss when a stage count exceeds the previous one", () => {
    const view = buildFunnelView({ candidateBlocks: 1, parsedBlocks: 3, extractedComments: 9 });

    expect(view.hasParseLoss).toBe(false);
    expect(view.stages.every((stage) => stage.dropped >= 0)).toBe(true);
  });
});

describe("prompt provenance panel rendering", () => {
  it("renders funnel counters and flags the parse loss with the themed error class", () => {
    const html = renderToStaticMarkup(
      createElement(PromptProvenancePanel, {
        task: makeTask({ reviewExtractionFunnel: funnel({ candidateBlocks: 9, parsedBlocks: 5, extractedComments: 5 }) }),
      }),
    );

    expect(html).toContain("评审提取漏斗");
    expect(html).toContain("候选块");
    expect(html).toContain("已解析块");
    expect(html).toContain("提取评论");
    expect(html).toContain("funnel-stage error");
    expect(html).toContain("provenance-flag error");
    expect(html).toContain("4 个候选块未解析");
    // The error style must come from theme variables, never a hard-coded colour.
    expect(html).not.toMatch(/color:\s*(red|#f00)/i);
  });

  it("renders a lossless funnel without any error styling", () => {
    const html = renderToStaticMarkup(
      createElement(PromptProvenancePanel, {
        task: makeTask({ reviewExtractionFunnel: funnel({ candidateBlocks: 3, parsedBlocks: 3, extractedComments: 3 }) }),
      }),
    );

    expect(html).not.toContain("funnel-stage error");
    expect(html).toContain("无解析丢失");
  });

  it("alerts on schema-failed blocks even when every candidate parsed", () => {
    // JSON.parse succeeded but the payload failed the review schema: the
    // candidate/parsed gap is zero, yet the comments were dropped.
    const html = renderToStaticMarkup(
      createElement(PromptProvenancePanel, {
        task: makeTask({
          reviewExtractionFunnel: funnel({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 0 }),
          reviewParseFailure: {
            kind: "schema",
            parseErrors: 0,
            schemaErrors: 1,
            details: [{ kind: "schema", message: "missing required field", path: "comments.0.category" }],
            detectedAt: new Date(0).toISOString(),
          },
        }),
      }),
    );

    expect(html).toContain("1 个块未通过评审协议校验");
    expect(html).not.toContain("无解析丢失");
    expect(html).toContain("funnel-stage error");
    expect(html).toContain("comments.0.category");
    expect(html).toContain("missing required field");
  });

  it("treats compensated schema drift as a neutral notice, not loss", () => {
    // schemaErrors recorded, but extraction compensated (missing category
    // still yielded a comment): candidate=parsed=extracted. No error styling,
    // no loss wording — just a muted protocol-drift notice.
    const html = renderToStaticMarkup(
      createElement(PromptProvenancePanel, {
        task: makeTask({
          reviewExtractionFunnel: funnel({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 }),
          reviewParseFailure: {
            kind: "schema",
            parseErrors: 0,
            schemaErrors: 1,
            details: [{ kind: "schema", message: "missing category", path: "comments.0.category" }],
            detectedAt: new Date(0).toISOString(),
          },
        }),
      }),
    );

    expect(html).toContain("1 个块存在协议偏差（已兼容提取）");
    expect(html).not.toContain("未通过评审协议校验");
    expect(html).not.toContain("funnel-stage error");
    expect(html).not.toContain("provenance-flag error");
  });

  it("renders prompt composition blocks with labels, ids, hashes and the legacy-skill-pack hit flag", () => {
    const html = renderToStaticMarkup(
      createElement(PromptProvenancePanel, {
        task: makeTask({
          promptComposition: {
            blocks: [
              { id: "header", hash: "a".repeat(64) },
              { id: "skill-prompt", hash: "b".repeat(64) },
              { id: "brand-new-block", hash: "c".repeat(64) },
            ],
            promptHash: "d".repeat(64),
            feSkillsSnapshotHit: true,
          },
        }),
      }),
    );

    expect(html).toContain("提示词构成");
    expect(html).toContain("提示头部");
    expect(html).toContain("技能索引");
    // Unknown block ids stay visible instead of vanishing behind a label lookup.
    expect(html).toContain("brand-new-block");
    expect(html).toContain("a".repeat(12));
    expect(html).toContain("d".repeat(12));
    // "未命中 legacy-skill-pack 快照" contains "命中 legacy-skill-pack 快照" as a substring, so
    // a bare toContain cannot tell the two states apart. Anchor on the ">"
    // that closes the preceding element instead: in the hit case the text
    // starts the node, in the miss case it is preceded by "未". The closing
    // "</span>" is deliberately NOT part of the anchor — the flag now carries
    // a trailing <HelpHint> button, so the text is no longer the last child.
    expect(html).toContain(">命中 legacy-skill-pack 快照");
    expect(html).not.toContain("未命中 legacy-skill-pack 快照");
  });

  it("renders a skipped block as not-injected, naming the owning skill (#61)", () => {
    const html = renderToStaticMarkup(
      createElement(PromptProvenancePanel, {
        task: makeTask({
          promptComposition: {
            blocks: [{ id: "header", hash: "a".repeat(64) }],
            promptHash: "d".repeat(64),
            feSkillsSnapshotHit: true,
            // The directory is degraded (a sibling's reference is missing)
            // while the fix skill itself is available — the case where
            // feSkillsStatus alone cannot explain the skip.
            feSkillsStatus: "degraded",
            skippedBlocks: [
              {
                id: "commitlint-commit-instructions",
                verdict: "available",
                ownedBy: "gl-fix-mr-comments",
                reason: "owned by the `/gl-fix-mr-comments` legacy-skill-pack skill (capability `fix-methodology`)",
              },
            ],
          },
        }),
      }),
    );

    // The skip is affirmative, not an absence: an auditor can see WHICH block
    // was withheld, by WHOM, and under which per-skill verdict.
    expect(html).toContain("提交信息规范");
    expect(html).toContain("commitlint-commit-instructions");
    expect(html).toContain("已交由 /gl-fix-mr-comments 承接");
    expect(html).toContain("available");
    expect(html).toContain("未注入");
    expect(html).toContain("prompt-block skipped");
    expect(html).not.toContain("该任务未记录提示词块。");
  });

  it("renders nothing extra when no block was skipped", () => {
    const html = renderToStaticMarkup(
      createElement(PromptProvenancePanel, {
        task: makeTask({
          promptComposition: {
            blocks: [{ id: "header", hash: "a".repeat(64) }],
            promptHash: "d".repeat(64),
            feSkillsSnapshotHit: true,
          },
        }),
      }),
    );

    expect(html).not.toContain("prompt-block skipped");
    expect(html).not.toContain("未注入");
  });

  it("reports a missed legacy-skill-pack snapshot", () => {
    const html = renderToStaticMarkup(
      createElement(PromptProvenancePanel, {
        task: makeTask({
          promptComposition: { blocks: [], promptHash: "e".repeat(64), feSkillsSnapshotHit: false },
        }),
      }),
    );

    expect(html).toContain("未命中 legacy-skill-pack 快照");
    expect(html).toContain("该任务未记录提示词块。");
  });

  it("falls back to an empty state when the task recorded neither field", () => {
    const html = renderToStaticMarkup(createElement(PromptProvenancePanel, { task: makeTask({}) }));

    expect(html).toContain("该任务未记录提示词构成与评审提取漏斗。");
    expect(html).not.toContain("funnel-stage");
    expect(html).not.toContain("prompt-block");
  });

  it("shortens hashes and labels known prompt blocks", () => {
    expect(shortHash("f".repeat(64))).toHaveLength(12);
    expect(promptBlockLabel("final-output-instructions")).toBe("输出语言约定");
    // Blocks the server tracks must be registered here, or the panel falls
    // back to the raw English id.
    expect(promptBlockLabel("artifact-workspace")).toBe("制品源清单");
    expect(promptBlockLabel("unknown-block")).toBe("unknown-block");
    expect(promptBlockLabel("routed-skill")).toBe("槽位技能 / 方法论说明");
  });

  it("shows the slot-bound skill and its outcome instead of the legacy-skill-pack flag", () => {
    const used = renderToStaticMarkup(createElement(PromptProvenancePanel, {
      task: makeTask({
        promptComposition: {
          blocks: [],
          promptHash: "e".repeat(64),
          routedSkill: { role: "review", skill: "go-skills:go-review", packageSha: "a".repeat(40), outcome: "used" },
        },
      }),
    }));
    expect(used).toContain("review 槽位 · go-skills:go-review @ aaaaaaaaaaaa · 已接管方法");
    expect(used).not.toContain("legacy-skill-pack");
    expect(used).not.toContain("自定义补充");

    const supplemented = renderToStaticMarkup(createElement(PromptProvenancePanel, {
      task: makeTask({
        promptComposition: {
          blocks: [],
          promptHash: "e".repeat(64),
          routedSkill: { role: "review", kind: "skill", skill: "go-skills:go-review", packageSha: "a".repeat(40), hasText: true, outcome: "used" },
        },
      }),
    }));
    expect(supplemented).toContain("review 槽位 · go-skills:go-review @ aaaaaaaaaaaa + 自定义补充 · 已接管方法");

    const none = renderToStaticMarkup(createElement(PromptProvenancePanel, {
      task: makeTask({ promptComposition: { blocks: [], promptHash: "e".repeat(64) } }),
    }));
    expect(none).toContain("未绑定槽位技能，使用通用方法");
  });

  it("names a slot text methodology by the layer that set it, not as a skill (D17)", () => {
    const render = (skill: string) => renderToStaticMarkup(createElement(PromptProvenancePanel, {
      task: makeTask({
        promptComposition: {
          blocks: [],
          promptHash: "e".repeat(64),
          routedSkill: { role: "review", kind: "text", skill, outcome: "used" },
        },
      }),
    }));
    expect(render("text:project:7")).toContain("review 槽位 · 槽位方法论：来自项目层的文本");
    expect(render("text:group:fe/infra")).toContain("槽位方法论：来自 group fe/infra 的文本");
    expect(render("text:system")).toContain("槽位方法论：来自系统层的文本");
    expect(render("text:system")).not.toContain("text:system");
  });
});

describe("task detail provenance tab alert accessibility", () => {
  it("names the tab with the alert reason and shows a non-colour warning glyph", () => {
    const html = renderTaskDetail(funnel({ candidateBlocks: 9, parsedBlocks: 5, extractedComments: 5 }));

    expect(html).toContain('aria-label="溯源（存在未解析候选块）"');
    expect(html).toContain("tab-alert-icon");
    // The alert must not degrade to a colour-only dot.
    expect(html).not.toContain("tab-dot alert");
  });

  it("keeps the normal provenance tab name free of alert wording", () => {
    const html = renderTaskDetail(funnel({ candidateBlocks: 5, parsedBlocks: 5, extractedComments: 5 }));

    expect(html).toContain('aria-label="溯源"');
    expect(html).not.toContain("存在未解析候选块");
    expect(html).not.toContain("tab-alert-icon");
  });

  it("labels tabs without an alert flag by their plain label", () => {
    expect(tabAccessibleName("溯源")).toBe("溯源");
    expect(tabAccessibleName("溯源", false)).toBe("溯源");
    expect(tabAccessibleName("溯源", true)).toBe("溯源（存在未解析候选块）");
    expect(tabAccessibleName("Provenance", true, 2, "en")).toBe("Provenance 2 (Unparsed candidate blocks)");
  });

  it("includes the visible count badge in the tab's accessible name", () => {
    expect(tabAccessibleName("技能", false, 3)).toBe("技能 3");
    expect(tabAccessibleName("技能", false, 0)).toBe("技能");

    const task = makeTask({});
    const skills = [1, 2, 3].map((n) => ({
      id: `skill-${n}`,
      taskId: task.id,
      name: `skill-${n}`,
      source: "global" as const,
      contentHash: "f".repeat(64),
      content: "# skill\n",
      createdAt: new Date(0).toISOString(),
    }));
    const html = renderToStaticMarkup(
      createElement(TaskDetail, {
        detail: { task, logs: [], skills },
        logs: [],
        selectedTask: task,
        loading: false,
        rerunInProgress: false,
        onCancelTask: () => {},
        onRerunTask: () => {},
      }),
    );
    expect(html).toContain('aria-label="技能 3"');
  });
});

describe("legacy-skill-pack probe presentation", () => {
  const hashA = "1111111111111111111111111111111111111111111111111111111111111111";
  const hashB = "2222222222222222222222222222222222222222222222222222222222222222";

  function renderProbe(probe: FeSkillsProbe, promptComposition?: Task["promptComposition"]): string {
    return renderToStaticMarkup(
      createElement(PromptProvenancePanel, { task: makeTask({ feSkillsProbe: probe, promptComposition }) }),
    );
  }

  it("renders an available probe with the probed dir and full, selectable content hashes", () => {
    const html = renderProbe({
      status: "available",
      dir: "/opt/legacy-skill-pack",
      missing: [],
      skills: [
        { name: "gl-review-mr", contentHash: hashA, capabilities: ["emit-ci-agent"] },
        { name: "gl-plan-issue", contentHash: hashB },
      ],
      probedAt: new Date(0).toISOString(),
    });

    expect(html).toContain("legacy-skill-pack 探针");
    expect(html).toContain(">legacy-skill-pack 可用</span>");
    expect(html).toContain("/opt/legacy-skill-pack");
    expect(html).toContain("gl-review-mr");
    expect(html).toContain("emit-ci-agent");
    expect(html).toContain("无声明能力");
    // Element text, not a title= attribute: a hash you cannot select is a hash
    // you cannot paste into a comparison.
    expect(html).toContain(`>${hashA}<`);
    expect(html).toContain(`>${hashB}<`);
    expect(html).not.toContain("缺失");
  });

  it("renders a degraded probe and names what was missing", () => {
    const html = renderProbe({
      status: "degraded",
      dir: "/opt/legacy-skill-pack",
      missing: ["skill-md:unreadable:plugins/gl/skills/gl-review-mr/SKILL.md"],
      skills: [{ name: "gl-plan-issue", contentHash: hashA }],
      probedAt: new Date(0).toISOString(),
    });

    expect(html).toContain(">legacy-skill-pack 降级</span>");
    expect(html).not.toContain("legacy-skill-pack 可用");
    expect(html).toContain("skill-md:unreadable:plugins/gl/skills/gl-review-mr/SKILL.md");
  });

  it("renders an unavailable probe with its error and no skills", () => {
    const html = renderProbe({
      status: "unavailable",
      dir: "/opt/legacy-skill-pack",
      missing: ["legacy-skill-pack-dir:/opt/legacy-skill-pack"],
      skills: [],
      probeError: "ENOENT: no such file or directory",
      probedAt: new Date(0).toISOString(),
    });

    expect(html).toContain(">legacy-skill-pack 不可用</span>");
    expect(html).toContain("ENOENT: no such file or directory");
    expect(html).toContain("legacy-skill-pack-dir:/opt/legacy-skill-pack");
    expect(html).toContain("该任务未匹配到任何 legacy-skill-pack 技能。");
  });

  it("reports an unconfigured plugin dir instead of leaving the row blank", () => {
    const html = renderProbe({
      status: "unavailable",
      missing: ["legacy-skill-pack-dir:not-configured"],
      skills: [],
      probedAt: new Date(0).toISOString(),
    });

    expect(html).toContain("未配置 the legacy skill directory");
  });

  it("renders no legacy-skill-pack probe section for a task that never recorded one", () => {
    const html = renderToStaticMarkup(
      createElement(PromptProvenancePanel, {
        task: makeTask({
          promptComposition: { blocks: [], promptHash: "e".repeat(64), feSkillsSnapshotHit: false },
        }),
      }),
    );

    expect(html).not.toContain("legacy-skill-pack 探针");
    expect(html).not.toContain("legacy-skill-pack 不可用");
    expect(html).not.toContain("legacy-skill-pack 可用");
    expect(html).not.toContain("legacy-skill-pack 降级");
    expect(html).not.toContain("状态未知");
  });

  it("reports probe availability separately from the prompt's snapshot hit", () => {
    // Structural, not hypothetical: the probe runs on every task while the
    // project skill scan is gated on isFeSkillsTask(), so available + no
    // snapshot is the normal state of a non-legacy-skill-pack trigger.
    const html = renderProbe(
      {
        status: "available",
        dir: "/opt/legacy-skill-pack",
        missing: [],
        skills: [{ name: "gl-review-mr", contentHash: hashA }],
        probedAt: new Date(0).toISOString(),
      },
      { blocks: [], promptHash: "e".repeat(64), feSkillsSnapshotHit: false },
    );

    expect(html).toContain("未命中 legacy-skill-pack 快照");
    expect(html).toContain(">legacy-skill-pack 可用</span>");
    expect(html).toContain("探针可用，但该触发类型未向提示词注入 legacy-skill-pack 快照。");
  });

  it("stays silent about the snapshot when the prompt did inject one", () => {
    const html = renderProbe(
      {
        status: "available",
        dir: "/opt/legacy-skill-pack",
        missing: [],
        skills: [{ name: "gl-review-mr", contentHash: hashA }],
        probedAt: new Date(0).toISOString(),
      },
      { blocks: [], promptHash: "e".repeat(64), feSkillsSnapshotHit: true },
    );

    expect(html).not.toContain("探针可用，但该触发类型未向提示词注入");
  });

  it("names an unrecognised persisted status and fails its tone closed", () => {
    // prisma-store's feSkillsProbeFromJson validates `status` only as a string.
    const html = renderProbe({
      status: "partial" as FeSkillsProbe["status"],
      dir: "/opt/legacy-skill-pack",
      missing: [],
      skills: [],
      probedAt: new Date(0).toISOString(),
    });

    expect(html).toContain("legacy-skill-pack 状态未知（partial）");
    expect(html).toContain("provenance-flag error");
    expect(feSkillsStatusLabel("partial")).toBe("legacy-skill-pack 状态未知（partial）");
    expect(feSkillsStatusTone("partial")).toBe("error");
    expect(feSkillsStatusTone("available")).toBe("ok");
    expect(feSkillsStatusTone("degraded")).toBe("muted");
    expect(feSkillsStatusTone("unavailable")).toBe("error");
  });

  it("renders the probed time through the app's time formatter, not as raw ISO", () => {
    const probedAt = new Date(0).toISOString();
    const html = renderProbe({ status: "available", dir: "/d", missing: [], skills: [], probedAt });

    expect(html).not.toContain(probedAt);
    expect(html).toContain("探测时间");
  });

  it("marks the provenance tab for a task that only recorded a probe", () => {
    const task = makeTask({
      feSkillsProbe: { status: "available", dir: "/d", missing: [], skills: [], probedAt: new Date(0).toISOString() },
    });
    const html = renderToStaticMarkup(
      createElement(TaskDetail, {
        detail: { task, logs: [], skills: [] },
        logs: [],
        selectedTask: task,
        loading: false,
        rerunInProgress: false,
        onCancelTask: () => {},
        onRerunTask: () => {},
      }),
    );

    expect(html).toContain("tab-dot");
    // Negative control: a task with none of the provenance fields has no dot,
    // so the assertion above cannot pass off some other tab's dot.
    const bare = renderToStaticMarkup(
      createElement(TaskDetail, {
        detail: { task: makeTask({}), logs: [], skills: [] },
        logs: [],
        selectedTask: makeTask({}),
        loading: false,
        rerunInProgress: false,
        onCancelTask: () => {},
        onRerunTask: () => {},
      }),
    );
    expect(bare).not.toContain("tab-dot");
  });
});

function renderTaskDetail(reviewExtractionFunnel: ReviewExtractionFunnel): string {
  const task = makeTask({ reviewExtractionFunnel });
  return renderToStaticMarkup(
    createElement(TaskDetail, {
      detail: { task, logs: [], skills: [] },
      logs: [],
      selectedTask: task,
      loading: false,
      rerunInProgress: false,
      onCancelTask: () => {},
      onRerunTask: () => {},
    }),
  );
}

function funnel(value: ReviewExtractionFunnel): ReviewExtractionFunnel {
  return value;
}

function makeTask(
  patch: Partial<
    Pick<Task, "promptComposition" | "reviewExtractionFunnel" | "reviewParseFailure" | "feSkillsProbe">
  >,
): Task {
  return makeWebTask({ status: "COMPLETED", ...patch });
}
