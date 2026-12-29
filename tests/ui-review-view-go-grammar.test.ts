import { describe, expect, it } from "vitest";

import { grammarModule, loadGrammar } from "../apps/web/src/components/ai-elements/code-block.tsx";
import { patchGrammar } from "../apps/web/src/components/ai-elements/grammar-patches.ts";
import { highlightSnippet, SYNTAX_MAX_LINE_CHARS, type SyntaxSpan } from "../apps/web/src/views/review/syntax.ts";

/**
 * The hover signature an older Go index stored for `CatalogProbeRequest`
 * (synthetic regression case): go/types' one-line struct. Unpatched, Shiki's JavaScript
 * regex engine spent ~11 s per hover in it (and 76 s on a 47-character
 * one-field version), freezing the review page.
 */
const CATALOG_SIGNATURE =
  'type CatalogProbeRequest struct{state protoimpl.MessageState "protogen:\\"open.v1\\""; Workspace int32 "protobuf:\\"varint,1,opt,name=workspace,proto3\\" json:\\"workspace,omitempty\\""; Stack common.CatalogKind "protobuf:\\"varint,2,opt,name=stack,proto3,enum=demo.catalog.CatalogKind\\" json:\\"stack,omitempty\\""; EntryMode common.EntryMode "protobuf:\\"varint,3,opt,name=entry_mode,json=entryMode,proto3,enum=demo.catalog.EntryMode\\" json:\\"entry_mode,omitempty\\""; Version string "protobuf:\\"bytes,4,opt,name=version,proto3\\" json:\\"version,omitempty\\""; Source isCatalogProbeRequest_Source "protobuf_oneof:\\"source\\""; Cluster *string "protobuf:\\"bytes,7,opt,name=cluster,proto3,oneof\\" json:\\"cluster,omitempty\\""; unknownFields protoimpl.UnknownFields; sizeCache protoimpl.SizeCache}';
const TEMPLATE_SIGNATURE =
  'type CatalogProbeRequest_ProfileLabel struct{ProfileLabel string "protobuf:\\"bytes,5,opt,name=profile_label,json=profileLabel,proto3,oneof\\""}';
const SHORT_ONE_LINER = 'type T struct{state protoimpl.MessageState "x"}';

/**
 * Generous for a shared CI runner (3–5x a laptop); the patched grammar takes
 * well under 100 ms here, the unpatched one tens of seconds.
 */
const BUDGET_MS = 3_000;

async function goPatchApplies(): Promise<boolean> {
  // Through the web package: shiki is its dependency, not the root's.
  const grammars = (await grammarModule("go")).default as Array<{ repository: Record<string, { patterns?: Array<{ match?: string }> }> }>;
  const patched = patchGrammar("go", grammars) as typeof grammars;
  const before = grammars[0].repository.struct_variables_types_fields.patterns!.map((pattern) => pattern.match);
  const after = patched[0].repository.struct_variables_types_fields.patterns!.map((pattern) => pattern.match);
  return before.some((match, index) => match !== after[index]) && after.some((match) => match?.includes("(?>"));
}

const kindsOf = (text: string, spans: readonly SyntaxSpan[]) => spans.map((span) => [text.slice(span.start, span.end), span.kind]);

describe("§18.8 Go grammar: one-line structs never freeze the page", () => {
  // Checked first and on its own: if a Shiki upgrade changes the grammar so the
  // patch no longer applies, this fails fast instead of the timing case below
  // hanging the suite in synchronous backtracking.
  it("patches the backtracking struct-fields pattern of the bundled Go grammar", async () => {
    expect(await goPatchApplies()).toBe(true);
  });

  it("tokenizes the stored one-line protobuf struct signatures within budget", async () => {
    if (!(await goPatchApplies())) throw new Error("Go grammar patch not applied; skipping the timing case to avoid a hang");
    const highlighter = await loadGrammar("go");
    for (const text of [CATALOG_SIGNATURE, TEMPLATE_SIGNATURE, SHORT_ONE_LINER]) {
      const started = performance.now();
      const tokens = highlighter.codeToTokens(text, { lang: "go", theme: "github-dark-default" });
      expect(performance.now() - started).toBeLessThan(BUDGET_MS);
      expect(tokens.tokens).toHaveLength(1);
    }
  });

  it("still colours the one-line struct: keyword, types and the tag string", async () => {
    if (!(await goPatchApplies())) throw new Error("Go grammar patch not applied");
    const [spans] = (await highlightSnippet(SHORT_ONE_LINER, "go"))!;
    expect(kindsOf(SHORT_ONE_LINER, spans)).toEqual(
      expect.arrayContaining([
        ["struct", "keyword"],
        ["MessageState", "type"],
        ['"x"', "string"],
      ]),
    );
  });

  it("stops colouring at a line over the length guard, keeping the lines before it", async () => {
    const long = `var s = "${"x".repeat(SYNTAX_MAX_LINE_CHARS)}"`;
    const started = performance.now();
    const lines = (await highlightSnippet(`var x int\n${long}\nvar y int`, "go"))!;
    expect(performance.now() - started).toBeLessThan(BUDGET_MS);
    expect(lines).toHaveLength(3);
    expect(kindsOf("var x int", lines[0])).toEqual(expect.arrayContaining([["var", "keyword"]]));
    expect(lines[1]).toEqual([]);
    expect(lines[2]).toEqual([]);
  });

  // The grammar state a skipped line would have left is unknown: guessing it
  // would colour code after a long line that closes a comment as comment.
  it("does not carry a guessed state past a long line that closes or opens a comment", async () => {
    const closes = ["/*", `${"c".repeat(SYNTAX_MAX_LINE_CHARS + 1)} */`, "const live = 2;"].join("\n");
    const opens = ["const a = 1;", `/* ${"c".repeat(SYNTAX_MAX_LINE_CHARS + 1)}`, "still a comment", "*/"].join("\n");
    for (const text of [closes, opens]) {
      const lines = (await highlightSnippet(text, "ts"))!;
      expect(lines.slice(1).every((spans) => spans.every((span) => span.kind !== "comment" && span.kind !== "keyword"))).toBe(true);
    }
  });

  it("keeps a block comment across highlighting batches and resumes code after it", async () => {
    const text = ["/*", ...Array(48).fill("var hidden int"), "*/", "var live int"].join("\n");
    const lines = (await highlightSnippet(text, "go"))!;
    expect(lines[48].some(span => span.kind === "comment")).toBe(true);
    expect(kindsOf("var live int", lines[50])).toContainEqual(["var", "keyword"]);
  });

  it("colours the gopls-style multi-line declaration the extractor now prints", async () => {
    const text = [
      "type CatalogProbeRequest struct {",
      '\tstate     protoimpl.MessageState `protogen:"open.v1"`',
      '\tWorkspace int32                  `protobuf:"varint,1,opt,name=workspace,proto3" json:"workspace,omitempty"`',
      "\tsizeCache protoimpl.SizeCache",
      "}",
    ].join("\n");
    const lines = (await highlightSnippet(text, "go"))!;
    expect(lines).toHaveLength(5);
    expect(kindsOf(text.split("\n")[2], lines[2])).toEqual(expect.arrayContaining([["int32", "keyword"]]));
    expect(lines[2].some((span) => span.kind === "string")).toBe(true);
  });
});
