import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { NormalizedUnit, ReviewViewResponse, VerifiedEvidence } from "../packages/shared/src/index.ts";
import { indexReview } from "../apps/web/src/views/review/model.ts";
import { unitNumbers } from "../apps/web/src/views/review/readability.ts";
import { AssessmentTag, OverviewPage, SideNote } from "../apps/web/src/views/review/ReadabilityViews.tsx";
import { ReviewSidebar } from "../apps/web/src/views/review/ReviewSidebar.tsx";
import { SelfAssessmentCard } from "../apps/web/src/views/review/UnitPanel.tsx";

/**
 * docs/design/review-view-design.md §18.12.5: the agent's self-assessment as
 * the console renders it — the tags, the unit page's card, the sidebar's
 * 审阅进度, the overview's counts and the guide's side notes — and that no
 * page wording lets a reader skip a unit.
 */

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};
const { MemoryRouter } = require("../apps/web/node_modules/react-router-dom/dist/main.js") as { MemoryRouter: unknown };

const sample = (): ReviewViewResponse =>
  JSON.parse(readFileSync(new URL("../apps/web/src/views/review/fixtures/sample-review-view.json", import.meta.url), "utf8")) as ReviewViewResponse;

const FORBIDDEN = ["可跳过", "无需人工", "agent 已审", "需要你决定 ·"];

const render = (element: unknown) => renderToStaticMarkup(createElement(MemoryRouter, null, element));

function setup() {
  const response = sample();
  const content = response.content!;
  const diff = response.diff!;
  const evidenceById = new Map<string, VerifiedEvidence>(content.evidence.map((item) => [item.id, item]));
  const unit = (id: string) => content.units.find((candidate) => candidate.unitId === id)!;
  return { response, content, diff, index: indexReview(diff, content), evidenceById, unit };
}

/** The same sample as a view stored before §18.12: tiers, no self-assessment. */
function oldView() {
  const s = setup();
  const tiers: Record<string, NormalizedUnit["tier"]> = { u1: "human", u2: "human", u3: "human", u4: "suggested", u5: "agentic" };
  for (const unit of s.content.units) {
    if (unit.tier === "static") continue;
    unit.tier = tiers[unit.unitId]!;
    unit.tierReason = "只是测试与小型辅助函数，agent 已审阅，无需人工审阅。";
    delete unit.selfAssessment;
  }
  return s;
}

const tag = (unit: NormalizedUnit, short = false) => renderToStaticMarkup(createElement(AssessmentTag, { unit, short }));

describe("self-assessment tag", () => {
  it("shows the agent's level, 未自评 or 生成, short in the sidebar with the full words as a hint", () => {
    const { unit } = setup();
    expect(tag(unit("u3"))).toContain("agent：确定有问题");
    expect(tag(unit("u3"))).toContain("rv-assess-defect");
    expect(tag(unit("u1"))).toContain("agent：觉得有问题");
    expect(tag(unit("u4"), true)).toContain(">没发现问题<");
    expect(tag(unit("u4"), true)).toContain("agent：没发现问题");
    expect(tag(unit("u6"))).toContain("生成");
    expect(tag({ ...unit("u5"), selfAssessment: undefined, tier: "agentic" })).toContain("未自评");
  });
});

describe("unit page: agent 自评 card", () => {
  const card = (unit: NormalizedUnit) => {
    const { evidenceById } = setup();
    return render(createElement(SelfAssessmentCard, { unit, evidenceById, onOpenEvidence: () => {} }));
  };

  it("shows a clean reason with the reminder that the diff still needs reading", () => {
    const html = card(setup().unit("u5"));
    expect(html).toContain("只调整目录页面的测试与小型辅助函数。");
    expect(html).toContain("这是 agent 对自己结论的判断，仍需你看过 diff。");
    expect(html).not.toContain("服务端调整");
  });

  it("shows what the server changed, and no reminder once the level is not clean", () => {
    const unit = setup().unit("u2");
    unit.selfAssessment = {
      level: "concern",
      reason: "看过了，没问题。",
      evidenceIds: ["e4"],
      adjusted: { from: "clean", reasons: ["有 1 条未完成的验收项", "有风险标签 race"] },
    };
    const html = card(unit);
    expect(html).toContain("服务端调整：agent 原自评『没发现问题』 —— 有 1 条未完成的验收项；有风险标签 race");
    expect(html).toContain("rv-evidence-chips");
    expect(html).not.toContain("仍需你看过 diff");
  });

  it("says when the agent gave none, and why a view or unit has none", () => {
    const unit = setup().unit("u2");
    unit.selfAssessment = { level: "concern", reason: "agent 没有给出自评，按『觉得有问题』处理。", evidenceIds: [], adjusted: { from: null, reasons: ["agent 没有给出自评"] } };
    expect(card(unit)).toContain("服务端调整：agent 没有给出自评 —— agent 没有给出自评");
    const old = { ...unit, tier: "agentic" as const, selfAssessment: undefined };
    expect(card(old)).toContain("生成这个视图时还没有 agent 自评");
    expect(card({ ...old, tier: "human" as const, synthetic: true as const })).toContain("这个单元由服务端生成");
  });
});

describe("sidebar: 审阅进度", () => {
  const sidebar = (s: ReturnType<typeof setup>, decided: string[]) =>
    render(createElement(ReviewSidebar, {
      view: s.response.view,
      content: s.content,
      diff: s.diff,
      index: s.index,
      tab: "units",
      current: null,
      home: true,
      homeHref: "/reviews/x",
      layout: "units",
      numbers: unitNumbers(s.content),
      selectedFileId: null,
      decided: new Set(decided),
      viewed: new Set<string>(),
      depth: "explained",
      expanded: new Set<string>(),
      onToggleGroup: () => {},
    }));

  it("counts every non-generated unit, one bit each, and tags each row", () => {
    const html = sidebar(setup(), ["u4"]);
    expect(html).toContain("审阅进度");
    // §18.13.4: 已看完 counts decided units too.
    expect(html).toContain("1 个单元已看完，共 5 个");
    expect(html.match(/<i( class="rv-done")?><\/i>/g)).toHaveLength(5);
    expect(html).toContain(">确定有问题<");
    expect(html).toContain(">没发现问题<");
    for (const word of FORBIDDEN) expect(html).not.toContain(word);
  });

  it("counts an old view's agentic units too, and labels them 未自评", () => {
    const html = sidebar(oldView(), []);
    expect(html).toContain("0 个单元已看完，共 5 个");
    expect(html.match(/>未自评</g)).toHaveLength(5);
    for (const word of FORBIDDEN) expect(html).not.toContain(word);
  });
});

describe("overview and guide", () => {
  const overview = (s: ReturnType<typeof setup>) =>
    render(createElement(OverviewPage, {
      content: s.content,
      diff: s.diff,
      index: s.index,
      numbers: unitNumbers(s.content),
      depth: "explained",
      mergeRequestWebUrl: "https://gitlab.example.com/g/p/-/merge_requests/1",
      evidenceById: s.evidenceById,
      onOpenEvidence: () => {},
    }));

  it("counts units by self-assessment, says every unit is to be read, and never「已处理」", () => {
    const html = overview(setup());
    expect(html).toMatch(/<dt>agent：确定有问题<\/dt><dd>1<\/dd>/);
    expect(html).toMatch(/<dt>agent：觉得有问题<\/dt><dd>2<\/dd>/);
    expect(html).toMatch(/<dt>agent：没发现问题<\/dt><dd>2<\/dd>/);
    expect(html).toMatch(/<dt>未自评<\/dt><dd>0<\/dd>/);
    expect(html).toContain("自评只代表 agent 对自己结论的把握，每个单元都要看。");
    for (const word of [...FORBIDDEN, "已由 agent 和工具处理"]) expect(html).not.toContain(word);
  });

  it("opens side notes of defect and concern units; a clean one stays one line with its tag", () => {
    const { unit } = setup();
    const note = (item: NormalizedUnit) => render(createElement(SideNote, { unit: item, number: 1, depth: "explained", richText: () => null }));
    expect(note(unit("u3"))).toContain('aria-expanded="true"');
    expect(note(unit("u1"))).toContain('aria-expanded="true"');
    const clean = note(unit("u4"));
    expect(clean).toContain('aria-expanded="false"');
    expect(clean).toContain(">没发现问题<");
  });
});

describe("overview table: 自评 column width", () => {
  const css = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");
  const overview = () => {
    const s = setup();
    return render(createElement(OverviewPage, {
      content: s.content,
      diff: s.diff,
      index: s.index,
      numbers: unitNumbers(s.content),
      depth: "explained",
      mergeRequestWebUrl: "https://gitlab.example.com/g/p/-/merge_requests/1",
      evidenceById: s.evidenceById,
      onOpenEvidence: () => {},
    }));
  };
  const cells = (html: string) => [...html.matchAll(/<span role="cell"><span class="rv-tier-tag rv-assess[^"]*"[^>]*>(.*?)<\/span><\/span>/g)].map((match) => match[0]);

  it("sizes the column by its widest tag, never a width left over from the tier tags", () => {
    const rule = css.match(/\.review-view \.rv-unit-map\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toContain("grid-template-columns:58px minmax(0,1fr) repeat(5,max-content) minmax(0,214px)");
    expect(css).toMatch(/\.review-view \.rv-unit-map-row\{[^}]*grid-template-columns:subgrid/);
    expect(css).toMatch(/\.review-view \.rv-role-tag,\.review-view \.rv-tier-tag\{[^}]*white-space:nowrap/);
    expect(css).not.toMatch(/rv-unit-map-row\{[^}]*\b104px\b/);
  });

  it("keeps 改动量 and 文件 at narrow widths, dropping 结论 and 风险 (and 角色 on phones)", () => {
    const narrow = css.slice(css.indexOf("@media (max-width:1100px){"));
    expect(narrow).toContain(".review-view .rv-unit-map{grid-template-columns:50px minmax(0,1fr) repeat(4,max-content)}");
    expect(narrow).toContain(".review-view .rv-unit-map-row>span:nth-child(n+7){display:none}");
    const phone = css.slice(css.indexOf("@media (max-width:600px){\n  /* Phones: 角色"));
    expect(phone).toContain(".review-view .rv-unit-map{grid-template-columns:44px minmax(0,1fr) repeat(3,max-content);column-gap:10px}");
    expect(phone).toContain(".review-view .rv-unit-map-row>span:nth-child(3){display:none}");
  });

  it("shows the full words on wide screens, without a tooltip that repeats them", () => {
    const html = cells(overview()).join("\n");
    expect(html).toContain(">agent：确定有问题</span>");
    expect(html).toContain(">agent：觉得有问题</span>");
    expect(html).not.toContain("data-tip");
  });

  it("drops「agent：」at ≤ 1100 px and keeps the full words in the tooltip", () => {
    const globals = globalThis as { window?: unknown };
    const saved = globals.window;
    globals.window = { matchMedia: (query: string) => ({ matches: query === "(max-width: 1100px)", addEventListener() {}, removeEventListener() {} }) };
    try {
      const html = cells(overview()).join("\n");
      expect(html).toContain('data-tip="agent：确定有问题">确定有问题</span>');
      expect(html).toContain('data-tip="agent：觉得有问题">觉得有问题</span>');
      expect(html).not.toContain(">agent：");
    } finally {
      globals.window = saved;
    }
  });
});
