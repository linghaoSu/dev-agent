import { describe, expect, it } from "vitest";

import { backOf, isBackShortcut, isForwardShortcut, pendingReopen, requestReopen, returnOf, takeReopen } from "../apps/web/src/views/review/jump-back.ts";

/** §13.11 the way back after「跳到那里」: what the history entries carry and who reopens the card. */
describe("jump back", () => {
  it("reads the entry a jump left, and ignores anything else in the router state", () => {
    expect(returnOf({ rvReturn: { scrollTop: 4934, card: { id: "badge:f15.h1:from:f4.h12:709", codeScroll: 598 } } })).toEqual({
      scrollTop: 4934,
      card: { id: "badge:f15.h1:from:f4.h12:709", codeScroll: 598 },
    });
    expect(returnOf({ rvReturn: { scrollTop: 10, card: null } })).toEqual({ scrollTop: 10, card: null });
    // The card's expanded lines come back with it, so its scroll lands on the same code (!263 review).
    const expanded = { above: { top: [], bottom: [{ oldLine: 1015, newLine: 1003, text: "  <demo-form-item" }], end: 1034 } };
    expect(returnOf({ rvReturn: { scrollTop: 1, card: { id: "x", codeScroll: 40, expanded } } })!.card).toEqual({ id: "x", codeScroll: 40, expanded });
    expect(returnOf({ rvReturn: { scrollTop: "10" } })).toBeNull();
    expect(returnOf(null)).toBeNull();
    expect(returnOf({ other: 1 })).toBeNull();
  });

  it("reads the bar's label on the entry a jump landed on", () => {
    expect(backOf({ rvBack: { label: "servingForm.ts:100" } })).toEqual({ label: "servingForm.ts:100" });
    expect(backOf({ rvBack: {} })).toBeNull();
    expect(backOf(undefined)).toBeNull();
  });

  it("only reopens a hidden declaration on the same review and commit", () => {
    const reveal = { fileId: "f1", first: 91, last: 101, line: 96 };
    const state = { rvBack: { label: "a.ts:1", scope: "original", reveal } };
    expect(backOf(state, "original")).toEqual({ label: "a.ts:1", reveal });
    expect(backOf(state, "changed")).toBeNull();
    expect(backOf(state)).toBeNull();
  });

  it.each(["token", "discussion"])("only restores a %s in the original viewer and review scope", kind => {
    const anchor = { scope: "reader/project/view/commit", kind, id: "f1#o0", fileId: "f1", hunkId: "h", line: "42", offset: 108 };
    const state = { rvReturn: { scrollTop: 700, card: null, anchor } };
    expect(returnOf(state, anchor.scope)).toEqual(state.rvReturn);
    expect(returnOf(state, "reader/project/view/new-commit")).toBeNull();
    expect(returnOf(state, "other/project/view/commit")).toBeNull();
    expect(returnOf(state, "reader/peer/view/commit")).toBeNull();
  });

  it("takes Alt+← alone as Back", () => {
    const key = (extra: Partial<KeyboardEvent> = {}) => ({ key: "ArrowLeft", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, ...extra });
    expect(isBackShortcut(key())).toBe(true);
    expect(isBackShortcut(key({ shiftKey: true }))).toBe(false);
    expect(isBackShortcut(key({ metaKey: true }))).toBe(false);
    expect(isBackShortcut(key({ altKey: false }))).toBe(false);
    expect(isBackShortcut(key({ key: "ArrowRight" }))).toBe(false);
    expect(isForwardShortcut(key({ key: "ArrowRight" }))).toBe(true);
    expect(isForwardShortcut(key({ key: "ArrowRight", ctrlKey: true }))).toBe(false);
    expect(isForwardShortcut(key({ key: "ArrowRight", altKey: false }))).toBe(false);
  });

  it("hands the card to reopen to the trigger with its id, once", () => {
    requestReopen({ id: "line:f15.h1:add:100", codeScroll: 12 });
    expect(takeReopen("badge:other")).toBeNull();
    expect(pendingReopen()).not.toBeNull();
    expect(takeReopen("line:f15.h1:add:100")).toEqual({ id: "line:f15.h1:add:100", codeScroll: 12 });
    expect(takeReopen("line:f15.h1:add:100")).toBeNull();
    expect(pendingReopen()).toBeNull();
  });
});
