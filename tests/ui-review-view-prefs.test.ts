import { createRequire } from "node:module";

import { afterEach, describe, expect, it } from "vitest";

import {
  REVIEW_PREFS_KEY,
  REVIEW_PREF_DEFAULTS,
  diffModeParam,
  readReviewPref,
  readReviewPrefs,
  resolveReviewPref,
  useReviewPref,
  wrapParam,
  writeReviewPref,
  type ReviewPrefKey,
} from "../apps/web/src/views/review/prefs.ts";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return { store, getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };
}

const blocked = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
};

/** Renders a component that reads `key` through the hook, with `storage` as window.localStorage. */
function hookValue(storage: unknown, key: ReviewPrefKey, override?: unknown): string {
  (globalThis as { window?: unknown }).window = { localStorage: storage };
  const Probe = () => {
    const [value] = useReviewPref(key, override as never);
    return createElement("output", { children: JSON.stringify(value) });
  };
  return renderToStaticMarkup(createElement(Probe, {})).replace(/<\/?output>/g, "").replaceAll("&quot;", '"');
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe("§18.10.9 review view display preferences", () => {
  it("reads the defaults from empty storage", () => {
    expect(readReviewPrefs(memoryStorage())).toEqual({ diffMode: "stacked", wrap: true, rawDiff: false, sidebar: "pinned", peekHeight: null, unitAside: "open", sidebarWidth: null, i18nInline: true, i18nLocale: null });
    expect(readReviewPrefs(undefined)).toEqual(REVIEW_PREF_DEFAULTS);
    expect(hookValue(memoryStorage(), "diffMode")).toBe('"stacked"');
    expect(hookValue(memoryStorage(), "wrap")).toBe("true");
  });

  it("keeps a written choice across a reload, in one versioned entry", () => {
    const storage = memoryStorage();
    writeReviewPref(storage, "diffMode", "split");
    writeReviewPref(storage, "wrap", false);
    writeReviewPref(storage, "rawDiff", true);
    expect(JSON.parse(storage.store.get(REVIEW_PREFS_KEY)!)).toEqual({ diffMode: "split", wrap: false, rawDiff: true });
    // A fresh read (a new page) sees the same choices, through the hook too.
    expect(readReviewPref(storage, "diffMode")).toBe("split");
    expect(hookValue(storage, "diffMode")).toBe('"split"');
    expect(hookValue(storage, "wrap")).toBe("false");
    expect(hookValue(storage, "rawDiff")).toBe("true");
  });

  it("falls back to defaults on corrupt JSON or invalid fields, and keeps the valid ones", () => {
    expect(readReviewPrefs(memoryStorage({ [REVIEW_PREFS_KEY]: "{not json" }))).toEqual(REVIEW_PREF_DEFAULTS);
    expect(readReviewPrefs(memoryStorage({ [REVIEW_PREFS_KEY]: "[1,2]" }))).toEqual(REVIEW_PREF_DEFAULTS);
    expect(readReviewPrefs(memoryStorage({ [REVIEW_PREFS_KEY]: "null" }))).toEqual(REVIEW_PREF_DEFAULTS);
    const mixed = memoryStorage({ [REVIEW_PREFS_KEY]: JSON.stringify({ diffMode: "grid", wrap: "yes", rawDiff: true, peekHeight: -5, extra: 1 }) });
    expect(readReviewPrefs(mixed)).toEqual({ ...REVIEW_PREF_DEFAULTS, rawDiff: true });
    // Writing drops the invalid and unknown fields and keeps the valid one.
    writeReviewPref(mixed, "wrap", false);
    expect(JSON.parse(mixed.store.get(REVIEW_PREFS_KEY)!)).toEqual({ rawDiff: true, wrap: false });
    // An invalid value is not written.
    writeReviewPref(mixed, "diffMode", "grid" as never);
    expect(readReviewPref(mixed, "diffMode")).toBe("stacked");
  });

  it("does not throw when storage is blocked or full", () => {
    expect(readReviewPrefs(blocked)).toEqual(REVIEW_PREF_DEFAULTS);
    expect(() => writeReviewPref(blocked, "wrap", false)).not.toThrow();
    expect(hookValue(blocked, "diffMode")).toBe('"stacked"');
    // window.localStorage itself throwing (some private modes) is the same.
    const throwing = {};
    Object.defineProperty(throwing, "localStorage", {
      get() {
        throw new Error("SecurityError");
      },
    });
    (globalThis as { window?: unknown }).window = throwing;
    const Probe = () => createElement("output", { children: String(useReviewPref("wrap")[0]) });
    expect(renderToStaticMarkup(createElement(Probe, {}))).toBe("<output>true</output>");
  });

  it("lets the URL override the stored choice without storing it", () => {
    const storage = memoryStorage();
    writeReviewPref(storage, "diffMode", "stacked");
    writeReviewPref(storage, "wrap", true);
    const params = new URLSearchParams("diff=split&wrap=0");
    expect(diffModeParam(params)).toBe("split");
    expect(wrapParam(params)).toBe(false);
    expect(resolveReviewPref(storage, "diffMode", diffModeParam(params))).toBe("split");
    expect(hookValue(storage, "diffMode", diffModeParam(params))).toBe('"split"');
    expect(hookValue(storage, "wrap", wrapParam(params))).toBe("false");
    expect(readReviewPref(storage, "diffMode")).toBe("stacked");
    // Absent or invalid parameters leave the stored choice.
    const junk = new URLSearchParams("diff=grid&wrap=maybe");
    expect(diffModeParam(junk)).toBeNull();
    expect(wrapParam(junk)).toBeNull();
    expect(resolveReviewPref(storage, "diffMode", diffModeParam(junk))).toBe("stacked");
  });

  it("goes back to the stored choice when in-page navigation drops the URL parameter", () => {
    // useReviewPref re-resolves on every override change; this is the sequence it sees.
    const storage = memoryStorage();
    writeReviewPref(storage, "diffMode", "stacked");
    const urls = ["?unit=g1.u1&diff=split", "?unit=g1.u2&depth=1", "?unit=g1.u3&diff=grid"];
    expect(urls.map((url) => resolveReviewPref(storage, "diffMode", diffModeParam(new URLSearchParams(url))))).toEqual(["split", "stacked", "stacked"]);
    // A choice made while the override was shown is what comes back once it is gone.
    writeReviewPref(storage, "diffMode", "split");
    expect(resolveReviewPref(storage, "diffMode", diffModeParam(new URLSearchParams("?unit=g1.u2")))).toBe("split");
  });

  it("migrates the earlier per-preference keys until the entry has the field", () => {
    const storage = memoryStorage({ "ci-agent.review-view.raw-diff": "1", "rv.sidebar": "floating", "rv.peek.height": "480" });
    expect(readReviewPrefs(storage)).toEqual({ ...REVIEW_PREF_DEFAULTS, rawDiff: true, sidebar: "floating", peekHeight: 480 });
    writeReviewPref(storage, "rawDiff", false);
    expect(readReviewPref(storage, "rawDiff")).toBe(false);
    expect(readReviewPref(memoryStorage({ "rv.peek.height": "abc" }), "peekHeight")).toBeNull();
  });
});
