import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { DiffFile, DiffSnapshot } from "../packages/shared/src/index.ts";

import { fileTypeIcon, renamedFrom, splitForEllipsis } from "../apps/web/src/views/review/navigation.ts";
import { FileTree, placeFileTreeCard } from "../apps/web/src/views/review/ReviewSidebar.tsx";

/**
 * §13.4.2 the file view's tree rows: type glyphs, names cut so the end
 * survives, a rename's struck-through previous name, and the hover card's
 * placement. Markup is rendered on the server (no effects run).
 */

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};
const { MemoryRouter } = require("../apps/web/node_modules/react-router-dom/dist/main.js") as { MemoryRouter: unknown };

function file(fileId: string, change: DiffFile["change"], oldPath: string | null, newPath: string | null, extra: Partial<DiffFile> = {}): DiffFile {
  return {
    fileId,
    oldPath,
    newPath,
    change,
    binary: false,
    generated: false,
    additions: 1,
    deletions: 0,
    hunks: [{ hunkId: `${fileId}.h1` }],
    truncated: false,
    oldLineCount: null,
    newLineCount: null,
    ...extra,
  } as unknown as DiffFile;
}

describe("file tree rows (§13.4.2)", () => {
  it("picks a glyph by extension", () => {
    expect(fileTypeIcon("ResourceConfig.vue")).toBe("file-vue");
    expect(fileTypeIcon("api.TS")).toBe("file-ts");
    expect(fileTypeIcon("SharePage.tsx")).toBe("file-ts");
    expect(fileTypeIcon("list.json")).toBe("file-json");
    expect(fileTypeIcon("README.md")).toBe("file-md");
    expect(fileTypeIcon("catalog.generated.yaml")).toBe("file-yaml");
    expect(fileTypeIcon("Dockerfile")).toBe("file");
    expect(fileTypeIcon(".gitignore")).toBe("file");
  });

  it("keeps the extension, or the last folder, out of the cut", () => {
    expect(splitForEllipsis("CreateModelService.vue", "file")).toEqual({ head: "CreateModelService", tail: ".vue" });
    expect(splitForEllipsis("Dockerfile", "file")).toEqual({ head: "Dockerfile", tail: "" });
    expect(splitForEllipsis(".gitignore", "file")).toEqual({ head: ".gitignore", tail: "" });
    expect(splitForEllipsis("en-US/views/model-service", "dir")).toEqual({ head: "en-US/views", tail: "/model-service" });
    expect(splitForEllipsis("locales", "dir")).toEqual({ head: "locales", tail: "" });
  });

  it("shows a rename's old file name, or the old path where only the folder changed", () => {
    expect(renamedFrom(file("f1", "renamed", "a/components/ResourceQuotaTip.vue", "a/components/QuotaHint.vue"))).toBe("ResourceQuotaTip.vue");
    expect(renamedFrom(file("f2", "renamed", "a/create/hooks/useQuota.ts", "a/create/composables/useQuota.ts"))).toBe("hooks/useQuota.ts");
    expect(renamedFrom(file("f3", "modified", "a/x.ts", "a/x.ts"))).toBeNull();
    expect(renamedFrom(file("f4", "added", null, "a/y.ts"))).toBeNull();
  });

  it("renders folders, change letters, a rename's two rows and the generated badge", () => {
    const diff = {
      files: [
        file("f1", "renamed", "src/components/ResourceQuotaTip.vue", "src/components/QuotaHint.vue", { additions: 3, deletions: 3 }),
        file("f2", "deleted", "src/legacy/Old.vue", null, { additions: 0, deletions: 131 }),
        file("f3", "added", null, "src/components/New.vue", { additions: 46 }),
        file("f4", "modified", "catalog.generated.yaml", "catalog.generated.yaml", { generated: true, additions: 34, deletions: 12 }),
      ],
    } as unknown as DiffSnapshot;
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(FileTree, { diff, viewed: new Set(["f1.h1"]), selectedFileId: "f3", fileHref: (id: string) => `?view=files&file=${id}&from=a` })),
    );
    // Folders first, GitLab order: src/components (New, QuotaHint), src/legacy, then the root file.
    const order = [...html.matchAll(/file=(f\d)/g)].map((match) => match[1]);
    expect(order).toEqual(["f3", "f1", "f2", "f4"]);
    expect(html).toContain('<del class="rv-tree-previous" translate="no">ResourceQuotaTip.vue</del>');
    expect(html).toContain('aria-label="重命名"');
    expect(html).toContain('aria-label="删除"');
    expect(html).toContain('aria-label="新增"');
    // Zero sides are left out: the deletion shows only −131, the addition only +46.
    expect(html).toContain('<span class="rv-tree-del">−131</span>');
    expect(html).not.toContain(">+0<");
    expect(html).not.toContain(">−0<");
    // The generated file: badge, no 已看 indicator; the renamed one is fully seen.
    expect(html).toContain("生成");
    expect(html.match(/aria-label="已看/g)).toHaveLength(3);
    expect(html).toContain('aria-label="已看 1/1"');
    expect(html).toContain('aria-current="page"');
  });

  it("places the hover card right of the sidebar, inside the viewport", () => {
    const viewport = { width: 1440, height: 900 };
    expect(placeFileTreeCard({ row: { top: 500, bottom: 530 }, sidebarRight: 278 }, { width: 400, height: 250 }, viewport)).toEqual({ left: 284, top: 500 });
    // Near the bottom: pulled up so the whole card shows.
    expect(placeFileTreeCard({ row: { top: 800, bottom: 830 }, sidebarRight: 278 }, { width: 400, height: 250 }, viewport)).toEqual({ left: 284, top: 642 });
    // A narrow screen: kept inside the right edge.
    expect(placeFileTreeCard({ row: { top: 100, bottom: 130 }, sidebarRight: 300 }, { width: 400, height: 200 }, { width: 375, height: 700 })).toEqual({ left: 8, top: 100 });
  });
});
