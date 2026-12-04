import { describe, expect, it } from "vitest";

import { parseSkillContent } from "../packages/shared/src/index.ts";

describe("skill frontmatter parsing", () => {
  /**
   * The shape that actually ships. Taken from a real `SKILL.md` served by the
   * task detail endpoint, which the console previously rendered as a raw
   * `---`-prefixed blob.
   */
  it("separates the frontmatter fields from the body", () => {
    const parsed = parseSkillContent([
      "---",
      "name: demo-upgrade",
      "description: Run dao upgrade on a repo with DAO template artifacts.",
      "disable-model-invocation: true",
      "---",
      "",
      "# DAO Upgrade",
      "",
      "Follow this procedure.",
    ].join("\n"));

    expect(parsed.frontmatter).toMatchObject({
      name: "demo-upgrade",
      description: "Run dao upgrade on a repo with DAO template artifacts.",
      disableModelInvocation: true,
    });
    expect(parsed.body).toBe("# DAO Upgrade\n\nFollow this procedure.");
  });

  /**
   * A wrapped `description` is routine, and it is the field the card leads
   * with — reading only the first line would truncate it mid-sentence.
   */
  it("folds a wrapped value into one string", () => {
    const parsed = parseSkillContent([
      "---",
      "description: Read-only fetch of private GitLab content",
      "  (files, trees, commits, diffs)",
      "  and resource evidence.",
      "name: gl-fetch",
      "---",
      "body",
    ].join("\n"));

    expect(parsed.frontmatter?.description)
      .toBe("Read-only fetch of private GitLab content (files, trees, commits, diffs) and resource evidence.");
    expect(parsed.frontmatter?.name).toBe("gl-fetch");
  });

  it("reads allowed-tools as a list whether it is inline or a YAML block", () => {
    const inline = parseSkillContent("---\nallowed-tools: Bash, Read, Grep\n---\nx");
    expect(inline.frontmatter?.allowedTools).toEqual(["Bash", "Read", "Grep"]);

    const bracketed = parseSkillContent('---\nallowed-tools: ["Bash", "Read"]\n---\nx');
    expect(bracketed.frontmatter?.allowedTools).toEqual(["Bash", "Read"]);

    const block = parseSkillContent([
      "---",
      "allowed-tools:",
      "  - Bash",
      "  - Read",
      "---",
      "x",
    ].join("\n"));
    expect(block.frontmatter?.allowedTools).toEqual(["Bash", "Read"]);
  });

  it("keeps unmodelled keys rather than silently dropping them", () => {
    const parsed = parseSkillContent([
      "---",
      "name: custom",
      "model: opus",
      "version: 2",
      "---",
      "x",
    ].join("\n"));

    expect(parsed.frontmatter?.extra).toEqual([
      { key: "model", value: "opus" },
      { key: "version", value: "2" },
    ]);
  });

  it("accepts the snake_case and camelCase spellings of the hyphenated keys", () => {
    const parsed = parseSkillContent([
      "---",
      "argument_hint: <natural language>",
      "disableModelInvocation: true",
      "---",
      "x",
    ].join("\n"));

    expect(parsed.frontmatter?.argumentHint).toBe("<natural language>");
    expect(parsed.frontmatter?.disableModelInvocation).toBe(true);
    expect(parsed.frontmatter?.extra).toEqual([]);
  });

  it("strips quotes so a quoted value is not shown with its delimiters", () => {
    const parsed = parseSkillContent(`---\nname: "quoted-skill"\nargument-hint: '<path>'\n---\nx`);

    expect(parsed.frontmatter?.name).toBe("quoted-skill");
    expect(parsed.frontmatter?.argumentHint).toBe("<path>");
  });

  it("treats a file with no frontmatter as all body", () => {
    const parsed = parseSkillContent("# Just a document\n\nNo frontmatter here.");

    expect(parsed.frontmatter).toBeUndefined();
    expect(parsed.body).toBe("# Just a document\n\nNo frontmatter here.");
  });

  /**
   * A `---` used as a horizontal rule partway down the body is Markdown. If it
   * were treated as an opening delimiter, the start of the document would be
   * swallowed into a nonsense frontmatter block.
   */
  it("does not mistake a mid-document horizontal rule for frontmatter", () => {
    const content = "# Title\n\nIntro paragraph.\n\n---\n\nMore prose.";
    const parsed = parseSkillContent(content);

    expect(parsed.frontmatter).toBeUndefined();
    expect(parsed.body).toBe(content);
  });

  it("shows an unterminated block verbatim instead of guessing where it ends", () => {
    const content = "---\nname: broken\ndescription: never closed";
    const parsed = parseSkillContent(content);

    expect(parsed.frontmatter).toBeUndefined();
    expect(parsed.body).toBe(content);
  });

  it("survives CRLF and a byte-order mark, which defeat a naive opening match", () => {
    const parsed = parseSkillContent("﻿---\r\nname: windows-authored\r\n---\r\n\r\nBody line.");

    expect(parsed.frontmatter?.name).toBe("windows-authored");
    expect(parsed.body).toBe("Body line.");
  });

  it("ignores comments and blank lines in the block", () => {
    const parsed = parseSkillContent([
      "---",
      "# this is a comment",
      "",
      "name: commented",
      "---",
      "x",
    ].join("\n"));

    expect(parsed.frontmatter?.name).toBe("commented");
    expect(parsed.frontmatter?.extra).toEqual([]);
  });

  it("handles an empty body without inventing content", () => {
    const parsed = parseSkillContent("---\nname: header-only\n---\n");

    expect(parsed.frontmatter?.name).toBe("header-only");
    expect(parsed.body).toBe("");
  });

  /**
   * The reason for using a real YAML parser. A hand-rolled line splitter left
   * the `>` attached to the value and produced "> First line second line".
   */
  it("folds a `>` block scalar instead of showing its syntax marker", () => {
    const parsed = parseSkillContent([
      "---",
      "description: >",
      "  Diagnose GitLab CI pipeline failures,",
      "  map them to merge request code context.",
      "---",
      "x",
    ].join("\n"));

    expect(parsed.frontmatter?.description)
      .toBe("Diagnose GitLab CI pipeline failures, map them to merge request code context.");
  });

  it("preserves the newlines a `|` literal block exists to keep", () => {
    const parsed = parseSkillContent([
      "---",
      "description: |",
      "  First line.",
      "  Second line.",
      "---",
      "x",
    ].join("\n"));

    expect(parsed.frontmatter?.description).toBe("First line.\nSecond line.");
  });

  it("reads a real boolean, not only the string form", () => {
    expect(parseSkillContent("---\ndisable-model-invocation: true\n---\nx")
      .frontmatter?.disableModelInvocation).toBe(true);
    expect(parseSkillContent('---\ndisable-model-invocation: "true"\n---\nx')
      .frontmatter?.disableModelInvocation).toBe(true);
    expect(parseSkillContent("---\ndisable-model-invocation: false\n---\nx")
      .frontmatter?.disableModelInvocation).toBe(false);
  });

  /**
   * Frontmatter in the wild is not always valid YAML: `[SYMBOL]` opens a flow
   * sequence and the trailing text is then a syntax error. Four real skills on
   * a developer machine fail exactly this way, and rejecting the block would
   * lose their name and description too — strictly worse than reading it
   * leniently on what is only a display path.
   */
  it("still reads frontmatter that YAML rejects, rather than dropping the whole block", () => {
    const parsed = parseSkillContent([
      "---",
      "name: account-status",
      "description: Read-only Binance account status.",
      "argument-hint: [SYMBOL] (optional - filter open orders to a pair)",
      "---",
      "# Account Status",
    ].join("\n"));

    expect(parsed.frontmatter?.name).toBe("account-status");
    expect(parsed.frontmatter?.description).toBe("Read-only Binance account status.");
    expect(parsed.frontmatter?.argumentHint).toBe("[SYMBOL] (optional - filter open orders to a pair)");
    expect(parsed.body).toBe("# Account Status");
  });

  it("renders a nested value as JSON rather than [object Object]", () => {
    const parsed = parseSkillContent([
      "---",
      "name: nested",
      "metadata:",
      "  owner: platform",
      "---",
      "x",
    ].join("\n"));

    expect(parsed.frontmatter?.extra).toEqual([{ key: "metadata", value: '{"owner":"platform"}' }]);
  });

  it("keeps a colon inside a value, which URLs and prose both contain", () => {
    const parsed = parseSkillContent("---\ndescription: See https://example.com: the docs\n---\nx");

    expect(parsed.frontmatter?.description).toBe("See https://example.com: the docs");
  });
});
