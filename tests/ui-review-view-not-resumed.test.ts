// Phase 2 2.3-7: the unit header's「本次没有续接评审会话：<原因>」, rendered from generationInfo.notResumed (server
// side: tests/review-view-resume-reason.test.ts, tests/review-view-api.test.ts). Renders the real UnitPanel with the
// synthetic sample, as tests/ui-review-view-self-assessment.test.ts does; nothing is mocked.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { ReviewViewResponse, VerifiedEvidence } from "../packages/shared/src/index.ts";
import { unitNumbers } from "../apps/web/src/views/review/readability.ts";
import { UnitPanel } from "../apps/web/src/views/review/UnitPanel.tsx";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};
const { MemoryRouter } = require("../apps/web/node_modules/react-router-dom/dist/main.js") as { MemoryRouter: unknown };

function panel(notResumedReason: string | undefined): string {
  const response = JSON.parse(readFileSync(new URL("../apps/web/src/views/review/fixtures/sample-review-view.json", import.meta.url), "utf8")) as ReviewViewResponse;
  const content = response.content!;
  const unit = content.units.find((candidate) => candidate.tier !== "static")!;
  const noop = () => {};
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(UnitPanel, {
    unit, units: content.units, content, numbers: unitNumbers(content), depth: "explained", agent: "codex",
    viewTaskId: "view-task-1", notResumedReason,
    evidenceById: new Map<string, VerifiedEvidence>(content.evidence.map((item) => [item.id, item])),
    regenerate: { enabled: true }, openAdopt: { enabled: true },
    onRegenerate: noop, onOpenEvidence: noop, onOpenAdopt: noop, onJump: noop, onOpenFile: noop, projectUrl: "https://gitlab.example/group/app",
  })));
}

describe("the unit header says why a view on AX did not resume its review's session (2.3-7)", () => {
  it("shows the server's explanation beside the view task", () => {
    expect(panel("评审与本次使用的凭证不同")).toContain("本次没有续接评审会话：评审与本次使用的凭证不同");
  });

  it("shows nothing without one (every Docker view, and a view that resumed)", () => {
    expect(panel(undefined)).not.toContain("本次没有续接评审会话");
  });
});
