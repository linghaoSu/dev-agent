import { describe, expect, it } from "vitest";

import {
  extractBalancedJsonObjects,
  extractFencedJsonBlocks,
  extractJsonCandidates,
} from "../apps/server/src/json-extraction.ts";

describe("extractJsonCandidates", () => {
  it("extracts a whole-text JSON value when includeWhole is set", () => {
    const result = extractJsonCandidates('{"a":1}', { includeWhole: true, includeFenced: false });
    expect(result.candidates).toEqual([{ a: 1 }]);
    expect(result.failures).toEqual([]);
  });

  it("extracts a fenced ```json block", () => {
    const text = "prefix\n```json\n{\"a\":1}\n```\nsuffix";
    const result = extractJsonCandidates(text, { includeFenced: true });
    expect(result.candidates).toEqual([{ a: 1 }]);
  });

  it("extracts multiple fenced blocks in order", () => {
    const text = "```json\n{\"a\":1}\n```\nsome text\n```json\n{\"b\":2}\n```";
    const result = extractJsonCandidates(text, { includeFenced: true });
    expect(result.candidates).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("collects parse failures instead of silently dropping bad JSON", () => {
    const text = "```json\nnot json at all\n```";
    const result = extractJsonCandidates(text, { includeFenced: true });
    expect(result.candidates).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.raw).toBe("not json at all");
    expect(result.failures[0]?.error).toBeTruthy();
  });

  it("handles a mix of fenced valid JSON and invalid fenced content (whole text is not JSON here)", () => {
    const text = '{"whole":true}\n```json\n{"fenced":true}\n```\n```json\nbroken\n```';
    const result = extractJsonCandidates(text, { includeWhole: true, includeFenced: true });
    // The whole text itself isn't valid JSON (it contains the fences), so it becomes a failure too.
    expect(result.candidates).toEqual([{ fenced: true }]);
    expect(result.failures).toHaveLength(2);
    expect(result.failures.map((f) => f.raw)).toEqual([text.trim(), "broken"]);
  });

  it("returns empty candidates and failures for empty text", () => {
    const result = extractJsonCandidates("", { includeWhole: true, includeFenced: true });
    expect(result.candidates).toEqual([]);
    expect(result.failures).toEqual([]);
  });

  it("truncates overly long failure raw text", () => {
    const longBad = "x".repeat(3000);
    const result = extractJsonCandidates(`\`\`\`json\n${longBad}\n\`\`\``, { includeFenced: true });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.raw.length).toBeLessThanOrEqual(2001);
  });

  it("supports balanced brace scanning when enabled (including nested-object matches, matching original behavior)", () => {
    const text = 'noise {"x": {"y": 1}} more noise {"z": 2}';
    const result = extractJsonCandidates(text, { includeBalancedBraces: true, includeFenced: false });
    // The scan starts at every "{" including nested ones, so the inner object is also captured
    // as its own candidate — this matches the pre-existing balancedJsonObjectCandidates behavior.
    expect(result.candidates).toEqual([{ x: { y: 1 } }, { y: 1 }, { z: 2 }]);
  });

  it("respects fenceRequiresNewline: true (reporter.ts behavior)", () => {
    const noNewline = "```json{\"a\":1}```";
    const withNewline = "```json\n{\"a\":1}\n```";
    const strict = extractJsonCandidates(noNewline, { includeFenced: true, fenceRequiresNewline: true });
    const lenient = extractJsonCandidates(withNewline, { includeFenced: true, fenceRequiresNewline: true });
    expect(strict.candidates).toEqual([]);
    expect(lenient.candidates).toEqual([{ a: 1 }]);
  });
});

describe("extractFencedJsonBlocks", () => {
  it("extracts plain fenced blocks without the json tag", () => {
    expect(extractFencedJsonBlocks('```\n{"a":1}\n```')).toEqual(['{"a":1}']);
  });

  it("extracts a CRLF fenced json block when a newline after the tag is required", () => {
    // Agent transcripts that preserve Windows line endings must not look like
    // "no newline after the language tag" -- the reporter's requireNewline
    // path would otherwise drop an entirely valid review payload and record
    // zero candidates, so the loss would be invisible to the funnel too.
    const text = 'prose\r\n```json\r\n{"comments":[{"body":"x"}]}\r\n```\r\n';
    expect(extractFencedJsonBlocks(text, { requireNewline: true })).toEqual([
      '{"comments":[{"body":"x"}]}',
    ]);
  });

  it("does not treat an escaped ``` inside a JSON string value as the closing fence", () => {
    // Task 7a9b71d2: a review comment body carried a nested "\n\n```ts\n…"
    // snippet. The escaped backticks sit mid-line inside the JSON string, so
    // the first ``` after the opening fence was misread as the close and the
    // block failed with "Unterminated string in JSON".
    const payload = JSON.stringify({
      comments: [{ body: "建议：\n\n```ts\nabort();\n```\n\n否则会永久转圈。", path: "a.vue", line: 1 }],
    });
    const text = `总结\n\n\`\`\`json\n${payload}\n\`\`\`\n`;
    expect(extractFencedJsonBlocks(text, { requireNewline: true })).toEqual([payload]);
  });

  it("does not let a non-json language fence swallow a neighboring json block (json, typescript, json)", () => {
    const text = [
      "```json",
      '{"a":1}',
      "```",
      "some prose in between",
      "```typescript",
      "const x: number = 1;",
      "```",
      "```json",
      '{"b":2}',
      "```",
    ].join("\n");
    expect(extractFencedJsonBlocks(text)).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("skips a leading non-json fence and still extracts the following json fence (typescript, json)", () => {
    const text = [
      "```typescript",
      "const x = 1;",
      "```",
      "```json",
      '{"a":1}',
      "```",
    ].join("\n");
    expect(extractFencedJsonBlocks(text)).toEqual(['{"a":1}']);
  });

  it("extracts an untagged ``` block among tagged fences without merging content", () => {
    const text = [
      "```",
      '{"a":1}',
      "```",
      "```typescript",
      "const x = 1;",
      "```",
    ].join("\n");
    expect(extractFencedJsonBlocks(text)).toEqual(['{"a":1}']);
  });

  it("does not let an unclosed leading typescript fence swallow a following valid json fence", () => {
    // The typescript fence is never closed (no bare ``` before end of text has an info string
    // instead — it's the opening of the next fence). Per CommonMark, a closing fence marker
    // cannot carry an info string, so ```json here can only be a new opening fence, not this
    // fence's close. The json block must still be fully extracted.
    const text = [
      "```typescript",
      "const x: number = 1;",
      "// never closed",
      "```json",
      '{"a":1}',
      "```",
    ].join("\n");
    expect(extractFencedJsonBlocks(text)).toEqual(['{"a":1}']);
  });

  it("reports an unclosed json fence running to end of text as a candidate (parse failure), not silent loss", () => {
    const text = ["```json", '{"a":1', "still going, never closed"].join("\n");
    const result = extractFencedJsonBlocks(text);
    // Best-effort body is returned so extractJsonCandidates can attempt to parse it.
    expect(result).toEqual(['{"a":1\nstill going, never closed']);
  });

  it("surfaces an unclosed json fence as a failure via extractJsonCandidates instead of vanishing", () => {
    const text = ["```json", '{"a":1', "still going, never closed"].join("\n");
    const result = extractJsonCandidates(text, { includeFenced: true });
    expect(result.candidates).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.error).toBeTruthy();
  });

  it("reports an unclosed json fence immediately followed by a reopening typescript fence as a candidate, and it parses successfully since the body is complete valid JSON", () => {
    // Reproduces the fourth-round adversarial-review input: a ```json fence with a fully valid,
    // complete JSON body that is simply never closed with a bare ``` before the next fence
    // (```typescript) reopens. Per the reopen rule this fence is reported as an unclosed
    // best-effort candidate rather than dropped, and because the json body itself happens to be
    // complete and well-formed, it parses successfully — the comment is recovered instead of
    // silently vanishing.
    const text = [
      "文字",
      "```json",
      '{"a":1}',
      "```typescript",
      "const x: number = 1;",
      "```",
    ].join("\n");
    const fenced = extractFencedJsonBlocks(text);
    expect(fenced).toEqual(['{"a":1}']);

    const result = extractJsonCandidates(text, { includeFenced: true });
    expect(result.candidates).toEqual([{ a: 1 }]);
    expect(result.failures).toEqual([]);
  });

  it("reports an unclosed json fence immediately followed by a reopening typescript fence, even with fenceRequiresNewline (reporter.ts path)", () => {
    // Same shape as the adversarial-review input, but exercised through the stricter
    // fenceRequiresNewline:true mode reporter.ts uses. The ```json fence here does have a
    // newline right after its tag, so it must still pass the newline check and leave a funnel
    // trace (parsed successfully) rather than being filtered out and producing 0 candidates.
    const text = [
      "文字",
      "```json",
      '{"a":1}',
      "```typescript",
      "const x: number = 1;",
      "```",
    ].join("\n");
    const result = extractJsonCandidates(text, { includeFenced: true, fenceRequiresNewline: true });
    expect(result.candidates).toEqual([{ a: 1 }]);
    expect(result.failures).toEqual([]);
  });

  it("treats a closing ``` line that carries an info string as a new opening fence, not a close", () => {
    // ```json (with info string) can never close the previous fence; it always starts a new one.
    const text = ["```typescript", "const x = 1;", "```json", '{"a":1}', "```"].join("\n");
    expect(extractFencedJsonBlocks(text)).toEqual(['{"a":1}']);
  });

  it("treats a bare closing ``` line (no info string) as a valid close, even with trailing whitespace", () => {
    const text = ["```json", '{"a":1}', "```   "].join("\n");
    expect(extractFencedJsonBlocks(text)).toEqual(['{"a":1}']);
  });

  it("keeps an embedded mid-line ``` inside a json block's raw text as body content", () => {
    // Closing fences must start their own line (CommonMark). A literal "```" in the
    // middle of a JSON string value is therefore body text, not a fence boundary. The
    // first block here still never properly closes -- the next line-start marker is a
    // ```json reopen -- so it is reported as an unclosed best-effort candidate whose body
    // is intact, and the second block parses normally.
    const text = [
      "```json",
      '{"note": "see the ``` example below"}',
      "```json",
      '{"b":2}',
      "```",
    ].join("\n");
    const result = extractFencedJsonBlocks(text);
    expect(result).toEqual(['{"note": "see the ``` example below"}', '{"b":2}']);
  });
});



describe("extractBalancedJsonObjects", () => {
  it("ignores braces inside string values when tracking depth, but still starts a scan from any '{' char", () => {
    // The brace inside the string doesn't affect depth tracking for the outer object, but since
    // scanning starts from every "{" character (string-content or not), the brace inside the
    // string also kicks off its own (unterminated, in this case not actually — see below) scan.
    expect(extractBalancedJsonObjects('{"a": "{not a nested obj}"}')).toEqual([
      '{"a": "{not a nested obj}"}',
      "{not a nested obj}",
    ]);
  });
});
