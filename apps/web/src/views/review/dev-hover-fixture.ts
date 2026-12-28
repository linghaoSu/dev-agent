/**
 * Dev-only §18.8 samples on the ordered sample (`sample-order`), reached only
 * through `dev-fixture.ts` (itself behind `import.meta.env.DEV`):
 *
 *   /reviews/sample-hover              READY · hover ready: underlines + cards on
 *                                      useScopedPermissions.ts (f54, unit ①) and
 *                                      WorkspaceRoutePermissionGuard.vue (f18), a new
 *                                      error on f18 L22 and a warning on f54 L17,
 *                                      overview「本次新增 3 个编译问题」
 *   /reviews/sample-hover-lazy         same, with diffLinesOmitted (one request per file for lines + hover)
 *   /reviews/sample-hover-pending      「类型信息生成中，稍后刷新页面即可查看 · 刷新」; 刷新 after ~10 s loads the types.
 *                                      §18.8.4 hovering a word opens「类型信息生成中…」; kept open, it turns
 *                                      into the real card by itself (the page reads the view every 5 s)
 *   /reviews/sample-hover-incremental  §18.8.4 a server writing per file: pending for ~25 s, but
 *                                      useScopedPermissions.ts (f54) is written after ~6 s (half its
 *                                      tokens first, `hoverPending`, the rest 3 s later) and
 *                                      WorkspaceRoutePermissionGuard.vue (f18) after ~12 s; a card open on
 *                                      them turns real while the toolbar still says「生成中」
 *   /reviews/sample-hover-slow         §18.8.4 ready, but each file's slice takes ~4 s (skeleton card), and
 *                                      useScopedPermissions.ts (f54) fails once (「类型信息加载失败」+ 重试)
 *   /reviews/sample-hover-unavailable  「类型信息不可用：依赖安装失败…」
 *   /reviews/sample-hover-partial      「类型信息部分可用」, three files tagged「无类型信息」
 *   /reviews/sample-hover-go           f54 turned into a Go test (synthetic regression case): hovering
 *                                      CatalogProbeRequest shows an older index's
 *                                      one-line protobuf struct (froze the page for ~11 s
 *                                      before the Go grammar patch), the last line the
 *                                      gopls-style declaration the extractor prints now
 *   /reviews/sample-hover-old-partial  §18.8.15 new side ready, 「删除行的类型信息部分可用：…」
 *   /reviews/sample-hover-full         §18.8.17 whole-file types: an expanded unchanged line (§18.9) of any
 *                                      file reads `const scopedN = useScopedPermissions(loadPermissions);`
 *                                      and hovers (and drills into LoadPermissions) like a context line
 *   /reviews/sample-hover-full-partial same, plus「未改动行的类型信息部分可用：…」under the toolbar
 *   /reviews/sample-hover-docs         §18.8.21 f34 (DatasetVolumeList.vue) L212–223: hover <demo-dropdown-item>
 *                                      and its :disabled / color / @click for the「类型 | 文档」tabs; D opens the docs.
 *   /reviews/sample-hover-docs-none    same tokens, the library has no llms.txt: the empty states.
 *   /reviews/sample-hover-full-pending §18.8.17 pending ~20 s: every file's diff lines are written after
 *                                      ~3 s (`hoverPendingUnchanged`), its unchanged lines after ~12 s;
 *                                      an expanded line's word shows「类型信息生成中…」until then
 *
 * §18.8.15: every ready sample also has `oldTokens` on the deleted lines of
 * AppIndex.vue (f32), useWorkspace.ts (f20) and RouterNav.vue (f53).
 *
 * The synthetic hover and diagnostics fixture includes an edited line.
 */

import { reviewFileDefinition } from "@ci-agent/shared";
import type {
  DiffFile,
  ReviewViewComponentDoc,
  ReviewViewDefinitionSource,
  ReviewViewFileResponse,
  ReviewViewHoverDef,
  ReviewViewHoverDiagnosticRef,
  ReviewViewHoverFile,
  ReviewViewHoverOutsideDiagnostic,
  ReviewViewHoverRef,
  ReviewViewHoverSummary,
  ReviewViewHoverSymbol,
  ReviewViewLookupRequest,
  ReviewViewLookupResponse,
  ReviewViewReferences,
  ReviewViewResponse,
} from "@ci-agent/shared";

import { DefinitionUnavailableError, ReferencesUnavailableError, type ReviewViewDefinitionRequest } from "../../api.ts";
import hoverSample from "./fixtures/hover-sample.json";
import { hoverLanguage } from "./hover.ts";

export const HOVER_SAMPLES = new Set([
  "sample-hover",
  "sample-hover-lazy",
  "sample-hover-pending",
  "sample-hover-unavailable",
  "sample-hover-partial",
  "sample-hover-superseded",
  "sample-hover-go",
  "sample-hover-old-partial",
  "sample-hover-slow",
  "sample-hover-incremental",
  "sample-hover-full",
  "sample-hover-full-partial",
  "sample-hover-full-pending",
  "sample-hover-docs",
  "sample-hover-docs-none",
]);

/** §18.8.17 samples whose expanded unchanged lines are code with types. */
export const FULL_FILE_SAMPLES = new Set(["sample-hover-full", "sample-hover-full-partial", "sample-hover-full-pending"]);
/** sample-hover-full-pending: diff lines written, unchanged lines written, index final (ms after the page session starts). */
const FULL_PENDING_DIFF_MS = 3_000;
const FULL_PENDING_UNCHANGED_MS = 12_000;
const FULL_PENDING_FINAL_MS = 20_000;

const GAP_NAME = "useScopedPermissions";
const GAP_ARG = "loadPermissions";
/** §18.8.17 the made-up text of an unchanged line of a full-file sample. */
export function devGapText(line: number): string {
  return `  const scoped${line} = ${GAP_NAME}(${GAP_ARG});`;
}

/** The tokens of `devGapText` on every unchanged line of `file` (up to `totalLines`), with synthetic type signatures. */
function gapTokens(file: DiffFile, totalLines: number): ReviewViewHoverFile["tokens"] {
  const shown = new Set<number>();
  for (const hunk of file.hunks) for (let line = hunk.newStart; line < hunk.newStart + hunk.newLines; line += 1) shown.add(line);
  const call = { hover: `const ${GAP_NAME}: (load: () => string[]) => string[]` };
  const arg = { hover: `(parameter) ${GAP_ARG}: () => string[]` };
  const tokens: ReviewViewHoverFile["tokens"] = [];
  for (let line = 1; line <= totalLines; line += 1) {
    if (shown.has(line)) continue;
    const text = devGapText(line);
    const at = (word: string) => text.indexOf(word) + 1;
    tokens.push({ line, col: at(`scoped${line}`), len: `scoped${line}`.length, hover: `const scoped${line}: ReturnType<typeof ${GAP_NAME}>` });
    tokens.push({ ...call, line, col: at(GAP_NAME), len: GAP_NAME.length });
    tokens.push({ ...arg, line, col: at(`(${GAP_ARG}`) + 1, len: GAP_ARG.length });
  }
  return tokens;
}

/** A full-file sample's file length, as the dev `readLines` reports it. */
function devTotalLines(file: DiffFile): number {
  const last = file.hunks[file.hunks.length - 1];
  return file.newLineCount ?? (last ? last.newStart + last.newLines + 39 : 0);
}

/** sample-hover-incremental: when each file's slice is written (ms after the page session starts), and when the index is final. */
const INCREMENTAL_WRITTEN: Record<string, number> = { f54: 6_000, f18: 12_000 };
const INCREMENTAL_FINAL_MS = 25_000;

/** §18.8.4 sample-hover-slow: how long a file's slice takes, and the file whose first read fails. */
export const SLOW_HOVER_FILE_MS = 4_000;
export const SLOW_HOVER_FAIL_ONCE = "f54";

interface HoverFixture {
  source: Record<string, { tool: string; version: string }>;
  files: Record<string, ReviewViewHoverFile>;
  demoLine: { fileId: string; line: number; text: string };
  outside: ReviewViewHoverOutsideDiagnostic[];
}

const FIXTURE = hoverSample as unknown as HoverFixture;
const PENDING_MS = 10_000;
const pendingSince = new Map<string, number>();

/** sample-hover-pending: pending for the first ~10 s of the page session, then ready. */
function pendingNow(id: string): boolean {
  return sinceStart(id) < (id === "sample-hover-incremental" ? INCREMENTAL_FINAL_MS : PENDING_MS);
}

function sinceStart(id: string): number {
  const started = pendingSince.get(id) ?? Date.now();
  pendingSince.set(id, started);
  return Date.now() - started;
}

/** The demo edit on f18 L22 (`.has` → `.permissions`), so the TS2345 bar has its cause on screen. */
export function withDemoLine(files: DiffFile[]): DiffFile[] {
  const { fileId, line, text } = FIXTURE.demoLine;
  return files.map((file) =>
    file.fileId !== fileId
      ? file
      : { ...file, hunks: file.hunks.map((hunk) => ({ ...hunk, ...(hunk.lines ? { lines: hunk.lines.map((entry) => (entry.newLine === line && entry.kind !== "del" ? { ...entry, text } : entry)) } : {}) })) },
  );
}

function summaryOf(id: string, response: ReviewViewResponse): ReviewViewHoverSummary {
  const headSha = response.view.headSha;
  const paths = new Map(response.diff!.files.map((file) => [file.fileId, file.newPath ?? file.oldPath ?? file.fileId]));
  const diagnostics: ReviewViewHoverDiagnosticRef[] = Object.entries(FIXTURE.files).flatMap(([fileId, file]) =>
    file.diagnostics.map((diagnostic) => ({ ...diagnostic, fileId, path: paths.get(fileId) ?? fileId })),
  );
  const base: ReviewViewHoverSummary = {
    status: "ready",
    source: FIXTURE.source,
    headSha,
    newDiagnostics: diagnostics.length + FIXTURE.outside.length,
    newDiagnosticsOutsideDiff: FIXTURE.outside.length,
    diagnostics,
    outsideDiffDiagnostics: FIXTURE.outside,
    unindexedFiles: [],
    indexedFileIds: [...Object.keys(FIXTURE.files), ...Object.keys(OLD_HOVERS)],
    updatedAt: "2026-11-10T08:00:00.000Z",
    oldSide: { status: "ready" },
  };
  switch (id) {
    case "sample-hover-pending":
    case "sample-hover-incremental":
      return pendingNow(id)
        ? { ...base, status: "pending", newDiagnostics: 0, newDiagnosticsOutsideDiff: 0, diagnostics: [], outsideDiffDiagnostics: [], indexedFileIds: [], updatedAt: "2026-11-10T07:59:00.000Z" }
        : base;
    case "sample-hover-unavailable":
      return {
        ...base,
        status: "unavailable",
        reason: "依赖安装失败：pnpm install 退出码 1（ERR_PNPM_FETCH_401 GET https://registry.example.invalid/@example-ui%2Fextend: Unauthorized）",
        newDiagnostics: 0,
        newDiagnosticsOutsideDiff: 0,
        diagnostics: [],
        outsideDiffDiagnostics: [],
        indexedFileIds: [],
      };
    case "sample-hover-partial": {
      const missing = ["f8", "f57", "f32"].map((fileId) => ({ fileId, path: paths.get(fileId) ?? fileId, reason: "索引超过 5 MB 上限，未计算" }));
      return { ...base, status: "partial", reason: "索引超过 5 MB 上限，3 个文件没有类型信息", unindexedFiles: missing };
    }
    case "sample-hover-old-partial":
      return { ...base, oldSide: { status: "partial", reason: "预算内只补全了部分删除行（2 个文件）" } };
    case "sample-hover-full":
    case "sample-hover-full-partial":
    case "sample-hover-full-pending": {
      // §18.8.17 every TS / Vue file has a slice now: its unchanged lines' tokens.
      const all = response.diff!.files.filter((file) => file.newPath && hoverLanguage(file.newPath)).map((file) => file.fileId);
      const full = { ...base, indexedFileIds: [...new Set([...base.indexedFileIds, ...all])] };
      if (id === "sample-hover-full") return { ...full, fullFile: { status: "ready" } };
      if (id === "sample-hover-full-partial") return { ...full, fullFile: { status: "partial", reason: "1 个文件超过 5000 行，未改动行没有类型信息" } };
      const since = sinceStart(id);
      if (since >= FULL_PENDING_FINAL_MS) return { ...full, fullFile: { status: "ready" } };
      const pending = { ...full, status: "pending" as const, newDiagnostics: 0, newDiagnosticsOutsideDiff: 0, diagnostics: [], outsideDiffDiagnostics: [], updatedAt: "2026-11-10T07:59:00.000Z" };
      return since >= FULL_PENDING_DIFF_MS ? { ...pending, diffFinalFileIds: all } : { ...pending, indexedFileIds: [] };
    }
    case "sample-hover-docs":
      return {
        ...base,
        indexedFileIds: [...base.indexedFileIds, DOCS_FILE_ID],
        componentDocs: { packages: [{ package: "@example-ui/core", status: "ready", source: "configured", url: "http://docs.example.internal/llms.txt" }] },
      };
    case "sample-hover-docs-none":
      return {
        ...base,
        indexedFileIds: [...base.indexedFileIds, DOCS_FILE_ID],
        componentDocs: { packages: [{ package: "@example-ui/core", status: "none", reason: "@example-ui/core 没有提供 llms.txt" }] },
      };
    default:
      return base;
  }
}

// ---------------------------------------------------------------------------
// §18.8.21 sample-hover-docs: a component tag and its attributes (made-up documentation)
// ---------------------------------------------------------------------------

const DOCS_FILE_ID = "f34";
const DOCS_KEY = "@example-ui/core@1.38.0#DemoDropdownItem";
const DOCS_TAG = "demo-dropdown-item";
const DOCS_DEF = { path: "dist/components/dropdown/dropdown-item.vue.d.ts", line: 1, external: "@example-ui/core@1.38.0" };
const DOCS_CARD = {
  component: "DemoDropdownItem",
  package: "@example-ui/core",
  title: "Dropdown",
  summary: "下拉菜单里的一项（示例文档，非组件库原文）",
  // §18.8.21 a sub-component: its table is「Dropdown Item Props」on Dropdown's page.
  parent: { title: "Dropdown", via: "heading" as const, section: true as const },
  props: [
    { label: "disabled", names: ["disabled"], type: "Boolean", default: "false", description: "禁用这一项，点击不触发 `click`" },
    { label: "v-model:active-key/active-key", names: ["activeKey"], type: "string | number", default: "''", description: "当前高亮的一项，可双向绑定" },
    { label: "mode", names: ["mode"], type: "'normal' | 'compact' | 'custom'", default: "'normal'", description: "这一项的间距模式：compact 为 4px 的上下间距，normal 为最常规的 8px，custom 不设间距由调用方决定" },
    { label: "color", names: ["color"], type: "String", default: "''", options: "red, blue", description: "文字颜色，危险操作用 red" },
    { label: "icon", names: ["icon"], type: "String", description: "左侧图标名" },
  ],
  events: [{ label: "click", names: ["click"], params: "(event: MouseEvent)", description: "点击这一项时触发" }],
  slots: [{ label: "default", names: ["default"], description: "这一项的内容" }],
  source: { kind: "configured" as const, url: "http://docs.example.internal/components/dropdown.md" },
};
const DOCS_PAGE: ReviewViewComponentDoc = {
  ...DOCS_CARD,
  blocks: [
    { kind: "paragraph", text: "下拉菜单，配合 `demo-dropdown-menu` 与 `demo-dropdown-item` 使用。（示例文档）" },
    { kind: "heading", level: 2, text: "Usage" },
    { kind: "code", lang: "vue", text: '<demo-dropdown>\n  <template #menu>\n    <demo-dropdown-menu>\n      <demo-dropdown-item @click="edit">编辑</demo-dropdown-item>\n    </demo-dropdown-menu>\n  </template>\n</demo-dropdown>' },
    { kind: "heading", level: 2, text: "Spec" },
    { kind: "table", header: ["name", "type", "default", "options", "description"], rows: DOCS_CARD.props.map((row) => [row.label, row.type, row.default ?? "", row.options ?? "", row.description]) },
    { kind: "heading", level: 3, text: "Event" },
    { kind: "table", header: ["name", "description"], rows: [["click", "点击这一项时触发"]] },
    { kind: "note", text: "另有 6 段代码未列出，见文档站" },
  ],
};

function docsSlice(id: string): ReviewViewHoverFile {
  const doc = id === "sample-hover-docs" ? { doc: DOCS_KEY } : {};
  const tag = (line: number) => ({ line, col: 8, len: DOCS_TAG.length, hover: "组件 DemoDropdownItem（@example-ui/core）", def: DOCS_DEF, component: { name: "DemoDropdownItem", package: "@example-ui/core", ...doc } });
  const member = (line: number, col: number, len: number, kind: "prop" | "event", name: string, hover: string) => ({
    line,
    col,
    len,
    hover,
    def: { ...DOCS_DEF, path: "dist/components/dropdown/props.d.ts", line: 12 },
    member: { name: "DemoDropdownItem", package: "@example-ui/core", kind, member: name, ...doc },
  });
  return {
    tokens: [
      tag(212),
      member(213, 10, 8, "prop", "disabled", "(property) disabled?: boolean | undefined"),
      member(214, 10, 5, "event", "click", "(property) onClick?: ((event: MouseEvent) => any) | undefined"),
      tag(221),
      member(222, 9, 5, "prop", "color", "(property) color?: string | undefined"),
      member(223, 10, 8, "prop", "disabled", "(property) disabled?: boolean | undefined"),
    ],
    diagnostics: [],
    ...(id === "sample-hover-docs" ? { componentDocs: { [DOCS_KEY]: DOCS_CARD } } : {}),
  };
}

/** §18.8.21 `GET …/component-docs/:key` of a docs sample. */
export function devComponentDoc(key: string): ReviewViewComponentDoc {
  if (key !== DOCS_KEY) throw new Error("文档不在了");
  return structuredClone(DOCS_PAGE);
}

// ---------------------------------------------------------------------------
// sample-hover-go
// ---------------------------------------------------------------------------

const GO_FILE_ID = "f54";
const GO_PATH = "demo/catalog/probe_request_test.go";
const GO_LINES = [
  "package v1alpha1",
  "",
  'import "testing"',
  "",
  "func TestFormInitializationClusterQuery(t *testing.T) {",
  '\trequest := &CatalogProbeRequest{Workspace: 42, Cluster: new("member-a"), Source: &CatalogProbeRequest_ProfileLabel{ProfileLabel: "optimized"}}',
  "\tif err := request.ValidateAll(); err != nil {",
  "\t\tt.Fatal(err)",
  "\t}",
  "}",
  "",
  "var _ = CatalogProbeRequest{}",
];
/** What an index built before the fix stored: go/types' one-line struct (synthetic protobuf shape). */
const GO_ONE_LINE_REQUEST =
  'type CatalogProbeRequest struct{state protoimpl.MessageState "protogen:\\"open.v1\\""; Workspace int32 "protobuf:\\"varint,1,opt,name=workspace,proto3\\" json:\\"workspace,omitempty\\""; Stack common.CatalogKind "protobuf:\\"varint,2,opt,name=stack,proto3,enum=demo.catalog.CatalogKind\\" json:\\"stack,omitempty\\""; EntryMode common.EntryMode "protobuf:\\"varint,3,opt,name=entry_mode,json=entryMode,proto3,enum=demo.catalog.EntryMode\\" json:\\"entry_mode,omitempty\\""; Version string "protobuf:\\"bytes,4,opt,name=version,proto3\\" json:\\"version,omitempty\\""; Source isCatalogProbeRequest_Source "protobuf_oneof:\\"source\\""; Cluster *string "protobuf:\\"bytes,7,opt,name=cluster,proto3,oneof\\" json:\\"cluster,omitempty\\""; unknownFields protoimpl.UnknownFields; sizeCache protoimpl.SizeCache}';
const GO_ONE_LINE_TEMPLATE =
  'type CatalogProbeRequest_ProfileLabel struct{ProfileLabel string "protobuf:\\"bytes,5,opt,name=profile_label,json=profileLabel,proto3,oneof\\""}';
/** What `ci-agent-goindex` prints now (gopls' gofmt'ed declaration). */
const GO_DECLARATION = [
  "type CatalogProbeRequest struct {",
  "\tstate              protoimpl.MessageState              `protogen:\"open.v1\"`",
  "\tWorkspace          int32                               `protobuf:\"varint,1,opt,name=workspace,proto3\" json:\"workspace,omitempty\"`",
  "\tStack              common.CatalogKind               `protobuf:\"varint,2,opt,name=stack,proto3,enum=demo.catalog.CatalogKind\" json:\"stack,omitempty\"`",
  "\tVersion            string                              `protobuf:\"bytes,4,opt,name=version,proto3\" json:\"version,omitempty\"`",
  "\tSource             isCatalogProbeRequest_Source `protobuf_oneof:\"source\"`",
  "\tunknownFields      protoimpl.UnknownFields",
  "\tsizeCache          protoimpl.SizeCache",
  "}",
].join("\n");
const GO_DEF = { path: "demo/catalog/probe_request.pb.go", line: 4469 };

/** f54's rows carry the Go test instead of the TS composable (rows past the test stay empty). */
function asGoFile(file: DiffFile): DiffFile {
  if (file.fileId !== GO_FILE_ID) return file;
  let row = 0;
  return {
    ...file,
    newPath: GO_PATH,
    hunks: file.hunks.map((hunk) => ({ ...hunk, ...(hunk.lines ? { lines: hunk.lines.map((entry) => ({ ...entry, text: GO_LINES[row++] ?? "" })) } : {}) })),
  };
}

function goToken(line: number, name: string, hover: string, nth = 0) {
  const text = GO_LINES[line - 1]!;
  let at = -1;
  for (let seen = 0; seen <= nth; seen += 1) at = text.indexOf(name, at + 1);
  return { line, col: at + 1, len: name.length, hover, def: GO_DEF };
}

const GO_SLICE: ReviewViewHoverFile = {
  tokens: [
    goToken(6, "request", "var request *CatalogProbeRequest"),
    goToken(6, "CatalogProbeRequest", GO_ONE_LINE_REQUEST),
    goToken(6, "CatalogProbeRequest_ProfileLabel", GO_ONE_LINE_TEMPLATE),
    goToken(7, "ValidateAll", "func (m *CatalogProbeRequest) ValidateAll() error"),
    goToken(12, "CatalogProbeRequest", GO_DECLARATION),
  ],
  diagnostics: [],
};

/** `response` is a fresh copy of the the ordered sample sample. */
export function devHoverView(id: string, response: ReviewViewResponse): ReviewViewResponse {
  const result: ReviewViewResponse = { ...response, view: { ...response.view, id }, diff: { ...response.diff!, files: withDemoLine(response.diff!.files) } };
  result.hover = summaryOf(id, result);
  if (id === "sample-hover-superseded") {
    // §18.8.3: a historical view. The sample still sends its index, as a row the cleanup has not reached would, so the page's own gate shows.
    result.view = { ...result.view, status: "SUPERSEDED" };
    result.newer = { id: "sample-hover", status: "READY" };
  }
  if (id === "sample-hover-go") {
    result.diff = { ...result.diff!, files: result.diff!.files.map(asGoFile) };
    result.hover = { ...result.hover, source: { ...result.hover.source, go: { tool: "go/types", version: "go1.27.1" } } };
  }
  if (id === "sample-hover-lazy") {
    result.diffLinesOmitted = true;
    result.diff = { ...result.diff!, files: result.diff!.files.map((file) => ({ ...file, hunks: file.hunks.map(({ lines: _lines, ...hunk }) => hunk) })) };
  }
  return result;
}

/** `GET …/files/:fileId` for a hover sample: the lines, and the slice once the index is final. */
export function devHoverFile(id: string, file: DiffFile): ReviewViewFileResponse {
  const [withLine] = withDemoLine(id === "sample-hover-go" ? [asGoFile(file)] : [file]);
  if (id === "sample-hover-incremental" && pendingNow(id)) {
    // §18.8.4 a per-file server: a written file's slice while the index is still pending. Each file first
    // gets half its new-side tokens (`hoverPending`), the rest and its deleted lines 3 s later.
    const written = INCREMENTAL_WRITTEN[file.fileId];
    const elapsed = sinceStart(id);
    const own = FIXTURE.files[file.fileId];
    if (written === undefined || elapsed < written || !own) return { fileId: file.fileId, hunks: structuredClone(withLine!.hunks), hoverPending: true };
    const slice = withOldTokens(withDrillDown(structuredClone(own)), withLine!)!;
    const partly = elapsed < written + 3_000;
    return { fileId: file.fileId, hunks: structuredClone(withLine!.hunks), hover: partly ? { ...slice, tokens: slice.tokens.slice(0, Math.ceil(slice.tokens.length / 2)), oldTokens: [] } : slice, ...(partly ? { hoverPending: true as const } : {}) };
  }
  if (FULL_FILE_SAMPLES.has(id)) return fullFileResponse(id, file, withLine!);
  if ((id === "sample-hover-docs" || id === "sample-hover-docs-none") && file.fileId === DOCS_FILE_ID) {
    return { fileId: file.fileId, hunks: structuredClone(withLine!.hunks), hover: docsSlice(id) };
  }
  const status = (id === "sample-hover-pending" || id === "sample-hover-incremental") && pendingNow(id) ? "pending" : id === "sample-hover-unavailable" ? "unavailable" : "ready";
  const own = status !== "ready" ? undefined : id === "sample-hover-go" && file.fileId === GO_FILE_ID ? GO_SLICE : FIXTURE.files[file.fileId];
  const slice = status === "ready" ? withOldTokens(own ? withDrillDown(structuredClone(own)) : undefined, withLine!) : undefined;
  return { fileId: file.fileId, hunks: structuredClone(withLine!.hunks), ...(slice ? { hover: slice } : {}) };
}

/** §18.8.17 a full-file sample's file: the diff's slice plus its unchanged lines' tokens (pending: in two writes). */
function fullFileResponse(id: string, file: DiffFile, withLine: DiffFile): ReviewViewFileResponse {
  const own = FIXTURE.files[file.fileId] ?? { tokens: [], diagnostics: [] };
  const diffSlice = withOldTokens(withDrillDown(structuredClone(own)), withLine)!;
  const hunks = structuredClone(withLine.hunks);
  const gap = withDrillDown({ tokens: gapTokens(file, devTotalLines(file)), diagnostics: [] }).tokens;
  const whole = { ...diffSlice, tokens: [...diffSlice.tokens, ...gap].sort((a, b) => a.line - b.line || a.col - b.col) };
  if (id !== "sample-hover-full-pending") return { fileId: file.fileId, hunks, hover: whole };
  const since = sinceStart(id);
  if (since >= FULL_PENDING_FINAL_MS) return { fileId: file.fileId, hunks, hover: whole };
  if (since >= FULL_PENDING_UNCHANGED_MS) return { fileId: file.fileId, hunks, hover: whole, hoverPending: true, hoverPendingUnchanged: true };
  if (since >= FULL_PENDING_DIFF_MS) return { fileId: file.fileId, hunks, hover: diffSlice, hoverPending: true, hoverPendingUnchanged: true };
  return { fileId: file.fileId, hunks, hoverPending: true };
}

const APP_INDEX = "src/demo/part-6.vue";
const VUE_REACTIVITY = "@vue/reactivity@3.3.13";
type OldHover = { hover: string; doc?: string; def?: ReviewViewHoverDef };

/**
 * §18.8.15 demo: the deleted lines of the ordered sample (AppIndex.vue lost its admin
 * check, useWorkspace.ts and RouterNav.vue one line each), with hovers as
 * the extractor gives them on base. Defs in the repo are on base: line 129
 * of AppIndex.vue is a deleted line (the jump lands on the old side), line
 * 40 is not in the diff (GitLab at the base commit).
 */
const OLD_HOVERS: Record<string, Record<string, OldHover>> = {
  f20: {
    wsId: { hover: "(property) wsId: ComputedRef<string | undefined>" },
    computed: { hover: "function computed<T>(getter: ComputedGetter<T>, debugOptions?: DebuggerOptions): ComputedRef<T>", def: { path: "dist/reactivity.d.ts", line: 405, external: VUE_REACTIVITY } },
    store: { hover: "const store: Store<\"workspace\", WorkspaceState>", def: { path: "src/demo/part-10.ts", line: 9, side: "base" } },
  },
  f32: {
    CoreService: { hover: "(alias) class CoreService\nimport CoreService", def: { path: "admin-api/core/v1alpha1/core.pb.d.ts", line: 212, external: "@example/console-api@0.13.2" } },
    watch: { hover: "function watch<T>(source: WatchSource<T>, cb: WatchCallback<T>, options?: WatchOptions): WatchStopHandle", def: { path: "dist/runtime-core.d.ts", line: 1802, external: "@vue/runtime-core@3.3.13" } },
    wsId: { hover: "const wsId: ComputedRef<string | undefined>", def: { path: APP_INDEX, line: 40, side: "base" } },
    providerStore: { hover: "const providerStore: ProviderStore", def: { path: APP_INDEX, line: 38, side: "base" } },
    getAdminPermission: { hover: "const getAdminPermission: () => Promise<string[]>", doc: "Whether the current user holds any platform role.", def: { path: APP_INDEX, line: 129, side: "base" } },
    ListPlatformRolePermissionsForCurrentUser: { hover: "(method) CoreService.ListPlatformRolePermissionsForCurrentUser(req: ListPlatformRolePermissionsForCurrentUserRequest, initReq?: InitReq): Promise<ListPlatformRolePermissionsForCurrentUserResponse>", def: { path: "admin-api/core/v1alpha1/core.pb.d.ts", line: 230, external: "@example/console-api@0.13.2" } },
    permissions: { hover: "const permissions: string[] | undefined" },
    footerRoutes: { hover: "const footerRoutes: Ref<Nav[]>", def: { path: APP_INDEX, line: 141, side: "base" } },
    ref: { hover: "function ref<T>(value: T): Ref<UnwrapRef<T>>", def: { path: "dist/reactivity.d.ts", line: 520, external: VUE_REACTIVITY } },
    checkPermission: { hover: "const checkPermission: () => Promise<void>", def: { path: APP_INDEX, line: 142, side: "base" } },
    isAdmin: { hover: "const isAdmin: boolean", def: { path: APP_INDEX, line: 147, side: "base" } },
  },
  f53: {
    route: { hover: "Synthetic text 96", def: { path: "dist/vue-router.d.ts", line: 1310, external: "vue-router@4.2.5" } },
  },
};

/** The slice with the demo's `oldTokens`, matched by name on each deleted line; a file only the old side covers gets a slice of its own. */
function withOldTokens(slice: ReviewViewHoverFile | undefined, file: DiffFile): ReviewViewHoverFile | undefined {
  const hovers = OLD_HOVERS[file.fileId];
  if (!hovers) return slice;
  const oldTokens: ReviewViewHoverFile["tokens"] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines ?? []) {
      if (line.kind !== "del" || line.oldLine === undefined) continue;
      for (const match of line.text.matchAll(/[A-Za-z_$][\w$]*/g)) {
        const found = hovers[match[0]];
        if (found) oldTokens.push({ line: line.oldLine, col: match.index + 1, len: match[0].length, ...found, ...(found.def?.side ? { def: { ...found.def, fileId: file.fileId } } : {}) });
      }
    }
  }
  return oldTokens.length > 0 ? { ...(slice ?? { tokens: [], diagnostics: [] }), oldTokens } : slice;
}

/**
 * §18.8.12 drill-down on the sample: a hand-written symbol table for the
 * type names of sample-console's composables (declarations abridged from the
 * repo and vue's typings), refs found by name. `UserPermission` is left
 * unresolved on purpose; TS lib names (`Promise`, `AbortSignal`) stay plain.
 */
const DRILL_SYMBOLS: Record<string, ReviewViewHoverSymbol> = {
  "0": {
    name: "LoadPermissions",
    kind: "type",
    text: "Synthetic text 62",
    doc: "Loads the permissions of one scope; aborted when the scope changes.",
    def: { path: "src/composables/useScopedPermissions.ts", line: 3 },
  },
  "1": { name: "PermissionLoadStatus", kind: "type", text: 'Synthetic text 61', def: { path: "src/composables/useScopedPermissions.ts", line: 1 } },
  "2": {
    name: "ShallowRef",
    kind: "type",
    text: "type ShallowRef<T = any, S = T> = Ref<T, S> & {\n  [ShallowRefMarker]?: true\n}",
    def: { path: "dist/reactivity.d.ts", line: 318, external: "@vue/reactivity@3.4.21" },
  },
  "3": {
    name: "Ref",
    kind: "interface",
    text: "interface Ref<T = any, S = T> {\n  get value(): T\n  set value(_: S)\n  /**\n   * Type differentiator only.\n   * We need this to be in public d.ts but don't want it to show up in IDE\n   * autocomplete, so we use a private Symbol instead.\n   */\n  [RefSymbol]: true\n}",
    doc: "Takes an inner value and returns a reactive and mutable ref object.",
    def: { path: "dist/reactivity.d.ts", line: 285, external: "@vue/reactivity@3.4.21" },
  },
  "4": {
    name: "ComputedRef",
    kind: "interface",
    text: "interface ComputedRef<T = any> extends BaseComputedRef<T> {\n  readonly value: T\n}",
    refs: [{ at: 39, len: 15 }],
    def: { path: "dist/reactivity.d.ts", line: 82, external: "@vue/reactivity@3.4.21" },
  },
  "5": {
    name: "WorkspaceContext",
    kind: "interface",
    text: "interface WorkspaceContext {\n  workspaceId: ComputedRef<number | undefined>\n  permissions: ShallowRef<UserPermission[]>\n  status: Ref<PermissionLoadStatus>\n  reload(force?: boolean): Promise<void>\n}",
    def: { path: "src/composables/workspace.ts", line: 12 },
  },
  "6": {
    name: "RouteLocationNormalizedLoaded",
    kind: "interface",
    text: "interface RouteLocationNormalizedLoaded<Name extends keyof RouteMap = keyof RouteMap> extends RouteLocationNormalizedLoadedGeneric {\n  name: Extract<Name, RouteRecordName>\n  params: RouteParams<Name>\n}",
    truncated: true,
    def: { path: "dist/vue-router.d.ts", line: 1034, external: "vue-router@4.3.0" },
  },
};

const UNRESOLVED = new Set(["UserPermission"]);

function refsByName(text: string): ReviewViewHoverRef[] | undefined {
  const byName = new Map(Object.entries(DRILL_SYMBOLS).map(([key, symbol]) => [symbol.name, key]));
  const refs: ReviewViewHoverRef[] = [];
  for (const found of text.matchAll(/\b[A-Z][A-Za-z]+\b/g)) {
    const id = byName.get(found[0]);
    if (id !== undefined) refs.push({ at: found.index, len: found[0].length, id });
    else if (UNRESOLVED.has(found[0])) refs.push({ at: found.index, len: found[0].length });
  }
  return refs.length > 0 ? refs : undefined;
}

function withDrillDown(slice: ReviewViewHoverFile): ReviewViewHoverFile {
  const symbols: Record<string, ReviewViewHoverSymbol> = {};
  for (const [key, symbol] of Object.entries(DRILL_SYMBOLS)) {
    const refs = symbol.refs ?? refsByName(symbol.text)?.filter((ref) => ref.id !== key);
    symbols[key] = { ...symbol, ...(refs?.length ? { refs } : {}) };
  }
  const tokens = slice.tokens.map((token) => {
    const refs = token.hover.length < 400 ? refsByName(token.hover) : undefined;
    return refs ? { ...token, refs } : token;
  });
  return { ...slice, tokens, symbols };
}

/**
 * §18.8.14 `GET …/definition` for a hover sample. The sample has no file
 * text: a def in a hunk shows the hunk's lines, any other repo def made-up
 * lines around it, a dependency def its symbol's declaration as the stored
 * snippet (a token's own dependency def has none, to show that state).
 */
export function devHoverDefinition(files: readonly DiffFile[], request: ReviewViewDefinitionRequest): ReviewViewDefinitionSource {
  const diffFile = files.find((candidate) => candidate.fileId === request.fileId);
  const own = FIXTURE.files[request.fileId] ? withDrillDown(structuredClone(FIXTURE.files[request.fileId]!)) : undefined;
  // §18.8.15: a deleted line's token is in `oldTokens`, and its def on base.
  const slice = request.side === "old" && diffFile ? withOldTokens(own, diffFile) : own;
  const token = request.token === "file" ? undefined : (request.side === "old" ? slice?.oldTokens : slice?.tokens)?.[request.token];
  const symbol = request.symbol !== undefined ? slice?.symbols?.[request.symbol] : undefined;
  const def = request.token === "file" ? reviewFileDefinition(diffFile) : request.symbol !== undefined ? symbol?.def : token?.def;
  if (!def) throw new DefinitionUnavailableError("no_def");
  if (def.external) {
    if (!symbol) throw new DefinitionUnavailableError("no_source");
    const lines = symbol.text.split("\n");
    return { origin: "dependency", path: def.path, external: def.external, side: "new", declStart: def.line, declEnd: def.line + lines.length - 1, nameLine: def.line, start: def.line, end: def.line + lines.length - 1, lines, ...(symbol.truncated ? { truncated: true } : {}) };
  }
  const file = def.fileId ? files.find((candidate) => candidate.fileId === def.fileId) : undefined;
  const shown = new Map<number, string>();
  const base = def.side === "base";
  for (const hunk of file?.hunks ?? []) {
    for (const line of hunk.lines ?? []) {
      const number = base ? (line.kind !== "add" ? line.oldLine : undefined) : line.kind !== "del" ? line.newLine : undefined;
      if (number !== undefined) shown.set(number, line.text);
    }
  }
  const totalLines = Math.max(def.line + 60, ...shown.keys());
  const declStart = def.startLine ?? def.line;
  const declEnd = def.endLine ?? def.line;
  const start = Math.max(1, request.start ?? declStart - 10);
  const end = Math.min(totalLines, request.end ?? Math.max(declEnd, def.line + 20) + 10);
  const lines = Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => shown.get(start + index) ?? devSourceLine(def.path, start + index));
  return { origin: file ? "diff" : "repo", path: def.path, side: base ? "old" : "new", sha: base ? "27b2f824" : "16a8857a", ...(file ? { fileId: file.fileId } : {}), declStart, declEnd, nameLine: def.line, start, end, totalLines, lines };
}

/** §18.8.18 dev places outside the diff, so the list shows all three kinds. */
const DEV_OUTSIDE_PATHS = ["src/demo/part-13.ts", "src/components/layout/AppHeader.vue"];

/**
 * §18.8.18 `GET …/references` for a hover sample: every token of the fixture
 * whose def is the same definition (placed against the diff: added line →
 * 「本次改动」, context → 「diff 中」), plus two made-up places outside the
 * diff for a repo definition. A dependency's definition lists only the diff's
 * places; `sample-hover-pending` answers `pending` with the line-only (code
 * index) form for the first 10 s.
 */
export function devHoverReferences(id: string, files: readonly DiffFile[], request: ReviewViewDefinitionRequest): ReviewViewReferences {
  if (request.side === "old") throw new ReferencesUnavailableError("old_side");
  const own = FIXTURE.files[request.fileId] ? withDrillDown(structuredClone(FIXTURE.files[request.fileId]!)) : undefined;
  const token = request.token === "file" ? undefined : own?.tokens[request.token];
  const symbol = request.symbol !== undefined ? own?.symbols?.[request.symbol] : undefined;
  const def = request.token === "file" ? reviewFileDefinition(files.find(file => file.fileId === request.fileId)) : request.symbol !== undefined ? symbol?.def : token?.def;
  if (!def) throw new ReferencesUnavailableError("no_def");
  if (def.external?.startsWith("typescript@")) return { status: "none", reason: "lib_global", total: 0, listed: 0, changed: 0, files: [] };
  const same = (other: ReviewViewHoverDef | undefined) => other !== undefined && other.module === def.module && other.path === def.path && other.line === def.line && other.external === def.external;
  const raw: Array<{ path: string; line: number; col?: number; len?: number; text?: string; textCol?: number; in?: string; where: "changed" | "diff" | "gap" | "outside"; fileId?: string }> = [];
  let name = "";
  for (const file of files) {
    const slice = FIXTURE.files[file.fileId];
    if (!slice || !file.newPath) continue;
    const lineOf = new Map<number, { text: string; kind: string }>();
    for (const hunk of file.hunks) for (const line of hunk.lines ?? []) if (line.newLine !== undefined && line.kind !== "del") lineOf.set(line.newLine, { text: line.text, kind: line.kind });
    for (const each of slice.tokens) {
      if (!same(each.def)) continue;
      if (!def.external && file.newPath === def.path && each.line === def.line) continue;
      const shown = lineOf.get(each.line);
      const textLine = shown?.text ?? "";
      const trimmed = textLine.replace(/^\s+/, "");
      const cut = textLine.length - trimmed.length;
      name ||= textLine.slice(each.col - 1, each.col - 1 + each.len);
      raw.push({
        path: file.newPath,
        line: each.line,
        col: each.col,
        len: each.len,
        ...(trimmed ? { text: trimmed.slice(0, 160), textCol: each.col - 1 - cut } : {}),
        where: shown?.kind === "add" ? "changed" : shown ? "diff" : "gap",
        fileId: file.fileId,
      });
    }
  }
  if (!def.external) {
    name ||= symbol?.name ?? "it";
    DEV_OUTSIDE_PATHS.forEach((path, index) => raw.push(def.module
      ? { path, line: 18 + index * 23, col: 11, len: def.path.length, text: `import "${def.path}";`, textCol: 8, where: "outside" }
      : { path, line: 18 + index * 23, col: 9, len: name.length, text: `const value = ${name}(route);`, textCol: 14, in: index === 0 ? "setupRoutes" : "AppHeader", where: "outside" }));
  }
  const pending = id === "sample-hover-pending" && pendingNow(id);
  const byPath = new Map<string, typeof raw>();
  for (const entry of raw) byPath.set(entry.path, [...(byPath.get(entry.path) ?? []), entry]);
  const rank = (entries: typeof raw) => Math.min(...entries.map((entry) => (entry.where === "changed" ? 0 : entry.where === "outside" ? 2 : 1)));
  let id_ = 0;
  const grouped = [...byPath.entries()]
    .sort((x, y) => rank(x[1]) - rank(y[1]) || x[0].localeCompare(y[0]))
    .map(([path, entries]) => ({
      path,
      ...(entries[0]?.fileId ? { fileId: entries[0].fileId } : {}),
      refs: entries
        .sort((x, y) => x.line - y.line)
        .map(({ path: _path, fileId: _fileId, ...entry }) => {
          const place = { ...entry, id: id_++ };
          if (!pending) return place;
          const { col: _col, len: _len, text: _text, textCol: _textCol, ...lineOnly } = place;
          return { ...lineOnly, in: place.in ?? "useScopedPermissions" };
        }),
    }));
  return {
    status: pending ? "pending" : "ready",
    source: pending ? "index" : "precise",
    ...(pending ? {} : { tool: def.path.endsWith(".vue") ? "vue-tsc 2.0.29" : "TypeScript 5.4.5", scope: "已搜索 TypeScript 工程 （仓库根目录）" }),
    total: raw.length,
    listed: raw.length,
    changed: raw.filter((entry) => entry.where === "changed").length,
    files: grouped,
  };
}

/** §18.8.18 `GET …/references/source` for a hover sample: the diff's lines where it has them, made-up lines elsewhere. */
export function devHoverReferenceSource(id: string, files: readonly DiffFile[], request: ReviewViewDefinitionRequest & { path: string; line: number }): ReviewViewDefinitionSource {
  const answer = devHoverReferences(id, files, request);
  const entry = answer.files.flatMap((file) => file.refs.map((place) => ({ path: file.path, fileId: file.fileId, place }))).find((each) => each.path === request.path && each.place.line === request.line);
  if (!entry) throw new ReferencesUnavailableError("no_def");
  const file = entry.fileId ? files.find((candidate) => candidate.fileId === entry.fileId) : undefined;
  const shown = new Map<number, string>();
  for (const hunk of file?.hunks ?? []) for (const line of hunk.lines ?? []) if (line.newLine !== undefined && line.kind !== "del") shown.set(line.newLine, line.text);
  const line = entry.place.line;
  const totalLines = Math.max(line + 60, ...shown.keys());
  const start = Math.max(1, request.start ?? line - 10);
  const end = Math.min(totalLines, request.end ?? line + 20);
  const lines = Array.from({ length: Math.max(0, end - start + 1) }, (_, index) =>
    shown.get(start + index) ?? (start + index === line && entry.place.text ? `  ${entry.place.text}` : devSourceLine(entry.path, start + index)),
  );
  // §18.8.19 the preview's words hover through the dev lookup, anchored at the place's file.
  return { origin: file ? "diff" : "repo", path: entry.path, side: "new", sha: "16a8857a", ...(file ? { fileId: file.fileId } : {}), declStart: line, declEnd: line, nameLine: line, start, end, totalLines, lines, at: `dev|${entry.path}|${line}` };
}

/** A made-up source line with words to hover (§18.8.19 peek / references previews), and a comment that is not hoverable. */
function devSourceLine(path: string, line: number): string {
  return `const value${line} = readSample(${line}); // ${path} 第 ${line} 行（示例）`;
}

/** §18.8.19 dev lookups: when each sample's pretend session started (ms), so the first hovers show 「生成中」. */
const devLookupStarted = new Map<string, number>();
const DEV_LOOKUP_START_MS = 3_000;

/**
 * §18.8.19 `POST …/lookup` for a hover sample. A pretend session starts on
 * the first lookup (3 s of `pending`); after it, a word naming one of the
 * fixture's symbols answers with that symbol's declaration and the fixture's
 * table (so it drills), any other word with a plain `const` card; `open`
 * answers made-up lines; `references` the fixture's places for the same name.
 */
export function devHoverLookup(id: string, files: readonly DiffFile[], request: ReviewViewLookupRequest): { httpStatus: number; body: ReviewViewLookupResponse } {
  const started = devLookupStarted.get(id) ?? Date.now();
  devLookupStarted.set(id, started);
  if (request.kind === "open") {
    const anchor = "lookup" in request.at ? request.at.lookup : "";
    const [, path = "dev.ts", lineText = "1"] = anchor.split("|");
    const line = Number(lineText) || request.line;
    const start = Math.max(1, request.start ?? line - 10);
    const end = request.end ?? line + 40;
    const lines = Array.from({ length: end - start + 1 }, (_, index) => (start + index === line ? `export interface ${path.split("/").pop()!.replace(/\..*$/, "")}Level { value: string }` : devSourceLine(path, start + index)));
    return { httpStatus: 200, body: { status: "ready", source: { origin: "repo", path, side: "new", sha: "16a8857a", declStart: line, declEnd: line, nameLine: line, start, end, totalLines: end + 20, lines } } };
  }
  if (Date.now() - started < DEV_LOOKUP_START_MS) return { httpStatus: 202, body: { status: "pending", retryAfterMs: 2_000 } };
  const slice = FIXTURE.files.f54 ? withDrillDown(structuredClone(FIXTURE.files.f54)) : undefined;
  const symbols = slice?.symbols ?? {};
  const anchorOf = (path: string, line: number) => `dev|${path}|${line}`;
  if (request.kind === "references" || request.kind === "fileReferences") {
    return { httpStatus: 200, body: { status: "ready", references: { status: "ready", source: "ondemand", tool: "按需计算", total: 0, listed: 0, changed: 0, files: [] }, fileAt: {} } };
  }
  // §18.8.21 the docs sample: every looked-up word is the DemoDropdownItem tag, with its documentation (the「文档」tab of an on-demand card).
  if (id === "sample-hover-docs") {
    const token = { line: request.line, col: request.col ?? 1, len: 4, hover: "组件 DemoDropdownItem（@example-ui/core）", def: DOCS_DEF, component: { name: "DemoDropdownItem", package: "@example-ui/core", doc: DOCS_KEY } };
    return { httpStatus: 200, body: { status: "ready", token, defAt: anchorOf(DOCS_DEF.path, DOCS_DEF.line), componentDocs: { [DOCS_KEY]: DOCS_CARD } } };
  }
  const name = `w${request.line}_${request.col}`;
  const match = Object.entries(symbols)[request.line % Math.max(1, Object.keys(symbols).length)];
  const token = match
    ? { line: request.line, col: request.col ?? 1, len: 4, hover: match[1].text, ...(match[1].refs ? { refs: match[1].refs } : {}), ...(match[1].doc ? { doc: match[1].doc } : {}), def: match[1].def ?? { path: "src/dev.ts", line: request.line } }
    : { line: request.line, col: request.col ?? 1, len: 4, hover: `const ${name}: unknown`, def: { path: "src/dev.ts", line: request.line } };
  const symbolAt = Object.fromEntries(Object.entries(symbols).map(([key, symbol]) => [key, anchorOf(symbol.def?.path ?? "src/dev.ts", symbol.def?.line ?? 1)]));
  void files;
  return { httpStatus: 200, body: { status: "ready", token, symbols, defAt: anchorOf(token.def.path, token.def.line), symbolAt } };
}
