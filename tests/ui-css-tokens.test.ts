import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * An undefined CSS custom property fails silently.
 *
 * `background: var(--surface-1)` where the token is actually `--surface`
 * renders transparent, and `font-family: var(--body, inherit)` where the token
 * is `--body-font` silently inherits monospace. Both shipped in this codebase
 * and both were found by looking at a screenshot rather than by any gate —
 * which is exactly the kind of bug a machine should catch.
 */
describe("CSS custom properties", () => {
  it("never references a token that is not defined", async () => {
    const css = await readFile(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");

    const defined = new Set([...css.matchAll(/^\s*(--[A-Za-z0-9-]+)\s*:/gm)].map((match) => match[1]!));
    // Captures the token name only; a fallback (`var(--x, y)`) is irrelevant to
    // whether the token itself exists.
    const used = new Set([...css.matchAll(/var\(\s*(--[A-Za-z0-9-]+)/g)].map((match) => match[1]!));

    expect([...used].filter((token) => !defined.has(token)).sort()).toEqual([]);
  });
});
