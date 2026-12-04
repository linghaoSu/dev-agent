import { describe, expect, it } from "vitest";

import { HEADER_NOT_BLANK, isBlankHeaderClick, type HeaderClick } from "../apps/web/src/views/review/fold.ts";

/** §18.8.16 (4) a click on a file or hunk header's blank part folds it, as its fold button would. */

interface FakeNode {
  name: string;
  parent: FakeNode | null;
  /** A control or selectable text: matches `HEADER_NOT_BLANK`. */
  notBlank: boolean;
  closest: (selectors: string) => FakeNode | null;
  contains: (other: unknown) => boolean;
}

function node(name: string, parent: FakeNode | null, notBlank = false): FakeNode {
  const self: FakeNode = {
    name,
    parent,
    notBlank,
    closest(selectors) {
      expect(selectors).toBe(HEADER_NOT_BLANK);
      for (let at: FakeNode | null = self; at; at = at.parent) if (at.notBlank) return at;
      return null;
    },
    contains(other) {
      for (let at = other as FakeNode | null; at; at = at.parent) if (at === self) return true;
      return false;
    },
  };
  return self;
}

// <section>  <div.rv-file-header>  [button.rv-fold-btn] [svg icon] [a > code path] [span stats > span +12] [label 已看 > input]
const page = node("page", null);
const section = node("section", page);
const header = node("header", section);
const foldButton = node("button", header, true);
const icon = node("svg", header);
const link = node("a", header, true);
const path = node("code", link, true);
const stats = node("stats", header);
const added = node("+12", stats);
const label = node("label", header, true);
const box = node("input", label, true);
// A control around the header (e.g. a sticky wrapper with tabindex) must not make the whole header "not blank".
const focusable = node("main[tabindex]", null, true);
const inner = node("header-in-focusable", focusable);
const innerStats = node("stats", inner);

const click = (target: FakeNode, over: Partial<HeaderClick> = {}, currentTarget: FakeNode = header): HeaderClick => ({
  target: target as unknown as EventTarget,
  currentTarget: currentTarget as unknown as EventTarget,
  button: 0,
  detail: 1,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...over,
});
const none = { isCollapsed: true };

describe("§18.8.16 (4) clicking a header's blank part", () => {
  it("toggles on the header itself, the stats, an icon", () => {
    expect(isBlankHeaderClick(click(header), none)).toBe(true);
    expect(isBlankHeaderClick(click(added), none)).toBe(true);
    expect(isBlankHeaderClick(click(icon), none)).toBe(true);
  });

  it("does not toggle on a control or the path: the fold button, the link, 已看", () => {
    expect(isBlankHeaderClick(click(foldButton), none)).toBe(false);
    expect(isBlankHeaderClick(click(path), none)).toBe(false);
    expect(isBlankHeaderClick(click(link), none)).toBe(false);
    expect(isBlankHeaderClick(click(label), none)).toBe(false);
    expect(isBlankHeaderClick(click(box), none)).toBe(false);
  });

  it("names controls and selectable text in what is not blank", () => {
    for (const part of ["a", "button", "input", "label", "summary", "[tabindex]", "[role=button]", "code", ".rv-mono", ".rv-aside-strip"]) expect(HEADER_NOT_BLANK.split(",")).toContain(part);
  });

  it("ignores a control outside the header", () => {
    expect(isBlankHeaderClick(click(innerStats, {}, inner), none)).toBe(true);
  });

  it("does not toggle with text selected (a drag over the path ends in a click)", () => {
    expect(isBlankHeaderClick(click(added), { isCollapsed: false })).toBe(false);
  });

  it("does not toggle on the second click of a double click, another button or a modifier", () => {
    expect(isBlankHeaderClick(click(added, { detail: 2 }), none)).toBe(false);
    expect(isBlankHeaderClick(click(added, { button: 1 }), none)).toBe(false);
    for (const key of ["shiftKey", "ctrlKey", "metaKey", "altKey"] as const) expect(isBlankHeaderClick(click(added, { [key]: true }), none)).toBe(false);
  });

  it("does not toggle for a target outside the header or one that is not an element", () => {
    expect(isBlankHeaderClick(click(section), none)).toBe(false);
    expect(isBlankHeaderClick({ ...click(added), target: null }, none)).toBe(false);
  });
});
