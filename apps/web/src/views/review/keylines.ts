/**
 * §18.11 (docs/design/review-view-design.md): the unit's key lines marked
 * inside the diff — which rendered row carries which hint, numbered ①② in the
 * card's order. Pure; `DiffTable` draws the marks, `flashRow` lights up a
 * row a jump landed on.
 */

import type { DiffLine, KeyLine } from "@ci-agent/shared";

import { circledNumber } from "./readability.ts";
import { splitRows, stackedRows, type DiffRow } from "./trivia.ts";

export interface KeyLineMark {
  /** 1-based, the key line's place in the card. */
  number: number;
  path: string;
  line: number;
  note: string;
  /** The note's first line, for the pill. */
  head: string;
}

/** path → new-side line → the marks there, in card order. */
export type KeyLineMarks = ReadonlyMap<string, ReadonlyMap<number, readonly KeyLineMark[]>>;

/** The note's first non-blank line, trimmed. */
export function noteHead(note: string): string {
  return (
    note
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}

export function keyLineMarks(keyLines: readonly KeyLine[]): KeyLineMarks {
  const byPath = new Map<string, Map<number, KeyLineMark[]>>();
  keyLines.forEach((keyLine, position) => {
    if (!Number.isInteger(keyLine.line) || keyLine.line < 1) return;
    const lines = byPath.get(keyLine.path) ?? new Map<number, KeyLineMark[]>();
    byPath.set(keyLine.path, lines);
    const marks = lines.get(keyLine.line) ?? [];
    lines.set(keyLine.line, marks);
    marks.push({ number: position + 1, path: keyLine.path, line: keyLine.line, note: keyLine.note, head: noteHead(keyLine.note) });
  });
  return byPath;
}

const NONE: readonly KeyLineMark[] = [];

/**
 * The marks on one rendered row: a stacked row, or a split row's new (right) half.
 * Only a row with a new-side line counts — a deleted line never carries one.
 */
export function marksAtRow(marks: KeyLineMarks | undefined, path: string, row: DiffRow | undefined): readonly KeyLineMark[] {
  if (!marks || !row || row.newLine === undefined || row.line.kind === "del") return NONE;
  return marks.get(path)?.get(row.newLine) ?? NONE;
}

/** Which rendered rows of a hunk carry marks, by row position (stacked rows, or split pairs). */
export function markedRows(
  marks: KeyLineMarks | undefined,
  path: string,
  lines: DiffLine[],
  raw: boolean,
  split: boolean,
): Array<{ row: number; newLine: number; numbers: number[] }> {
  const halves = split ? splitRows(lines, raw).map(([, right]) => right) : stackedRows(lines, raw);
  return halves.flatMap((half, row) => {
    const found = marksAtRow(marks, path, half);
    return found.length ? [{ row, newLine: half!.newLine!, numbers: found.map((mark) => mark.number) }] : [];
  });
}

/** The pill's accessible name and its tooltip: the full note, with its number. */
export function markLabel(mark: KeyLineMark): string {
  return `本单元要看的行 ${circledNumber(mark.number)}：${mark.note}`;
}

export const FLASH_CLASS = "rv-flash";
const FLASH_MS = 1_100;

/**
 * Lights a row up for about a second after a jump landed on it (§18.11.2).
 * A CSS class so each cell's own background fades back; under reduced motion the CSS draws nothing.
 */
export function flashRow(element: Element | null | undefined): void {
  const row = element?.closest("tr") ?? element;
  if (!row) return;
  row.classList.remove(FLASH_CLASS);
  // Restart the animation when the same row is jumped to twice in a row.
  void (row as HTMLElement).offsetWidth;
  row.classList.add(FLASH_CLASS);
  window.setTimeout(() => row.classList.remove(FLASH_CLASS), FLASH_MS);
}

/**
 * §18.14.1: the key line being read — of the rendered ones (`tops[i]` is key
 * line i+1's top, `null` when not rendered), the one whose top is above the
 * reading line and nearest to it; several on one row: the first in card order.
 * `null` when none has reached the reading line yet.
 */
export function currentKeyLine(tops: ReadonlyArray<number | null>, readingLine: number): number | null {
  let best: number | null = null;
  let bestTop = -Infinity;
  tops.forEach((top, index) => {
    if (top === null || top > readingLine) return;
    if (top > bestTop) {
      bestTop = top;
      best = index + 1;
    }
  });
  return best;
}

/** §18.14.1: `src/a/very/long/name.ts:12` → the file name and line, for a one-line label. */
export function keyLineLocation(path: string, line: number): string {
  return `${path.split("/").pop() ?? path}:${line}`;
}
