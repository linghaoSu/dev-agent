import { describe, expect, it } from "vitest";

import { copyText, type ClipboardEnv } from "../apps/web/src/lib/clipboard.ts";

/**
 * The console's one copy path (apps/web/src/lib/clipboard.ts). The repo has
 * no jsdom, so the document here is a hand-built fake carrying just what the
 * fallback touches: focus, the selection, a textarea and execCommand.
 */

interface FakeElement {
  tagName: string;
  value: string;
  style: { cssText: string };
  attributes: Record<string, string>;
  tabIndex: number;
  parent: FakeElement | null;
  children: FakeElement[];
  selected: string | null;
  container: string | null;
  setAttribute(name: string, value: string): void;
  appendChild(child: FakeElement): void;
  remove(): void;
  focus(): void;
  select(): void;
  setSelectionRange(start: number, end: number): void;
  closest(selector: string): FakeElement | null;
}

function fakeDocument({ copies = true, throws = false }: { copies?: boolean; throws?: boolean } = {}) {
  const log: string[] = [];
  const doc = {
    activeElement: null as FakeElement | null,
    body: null as unknown as FakeElement,
    clipboard: null as string | null,
    ranges: ["page-range"] as string[],
    createElement(tagName: string): FakeElement {
      return element(tagName.toUpperCase());
    },
    getSelection() {
      return {
        get rangeCount() {
          return doc.ranges.length;
        },
        getRangeAt: (index: number) => doc.ranges[index],
        removeAllRanges: () => {
          doc.ranges = [];
        },
        addRange: (range: string) => {
          doc.ranges.push(range);
        },
      };
    },
    execCommand(command: string): boolean {
      log.push(`exec:${command}`);
      if (throws) throw new Error("not allowed");
      const active = doc.activeElement;
      if (copies && command === "copy" && active?.selected !== null && active?.selected !== undefined) doc.clipboard = active.selected;
      return copies;
    },
  };
  function element(tagName: string, container: string | null = null): FakeElement {
    const self: FakeElement = {
      tagName,
      value: "",
      style: { cssText: "" },
      attributes: {},
      tabIndex: 0,
      parent: null,
      children: [],
      selected: null,
      container,
      setAttribute(name, value) {
        self.attributes[name] = value;
      },
      appendChild(child) {
        child.parent = self;
        self.children.push(child);
        log.push(`append:${tagName}${container ? `(${container})` : ""}`);
      },
      remove() {
        if (self.parent) self.parent.children = self.parent.children.filter((child) => child !== self);
        self.parent = null;
        log.push(`remove:${tagName}`);
      },
      focus() {
        doc.activeElement = self;
        doc.ranges = [];
      },
      select() {
        self.selected = self.value;
      },
      setSelectionRange(start, end) {
        self.selected = self.value.slice(start, end);
      },
      closest(selector) {
        let node: FakeElement | null = self;
        while (node) {
          if (node.container && selector.includes(node.container)) return node;
          node = node.parent;
        }
        return null;
      },
    };
    return self;
  }
  doc.body = element("BODY");
  return { doc, log, element };
}

const asDoc = (doc: unknown) => doc as Document;

describe("copyText", () => {
  it("uses the async clipboard in a secure context and leaves the page alone", async () => {
    const { doc, log } = fakeDocument();
    const written: string[] = [];
    const env: ClipboardEnv = { isSecureContext: true, clipboard: { writeText: async (text: string) => void written.push(text) }, document: asDoc(doc) };
    expect(await copyText("apps/web/a.ts", env)).toBe(true);
    expect(written).toEqual(["apps/web/a.ts"]);
    expect(log).toEqual([]);
  });

  it("falls back to execCommand when the async clipboard refuses (permission, self-signed certificate)", async () => {
    const { doc, log } = fakeDocument();
    const env: ClipboardEnv = { isSecureContext: true, clipboard: { writeText: () => Promise.reject(new DOMException("denied", "NotAllowedError")) }, document: asDoc(doc) };
    expect(await copyText("a.ts:12", env)).toBe(true);
    expect(doc.clipboard).toBe("a.ts:12");
    expect(log).toEqual(["append:BODY", "exec:copy", "remove:TEXTAREA"]);
    expect(doc.body.children).toEqual([]);
  });

  it("on an insecure page copies synchronously, inside the click, and puts focus and the selection back", () => {
    const { doc, log, element } = fakeDocument();
    const button = element("BUTTON");
    doc.body.appendChild(button);
    doc.activeElement = button;
    log.length = 0;
    // A secure-context API that must not be touched on an http page.
    const env: ClipboardEnv = { isSecureContext: false, clipboard: { writeText: () => Promise.reject(new Error("must not be called")) }, document: asDoc(doc) };
    const pending = copyText("src/x.ts", env);
    // Before anything is awaited: the user activation is still there.
    expect(log).toEqual(["append:BODY", "exec:copy", "remove:TEXTAREA"]);
    expect(doc.clipboard).toBe("src/x.ts");
    expect(doc.activeElement).toBe(button);
    expect(doc.ranges).toEqual(["page-range"]);
    return expect(pending).resolves.toBe(true);
  });

  it("puts the textarea inside the focused dialog so a focus trap cannot block the selection", async () => {
    const { doc, log, element } = fakeDocument();
    const dialog = element("DIALOG", "dialog");
    const button = element("BUTTON");
    doc.body.appendChild(dialog);
    dialog.appendChild(button);
    doc.activeElement = button;
    log.length = 0;
    expect(await copyText("x", { isSecureContext: false, document: asDoc(doc) })).toBe(true);
    expect(log[0]).toBe("append:DIALOG(dialog)");
    expect(doc.activeElement).toBe(button);
  });

  it("is false only when every way failed", async () => {
    const refused = { writeText: () => Promise.reject(new Error("denied")) };
    expect(await copyText("x", { isSecureContext: true, clipboard: refused, document: asDoc(fakeDocument({ copies: false }).doc) })).toBe(false);
    const throwing = fakeDocument({ throws: true });
    expect(await copyText("x", { isSecureContext: false, document: asDoc(throwing.doc) })).toBe(false);
    expect(throwing.doc.body.children).toEqual([]);
    expect(await copyText("x", { isSecureContext: false, document: undefined })).toBe(false);
  });
});
