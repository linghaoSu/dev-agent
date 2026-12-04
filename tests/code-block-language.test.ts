import { describe, expect, it } from "vitest";

import { resolveHighlightLanguage } from "../apps/web/src/components/ai-elements/code-block.tsx";

/**
 * A fence language is whatever the agent typed. Only the aliases below have a
 * grammar chunk to load; everything else must fall back to plain text rather
 * than attempting an import that does not exist.
 */
describe("code block language resolution", () => {
  it("maps the aliases an agent actually writes to a Shiki grammar", () => {
    expect(resolveHighlightLanguage("ts")).toBe("typescript");
    expect(resolveHighlightLanguage("js")).toBe("javascript");
    expect(resolveHighlightLanguage("yml")).toBe("yaml");
    expect(resolveHighlightLanguage("md")).toBe("markdown");
    expect(resolveHighlightLanguage("py")).toBe("python");
    expect(resolveHighlightLanguage("patch")).toBe("diff");
    expect(resolveHighlightLanguage("Dockerfile")).toBe("dockerfile");
    expect(resolveHighlightLanguage("bash")).toBe("shellscript");
  });

  it("falls back to plain text for anything with no grammar", () => {
    expect(resolveHighlightLanguage("rust")).toBeUndefined();
    expect(resolveHighlightLanguage("text")).toBeUndefined();
    expect(resolveHighlightLanguage(undefined)).toBeUndefined();
  });
});
