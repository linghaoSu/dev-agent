import { createHash } from "node:crypto";

import type { ReviewViewFragment } from "./ports/review-view-question.ts";

export const maxFragments = 8;
export const maxSelectionLines = 100;
export const maxSelectionBytes = 16 * 1024;

type Row = { oldLine?: number; newLine?: number; text: string };
type Range = Pick<ReviewViewFragment, "anchor" | "startColumn" | "endColumn">;

/** One budget per question, independently enforced at admission and at execution. */
export function fragmentReader() {
  let lines = 0;
  let bytes = 0;
  return (rows: Row[], { anchor, startColumn, endColumn }: Range) => {
    const { line, side, endLine = line, endSide = side } = anchor;
    const count = endLine - line + 1;
    if (side !== endSide || count < 1 || lines + count > maxSelectionLines) return;
    const key = side === "old" ? "oldLine" : "newLine";
    const selected = rows.filter(row => row[key] !== undefined && row[key]! >= line && row[key]! <= endLine);
    if (selected.length !== count || selected.some((row, index) => row[key] !== line + index)) return;
    const parts = selected.map(row => row.text);
    const last = parts.length - 1;
    if (startColumn !== undefined || endColumn !== undefined) {
      if (startColumn === undefined || endColumn === undefined ||
          !Number.isSafeInteger(startColumn) || !Number.isSafeInteger(endColumn) ||
          startColumn < 1 || startColumn > parts[0]!.length || endColumn < 1 || endColumn > parts[last]!.length ||
          (last === 0 && startColumn > endColumn) ||
          /[\uDC00-\uDFFF]/.test(parts[0]![startColumn - 1]!) ||
          /[\uD800-\uDBFF]/.test(parts[last]![endColumn - 1]!)) return;
      parts[last] = parts[last]!.slice(0, endColumn);
      parts[0] = parts[0]!.slice(startColumn - 1);
    }
    const text = parts.join("\n");
    lines += count;
    bytes += Buffer.byteLength(text);
    if (bytes > maxSelectionBytes) return;
    return { text, contentHash: createHash("sha256").update(text).digest("hex") };
  };
}
