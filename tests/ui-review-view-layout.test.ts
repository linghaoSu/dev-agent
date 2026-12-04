import { describe, expect, it } from "vitest";

import { collapseAll, fileFoldKey } from "../apps/web/src/views/review/fold.ts";
import { clampSidebarWidth, layoutShortcut, readSidebarMode, resizedSidebarWidth, writeSidebarMode } from "../apps/web/src/views/review/layout.ts";
import { readReviewPref, writeReviewPref } from "../apps/web/src/views/review/prefs.ts";
import { REVIEW_PREFS_KEY } from "../apps/web/src/views/review/prefs.ts";
import { placeTip } from "../apps/web/src/views/review/Tooltip.tsx";

function key(name: string, extra: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; defaultPrevented: boolean }> = {}) {
  return { key: name, ctrlKey: false, metaKey: false, altKey: false, defaultPrevented: false, ...extra };
}

describe("review view reading layout (§18.10)", () => {
  it("persists the sidebar mode, pinned unless floating was chosen", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (name: string) => store.get(name) ?? null, setItem: (name: string, value: string) => void store.set(name, value) };
    expect(readSidebarMode(storage)).toBe("pinned");
    writeSidebarMode(storage, "floating");
    expect(JSON.parse(store.get(REVIEW_PREFS_KEY) ?? "{}")).toEqual({ sidebar: "floating" });
    expect(readSidebarMode(storage)).toBe("floating");
    store.set(REVIEW_PREFS_KEY, JSON.stringify({ sidebar: "something-else" }));
    expect(readSidebarMode(storage)).toBe("pinned");
  });

  it("falls back to pinned when storage is blocked", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readSidebarMode(blocked)).toBe("pinned");
    expect(() => writeSidebarMode(blocked, "floating")).not.toThrow();
  });

  it("maps [, f and Esc to the layout actions", () => {
    expect(layoutShortcut(key("["), false)).toBe("toggle-sidebar");
    expect(layoutShortcut(key("f"), false)).toBe("toggle-fullscreen");
    expect(layoutShortcut(key("F"), false)).toBe("toggle-fullscreen");
    expect(layoutShortcut(key("Escape"), false)).toBe("escape");
    expect(layoutShortcut(key("g"), false)).toBeNull();
  });

  it("leaves typing, modified keys and handled events alone", () => {
    expect(layoutShortcut(key("f"), true)).toBeNull();
    expect(layoutShortcut(key("["), true)).toBeNull();
    expect(layoutShortcut(key("Escape"), true)).toBeNull();
    expect(layoutShortcut(key("f", { metaKey: true }), false)).toBeNull();
    expect(layoutShortcut(key("[", { ctrlKey: true }), false)).toBeNull();
    expect(layoutShortcut(key("f", { altKey: true }), false)).toBeNull();
    expect(layoutShortcut(key("Escape", { defaultPrevented: true }), false)).toBeNull();
  });
});

describe("tooltip placement (§18.10.7)", () => {
  const viewport = { width: 1000, height: 800 };
  it("sits above the target, centred", () => {
    expect(placeTip({ top: 300, bottom: 320, left: 400, width: 20 }, { width: 100, height: 30 }, viewport)).toEqual({ left: 360, top: 264, below: false });
  });
  it("flips below when there is no room above, and stays in the viewport", () => {
    expect(placeTip({ top: 20, bottom: 40, left: 2, width: 20 }, { width: 100, height: 30 }, viewport)).toEqual({ left: 8, top: 46, below: true });
    expect(placeTip({ top: 300, bottom: 320, left: 990, width: 10 }, { width: 100, height: 30 }, viewport).left).toBe(892);
  });
});

describe("collapse all (§18.10.6)", () => {
  const scope = [
    { fileId: "f1", shown: ["f1.h1"], viewable: ["f1.h1"] },
    { fileId: "f2", shown: ["f2.h1", "f2.h2"], viewable: ["f2.h1", "f2.h2"] },
  ];
  it("closes every file of the page and keeps hunk overrides", () => {
    expect(collapseAll({ "f2.h1": "open", [fileFoldKey("f1")]: "open" }, scope)).toEqual({
      "f2.h1": "open",
      [fileFoldKey("f1")]: "closed",
      [fileFoldKey("f2")]: "closed",
    });
  });
  it("returns the same object when everything is already closed", () => {
    const closed = { [fileFoldKey("f1")]: "closed", [fileFoldKey("f2")]: "closed" } as const;
    expect(collapseAll(closed, scope)).toBe(closed);
  });
});

describe("§18.10.10 the sidebar's dragged width", () => {
  const storage = () => {
    const data = new Map<string, string>();
    return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) };
  };

  it("stays between 240 and 480 px, in whole pixels", () => {
    expect(clampSidebarWidth(100)).toBe(240);
    expect(clampSidebarWidth(900)).toBe(480);
    expect(clampSidebarWidth(301.6)).toBe(302);
    expect(resizedSidebarWidth(278, -60)).toBe(240);
    expect(resizedSidebarWidth(278, 16)).toBe(294);
  });

  it("is kept in this browser; null (the double click) is the layout's default; anything else stored is ignored", () => {
    const store = storage();
    expect(readReviewPref(store, "sidebarWidth")).toBeNull();
    writeReviewPref(store, "sidebarWidth", 320);
    expect(readReviewPref(store, "sidebarWidth")).toBe(320);
    writeReviewPref(store, "sidebarWidth", null);
    expect(readReviewPref(store, "sidebarWidth")).toBeNull();
    writeReviewPref(store, "sidebarWidth", 900);
    expect(readReviewPref(store, "sidebarWidth")).toBeNull();
  });
});
