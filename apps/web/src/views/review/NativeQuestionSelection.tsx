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
      const rect = range.getBoundingClientRect();
      const pane = codeAt(range.startContainer)?.closest(".rv-diff-scroll")?.getBoundingClientRect();
      const main = codeAt(range.startContainer)?.closest("#rv-main")?.getBoundingClientRect();
      const top = Math.max(rect.top, pane?.top ?? 0, main?.top ?? 0, 0);
      const bottom = Math.min(rect.bottom, pane?.bottom ?? innerHeight, main?.bottom ?? innerHeight, innerHeight);
      const left = Math.max(rect.left, pane?.left ?? 0, 0);
      const right = Math.min(rect.right, pane?.right ?? innerWidth, innerWidth);
      if (bottom <= top || right <= left) return setAction(null);
      const obstacles = [...document.querySelectorAll(".rv-question-dialog,.rv-chat-launcher,.rv-composer,.rv-action-dock")].map(el => el.getBoundingClientRect());
      for (const y of [top - 42, bottom + 6]) {
        if (y < 4 || y > innerHeight - 40) continue;
        for (const x of [left, right - 124]) {
          const px = Math.max(4, Math.min(innerWidth - 128, x));
          if (obstacles.some(r => r.left < px + 124 && r.right > px && r.top < y + 36 && r.bottom > y)) continue;
          return setAction({ items, left: px, top: y });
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
