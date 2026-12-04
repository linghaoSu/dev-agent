import { describe, expect, it } from "vitest";

import { layoutShortcut } from "../apps/web/src/views/review/layout.ts";
import { LAYERED_KEYS, REVIEW_SHORTCUTS, matchesShortcut, shortcutHint, type ShortcutScope } from "../apps/web/src/views/review/shortcuts.ts";

/** The review view's shortcut table: no key taken twice where both listeners hear it. */

const keysOf = (scope: ShortcutScope) => REVIEW_SHORTCUTS.filter((each) => each.scope === scope).flatMap((each) => each.keys.map((key) => ({ key, id: each.id })));

const press = (key: string, extra: Partial<{ code: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({
  key,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  defaultPrevented: false,
  ...extra,
});

describe("review view shortcuts", () => {
  it("takes each key once per scope", () => {
    for (const scope of ["page", "card", "token", "peek"] as const) {
      const seen = new Map<string, string>();
      for (const { key, id } of keysOf(scope)) {
        expect(seen.get(key), `${scope}: ${key} 同时绑给了 ${seen.get(key)} 和 ${id}`).toBeUndefined();
        seen.set(key, id);
      }
    }
  });

  it("keeps page keys (heard everywhere) out of the other scopes, Esc apart", () => {
    const page = new Set(keysOf("page").map((each) => each.key));
    for (const scope of ["card", "token", "peek"] as const) {
      for (const { key, id } of keysOf(scope)) {
        if (LAYERED_KEYS.has(key)) continue;
        expect(page.has(key), `${id} 的 ${key} 与整页快捷键冲突`).toBe(false);
      }
    }
  });

  it("uses no Alt + letter: the browser's address bar (Alt+D) and macOS's ⌥ characters take them", () => {
    for (const each of REVIEW_SHORTCUTS) for (const key of each.keys) expect(key, each.id).not.toMatch(/Alt\+[A-Z]$/);
  });

  it("the page's listener does what the table says", () => {
    const expected: Record<string, string> = { "[": "toggle-sidebar", "]": "toggle-aside", F: "toggle-fullscreen", J: "next-unit", K: "previous-unit", Escape: "escape" };
    for (const { key, id } of keysOf("page")) {
      expect(id).toBe(expected[key]);
      expect(layoutShortcut(press(key.length === 1 ? key.toLowerCase() : key), false)).toBe(id);
    }
  });

  it("「完整文档」is D, by key or physical key, never with Alt / Ctrl / ⌘", () => {
    expect(shortcutHint("card-docs")).toBe("D");
    expect(matchesShortcut(press("d", { code: "KeyD" }), "card-docs")).toBe(true);
    expect(matchesShortcut(press("D", { code: "KeyD", shiftKey: false }), "card-docs")).toBe(true);
    // A non-US layout or an input method: the physical key still counts.
    expect(matchesShortcut(press("в", { code: "KeyD" }), "card-docs")).toBe(true);
    expect(matchesShortcut(press("∂", { code: "KeyD", altKey: true }), "card-docs")).toBe(false);
    expect(matchesShortcut(press("d", { code: "KeyD", ctrlKey: true }), "card-docs")).toBe(false);
    expect(matchesShortcut(press("d", { code: "KeyD", metaKey: true }), "card-docs")).toBe(false);
    expect(matchesShortcut(press("f", { code: "KeyF" }), "card-docs")).toBe(false);
  });

  it("reads the hints off the table", () => {
    expect(shortcutHint("card-peek")).toBe("⌥↵");
    expect(shortcutHint("card-references")).toBe("⇧⌥↵");
  });
});
