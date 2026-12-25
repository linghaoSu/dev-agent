import { flashRow } from "./keylines.ts";
import type { QuestionSelection } from "./private-questions.ts";

export type ChatTarget = Pick<QuestionSelection, "fileId" | "anchor" | "start" | "end">;

function boundary(code: Element, offset: number): [Node, number] | null {
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const length = walker.currentNode.textContent?.length ?? 0;
    if (offset <= length) return [walker.currentNode, offset];
    offset -= length;
  }
  return null;
}

export function findChatCode(main: Element, target: ChatTarget) {
  const { fileId, anchor } = target;
  if (!anchor.hunkId) return [];
  const scope = '[data-hunk="' + CSS.escape(anchor.hunkId) + '"] code[data-question-file="' + CSS.escape(fileId) + '"]';
  const codes = [...main.querySelectorAll<HTMLElement>(scope + '[data-side="' + anchor.side + '"]')];
  return codes.filter(code => {
    const n = Number(code.dataset.number);
    return n >= anchor.line && n <= (anchor.endLine ?? anchor.line);
  });
}

/** One DOM range per line keeps the opposite diff column, gutters and annotations out. */
export function revealChatCode(codes: HTMLElement[], target: ChatTarget, panel: HTMLElement | null, close: () => void) {
  const first = codes[0]!;
  first.scrollIntoView({ block: "center", inline: "nearest" });
  const ranges: Range[] = [];
  for (const code of codes) {
    const line = Number(code.dataset.number);
    const range = document.createRange();
    range.selectNodeContents(code);
    const start = line === target.anchor.line && target.start ? boundary(code, target.start - 1) : null;
    const end = line === (target.anchor.endLine ?? target.anchor.line) && target.end ? boundary(code, target.end) : null;
    if (start) range.setStart(...start);
    if (end) range.setEnd(...end);
    ranges.push(range);
    flashRow(code);
  }
  const bounds = panel?.getBoundingClientRect();
  if (bounds && ranges.some(range => {
    const r = range.getBoundingClientRect();
    return r.left < bounds.right && r.right > bounds.left && r.bottom > bounds.top && r.top < bounds.bottom;
  })) close();
  const registry = (globalThis.CSS as unknown as { highlights?: Map<string, unknown> } | undefined)?.highlights;
  const Highlight = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!registry || !Highlight) return;
  const mark = new Highlight(...ranges);
  registry.set("rv-chat-reference", mark);
  return () => {
    if (registry.get("rv-chat-reference") === mark) registry.delete("rv-chat-reference");
  };
}
