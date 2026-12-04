import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { DiffFile, DiffHunk } from "../packages/shared/src/index.ts";

import { parseUnifiedDiff, type ParseUnifiedDiffOptions } from "../apps/server/src/modules/review-view/diff.ts";

/**
 * §13.3「判定原则」per language: YAML (whole-file parse must be equal),
 * Go (raw strings, no format), Vue single-file components (per block).
 * Hunks come from a real `git diff --no-index` of the two versions, and the
 * whole files are handed over the way `computeDiffSnapshot` reads them.
 */

const scratch = mkdtempSync(path.join(tmpdir(), "rv-trivia-lang-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const refs = { baseSha: "b", startSha: "s", headSha: "h" };

/** One file's diff and snapshot, `before` → `after`, with both versions passed as file contents. */
function diffOf(file: string, before: string, after: string, options: ParseUnifiedDiffOptions & { withContents?: boolean } = {}): DiffFile {
  const a = path.join(scratch, "a.txt");
  const b = path.join(scratch, "b.txt");
  writeFileSync(a, before);
  writeFileSync(b, after);
  const result = spawnSync("git", ["diff", "--no-index", "--no-color", "--unified=3", "a.txt", "b.txt"], { cwd: scratch, encoding: "utf8" });
  const text = result.stdout.replaceAll("a/a.txt", `a/${file}`).replaceAll("b/b.txt", `b/${file}`).replace(/^diff --git .*$/m, `diff --git a/${file} b/${file}`);
  const { withContents = true, ...parse } = options;
  return parseUnifiedDiff(text, refs, {
    ...(withContents ? { fileContents: new Map([[file, { old: before, new: after }]]) } : {}),
    ...parse,
  }).files[0]!;
}

const trivia = (file: DiffFile) => file.hunks.map((hunk) => hunk.trivia ?? "-");
const marked = (hunk: DiffHunk) => hunk.trivia !== undefined || hunk.lines!.some((line) => line.reindent || line.moved);
const anyMarks = (file: DiffFile) => file.hunks.some(marked);
const indentBy = (text: string, factor: number) => text.replace(/^( +)/gm, (lead) => lead.repeat(factor));

describe("YAML: marks only when the whole file parses to the same documents", () => {
  const config = ["service:", "  name: api", "  ports:", "    - 80", "    - 443", "  env:", "    LOG: info", "    # keep", "    MODE: prod", ""].join("\n");

  it("2 → 4 indentation over the whole file is whitespace", () => {
    const file = diffOf("deploy/app.yaml", config, indentBy(config, 2));
    expect(trivia(file)).toEqual(file.hunks.map(() => "whitespace"));
  });

  it("a line moved under another key by its indentation is not marked", () => {
    const after = config.replace("    MODE: prod", "  MODE: prod");
    expect(anyMarks(diffOf("deploy/app.yaml", config, after))).toBe(false);
  });

  it("a comment whose text changed is not marked", () => {
    expect(anyMarks(diffOf("deploy/app.yml", config, config.replace("# keep", "# keep it")))).toBe(false);
  });

  it("flow style rewritten as block style is format", () => {
    const before = ["limits: {cpu: 1, memory: 2Gi}", "tags: [a, b]", ""].join("\n");
    const after = ["limits:", "  cpu: 1", "  memory: 2Gi", "tags:", "  - a", "  - b", ""].join("\n");
    expect(trivia(diffOf("deploy/app.yaml", before, after))).toEqual(["format"]);
  });

  it("anchors and aliases: re-indented is whitespace, an alias pointed elsewhere is not marked", () => {
    const anchors = ["base: &base", "  image: api", "  replicas: 2", "other: &other", "  image: web", "prod:", "  <<: *base", "  replicas: 4", ""].join("\n");
    expect(trivia(diffOf("deploy/app.yaml", anchors, indentBy(anchors, 2)))).toEqual(["whitespace"]);
    expect(anyMarks(diffOf("deploy/app.yaml", anchors, anchors.replace("<<: *base", "<<: *other")))).toBe(false);
  });

  it("a self-referencing alias compares without overflowing the stack (review of !169)", () => {
    const cyclic = "a: &a [*a]\nb: 1\n";
    expect(() => diffOf("deploy/app.yaml", cyclic, cyclic.replace("a: &a", "a:  &a"))).not.toThrow();
    expect(trivia(diffOf("deploy/app.yaml", cyclic, cyclic.replace("a: &a", "a:  &a")))).toEqual(["whitespace"]);
    const changed = "a: &a [*a]\nb: 2\n";
    expect(anyMarks(diffOf("deploy/app.yaml", cyclic, changed))).toBe(false);
  });

  it("a file that does not parse is not marked", () => {
    const broken = "a: [1, 2\nb:  3\n";
    expect(anyMarks(diffOf("deploy/app.yaml", broken, broken.replace("b:  3", "b: 3")))).toBe(false);
  });

  it("a file over REVIEW_VIEW_TRIVIA_MAX_FILE_BYTES, or without its contents, is not marked", () => {
    expect(anyMarks(diffOf("deploy/app.yaml", config, indentBy(config, 2), { triviaMaxFileBytes: 10 }))).toBe(false);
    expect(anyMarks(diffOf("deploy/app.yaml", config, indentBy(config, 2), { withContents: false }))).toBe(false);
  });
});

describe("Go: raw strings, rune literals and comments; no format", () => {
  const source = [
    "package main",
    "",
    "func run(path string) error {",
    "    data, err := load(path)",
    "    total := len(data) / 2",
    "    log.Printf(\"loaded // %d\", total)",
    "    return save(data)",
    "}",
    "",
  ].join("\n");

  it("gofmt re-indentation (spaces to tabs) is whitespace", () => {
    expect(trivia(diffOf("cmd/run.go", source, source.replace(/^ {4}/gm, "\t")))).toEqual(["whitespace"]);
  });

  it("wrapping in if err != nil { … } is wrap", () => {
    const inner = "    total := len(data) / 2\n    log.Printf(\"loaded // %d\", total)\n    return save(data)\n";
    const after = source.replace(inner, `    if err != nil {\n${inner.replace(/^ {4}/gm, "        ")}    }\n`);
    const [hunk] = diffOf("cmd/run.go", source, after).hunks;
    expect(hunk!.trivia).toBe("wrap");
    expect(hunk!.wrap).toEqual({ reindentedLines: 3, changedLines: 2 });
  });

  it("whitespace inside a raw string is content", () => {
    const raw = ["var usage = `", "run  PATH", "`", ""].join("\n");
    expect(anyMarks(diffOf("cmd/run.go", raw, raw.replace("run  PATH", "  run PATH")))).toBe(false);
  });

  it("a // inside a string does not start a comment", () => {
    expect(anyMarks(diffOf("cmd/run.go", source, source.replace("\"loaded // %d\"", "\"loaded //  %d\"")))).toBe(false);
  });

  it("joining two lines is never format (Go inserts semicolons at line ends)", () => {
    const before = ["func f() int {", "\treturn add(1,", "\t\t2)", "}", ""].join("\n");
    const after = ["func f() int {", "\treturn add(1, 2)", "}", ""].join("\n");
    expect(anyMarks(diffOf("cmd/run.go", before, after))).toBe(false);
  });

  it("a rune literal holding a quote does not open a string", () => {
    const runes = ["func q() rune {", "    return '\"'", "}", ""].join("\n");
    expect(trivia(diffOf("cmd/run.go", runes, runes.replace("    return", "\treturn")))).toEqual(["whitespace"]);
  });
});

describe("Vue single-file components: per block", () => {
  const component = [
    "<template>",
    "  <section class=\"card\">",
    "    <h1>{{ title }}</h1>",
    "    <p>{{ body }}</p>",
    "    <pre>",
    "  keep  this",
    "    </pre>",
    "  </section>",
    "</template>",
    "",
    "<script setup lang=\"ts\">",
    "const props = defineProps<{ title: string; body: string }>();",
    "function track(event: string) {",
    "  analytics.send(event, { page: \"card\" });",
    "}",
    "</script>",
    "",
    "<style scoped lang=\"scss\">",
    ".card {",
    "  color: red;",
    "  .title { font-weight: 600; }",
    "}",
    "</style>",
    "",
  ].join("\n");

  it("script: a rewrapped call is format", () => {
    const after = component.replace(
      "  analytics.send(event, { page: \"card\" });",
      "  analytics.send(event, {\n    page: \"card\",\n  });",
    );
    expect(trivia(diffOf("src/Card.vue", component, after))).toEqual(["format"]);
  });

  it("template: a <div> around unchanged children is wrap", () => {
    const after = component.replace(
      "    <h1>{{ title }}</h1>\n    <p>{{ body }}</p>\n",
      "    <div class=\"body\">\n      <h1>{{ title }}</h1>\n      <p>{{ body }}</p>\n    </div>\n",
    );
    expect(trivia(diffOf("src/Card.vue", component, after))).toEqual(["wrap"]);
  });

  it("template: whitespace inside a line is content", () => {
    expect(anyMarks(diffOf("src/Card.vue", component, component.replace("<p>{{ body }}</p>", "<p>{{ body }}  </p>")))).toBe(false);
  });

  it("template: indentation inside <pre> is content", () => {
    expect(anyMarks(diffOf("src/Card.vue", component, component.replace("  keep  this", "    keep  this")))).toBe(false);
  });

  it("template: a line inside a multi-line attribute value is content (review of !169)", () => {
    const attr = component.replace("    <p>{{ body }}</p>\n", "    <div title=\"hello\n  world\">x</div>\n");
    expect(anyMarks(diffOf("src/Card.vue", attr, attr.replace("  world\"", "    world\"")))).toBe(false);
  });

  it("template: a line inside a multi-line {{ }} expression is content", () => {
    const mustache = component.replace("    <p>{{ body }}</p>\n", "    <p>{{ `a\n  b` }}</p>\n");
    expect(anyMarks(diffOf("src/Card.vue", mustache, mustache.replace("  b` }}", "    b` }}")))).toBe(false);
  });

  it("template: indentation inside a v-pre element is content", () => {
    const vpre = component.replace("    <pre>\n  keep  this\n    </pre>\n", "    <div v-pre>\n      {{ raw }}\n    </div>\n");
    expect(anyMarks(diffOf("src/Card.vue", vpre, vpre.replace("      {{ raw }}", "        {{ raw }}")))).toBe(false);
  });

  it("style: re-indentation is whitespace", () => {
    const after = component.replace("  color: red;\n  .title { font-weight: 600; }", "    color: red;\n    .title { font-weight: 600; }");
    expect(trivia(diffOf("src/Card.vue", component, after))).toEqual(["whitespace"]);
  });

  it("style: lang=\"sass\" (indentation is syntax) is not marked", () => {
    const sass = component.replace('<style scoped lang="scss">', '<style scoped lang="sass">');
    expect(anyMarks(diffOf("src/Card.vue", sass, sass.replace("  color: red;", "    color: red;")))).toBe(false);
  });

  it("a changed block boundary is not marked", () => {
    const after = component.replace('<script setup lang="ts">', '<script lang="ts">').replace("function track", "  function track");
    expect(anyMarks(diffOf("src/Card.vue", component, after))).toBe(false);
  });

  it("a hunk across two blocks is not marked", () => {
    const after = component.replace("  </section>\n</template>\n\n<script", "    </section>\n</template>\n<script");
    expect(anyMarks(diffOf("src/Card.vue", component, after))).toBe(false);
  });

  it("without the file contents nothing is marked", () => {
    const after = component.replace("  color: red;", "    color: red;");
    expect(anyMarks(diffOf("src/Card.vue", component, after, { withContents: false }))).toBe(false);
  });
});

describe("computeDiffSnapshot reads YAML and Vue files whole from git", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "rv-trivia-lang-repo-"));
  afterAll(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trim();
  const yaml = "service:\n  name: api\n  replicas: 2\n";
  const vue = "<template>\n  <p>{{ a }}</p>\n</template>\n\n<style>\n.a {\n  color: red;\n}\n</style>\n";

  async function snapshot(options: { triviaMaxFileBytes?: number } = {}) {
    const { computeDiffSnapshot } = await import("../apps/server/src/modules/review-view/diff.ts");
    git("init", "-q");
    git("config", "user.email", "t@t");
    git("config", "user.name", "t");
    writeFileSync(path.join(repo, "app.yaml"), yaml);
    writeFileSync(path.join(repo, "Card.vue"), vue);
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(path.join(repo, "app.yaml"), indentBy(yaml, 2));
    writeFileSync(path.join(repo, "Card.vue"), vue.replace("  color: red;", "    color: red;"));
    git("add", "-A");
    git("commit", "-q", "-m", "head");
    const head = git("rev-parse", "HEAD");
    return computeDiffSnapshot({ cwd: repo, baseSha: base, startSha: base, headSha: head, generatedGlobs: [], ...options });
  }

  it("marks both once their contents are read", async () => {
    const result = await snapshot();
    expect(result.files.map((file) => [file.newPath, trivia(file)])).toEqual([
      ["Card.vue", ["whitespace"]],
      ["app.yaml", ["whitespace"]],
    ]);
  });

  it("marks neither past the size limit", async () => {
    const result = await snapshot({ triviaMaxFileBytes: 16 });
    expect(result.files.some(anyMarks)).toBe(false);
  });
});

describe("literal state at a hunk's first line comes from the whole file (review of !169)", () => {
  const long = (open: string, close: string, body: string) => [
    "package main",
    "",
    `var usage = ${open}`,
    "line one",
    "line two",
    "line three",
    "line four",
    "line five",
    body,
    "line six",
    "line seven",
    "line eight",
    "line nine",
    `${close}`,
    "",
  ].join("\n");

  it("Go: a raw string opened above the hunk keeps its whitespace", () => {
    const before = long("`", "`", "  world");
    expect(anyMarks(diffOf("cmd/usage.go", before, before.replace("  world", "    world")))).toBe(false);
  });

  it("JS: a template literal opened above the hunk keeps its whitespace", () => {
    const before = long("`", "`;", "  world").replace("package main", "// usage");
    expect(anyMarks(diffOf("src/usage.ts", before, before.replace("  world", "    world")))).toBe(false);
  });

  it("a file whose text could not be read gets no marks once texts are being read", () => {
    const before = "function f() {\n  a();\n}\n";
    expect(anyMarks(diffOf("src/a.ts", before, before.replace("  a();", "    a();"), { withContents: false, fileContents: new Map() }))).toBe(false);
    expect(trivia(diffOf("src/a.ts", before, before.replace("  a();", "    a();")))).toEqual(["whitespace"]);
  });

  it("Vue style: a line continuing a string with a backslash keeps its whitespace", () => {
    const style = ["<style>", ".a::after {", "  content: \"hello\\", "  world\";", "}", "</style>", ""].join("\n");
    expect(anyMarks(diffOf("src/A.vue", style, style.replace("  world\"", "    world\"")))).toBe(false);
  });
});
