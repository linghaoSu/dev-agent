import { useEffect, useRef, useState } from "react";
import type { DiffFile } from "@ci-agent/shared";
import { questionAnchorLabel, type QuestionRevision, type QuestionSelection } from "./private-questions.ts";

const codeAt = (node: Node) =>
  (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>("#rv-main code[data-question-file]");

function capture(range: Range, revision: QuestionRevision, files: ReadonlyMap<string, DiffFile>) {
  const first = codeAt(range.startContainer);
  const last = codeAt(range.endContainer);
  const table = first?.closest("table");
  if (!first || !last || !table || table !== last.closest("table")) return [];
  const split = table.classList.contains("rv-split-table");
  if (split && first.dataset.side !== last.dataset.side) return [];
  type Row = { fileId: string; hunkId: string; side: "old" | "new"; line: number; text: string; start: number; end: number };
  const groups: Row[][] = [];
  for (const code of table.querySelectorAll<HTMLElement>("code[data-question-file]")) {
    if (!range.intersectsNode(code) || (split && first.dataset.side !== code.dataset.side)) continue;
    const { questionFile: fileId, side } = code.dataset;
    const line = Number(code.dataset.number);
    const hunkId = code.closest<HTMLElement>("[data-hunk]")?.dataset.hunk;
    if (!fileId || !hunkId || !line || (side !== "old" && side !== "new") || !files.has(fileId)) return [];
    const slice = document.createRange();
    slice.selectNodeContents(code);
    const prefix = slice.cloneRange();
    if (first === code) slice.setStart(range.startContainer, range.startOffset);
    if (last === code) slice.setEnd(range.endContainer, range.endOffset);
    prefix.setEnd(slice.startContainer, slice.startOffset);
    const text = slice.toString();
    const start = prefix.toString().length + 1;
    const row: Row = { fileId, hunkId, side, line, text, start, end: start + text.length - 1 };
    const group = groups.at(-1);
    const previous = group?.at(-1);
    if (group && previous && previous.side === side && previous.line + 1 === line) group.push(row);
    else if (text) groups.push([row]);
  }
  // Empty rows can occur inside a range but cannot supply a first or last character.
  return groups.map(rows => {
    while (!rows.at(-1)!.text) rows.pop();
    const { fileId, hunkId, side, line, start } = rows[0]!;
    const tail = rows.at(-1)!;
    const anchor = { hunkId, side, line, ...(tail.line === line ? {} : { endLine: tail.line }) };
    return { ...revision, fileId, anchor, start, end: tail.end, excerpt: rows.map(row => row.text).join("\n"),
      label: questionAnchorLabel(files.get(fileId), fileId, anchor) };
  });
}

export function NativeQuestionSelection({ revision, files, add }: {
  revision: QuestionRevision;
  files: ReadonlyMap<string, DiffFile>;
  add: (items: QuestionSelection[]) => void;
}) {
  const [action, setAction] = useState<{ left: number; top: number; items: QuestionSelection[] } | null>(null);
  const dismissed = useRef(false);
  const callback = useRef(add);
  callback.current = add;
  useEffect(() => {
    let frame = 0;
    let dragging = false;
    const update = () => {
      const selection = getSelection();
      if (dragging || dismissed.current || !selection?.rangeCount || selection.isCollapsed) return setAction(null);
      const range = selection.getRangeAt(0);
      const items = capture(range, revision, files);
      if (!items.length) return setAction(null);
      // The bounding box of a split-table selection can include the opposite column.
      // Prefer the visible end the reader dragged to, then try beside any occluding panel.
      const first = codeAt(range.startContainer)!;
      const last = codeAt(range.endContainer)!;
      const main = first.closest("#rv-main")!.getBoundingClientRect();
      const pane = first.closest(".rv-diff-scroll")?.getBoundingClientRect() ?? main;
      const top = Math.max(0, main.top);
      const bottom = Math.min(innerHeight, main.bottom);
      const left = Math.max(0, main.left, pane.left);
      const right = Math.min(innerWidth, main.right, pane.right);
      const rect = range.getBoundingClientRect();
      if (rect.bottom <= Math.max(top, pane.top) || rect.top >= Math.min(bottom, pane.bottom) || rect.right <= left || rect.left >= right) return setAction(null);
      const obstacles = [...document.querySelectorAll(".rv-question-dialog,.rv-chat-launcher,.rv-composer,.rv-action-dock,.rv-file-header,.rv-hunk-heading")]
        .map(el => el.getBoundingClientRect()).filter(r => r.width && r.bottom > top && r.top < bottom);
      const backwards = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset;
      for (const start of [backwards, !backwards]) {
        const tip = range.cloneRange();
        tip.collapse(start);
        const point = tip.getClientRects()[0] ?? (start ? first : last).getBoundingClientRect();
        const x = Math.min(right, Math.max(left, point.left));
        const y = Math.min(bottom - 40, Math.max(top + 4, point.top));
        const candidates: [number, number][] = [
          [x, start ? point.top - 42 : point.bottom + 6],
          [x, start ? point.bottom + 6 : point.top - 42],
          [x - 130, y], [x + 6, y],
          ...obstacles.filter(r => r.top < y + 36 && r.bottom > y && r.left <= x + 124 && r.right >= x)
            .flatMap((r): [number, number][] => [[r.left - 130, y], [r.right + 6, y]]),
        ];
        for (const [px, py] of candidates) {
          if (py < top || py + 36 > bottom || px + 124 < left || px > right) continue;
          const at = Math.max(left, Math.min(right - 124, px));
          if (obstacles.some(r => r.left < at + 124 && r.right > at && r.top < py + 36 && r.bottom > py)) continue;
          return setAction({ items, left: at, top: py });
        }
      }
      setAction(null);
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(update); };
    const reset = () => { dismissed.current = false; schedule(); };
    const down = (event: PointerEvent) => {
      if ((event.target as Element).closest(".rv-chat-add")) return;
      dragging = true;
      setAction(null);
    };
    const up = () => { dragging = false; schedule(); };
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || dismissed.current || dragging) return;
      const selection = getSelection();
      if (!selection?.rangeCount || selection.isCollapsed) return;
      const range = selection.getRangeAt(0);
      if (!codeAt(range.startContainer)) return;
      if (event.altKey && event.key === "Enter") {
        const items = capture(range, revision, files);
        if (!items.length) return;
        callback.current(items);
      } else if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismissed.current = true;
      setAction(null);
    };
    document.addEventListener("selectionchange", reset);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", up, true);
    document.addEventListener("keydown", key, true);
    document.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", reset);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", up, true);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, [files, revision]);
  return action && <button type="button" className="rv-chat-add rv-btn rv-primary"
    style={{ left: action.left, top: action.top }} onMouseDown={event => event.preventDefault()}
    onClick={() => { dismissed.current = true; add(action.items); setAction(null); }}>添加到对话</button>;
}
