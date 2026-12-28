/** Read unified diff hunks with line numbers on each side, including context. */
export interface DiffLine {
  kind: " " | "-" | "+";
  text: string;
  /** Set for " " and "-". */
  oldLine?: number;
  /** Set for " " and "+". */
  newLine?: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

export function parseUnifiedDiff(diff: string, onLine?: (line: DiffLine, offset: number) => void): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  let offset = 0;
  for (const raw of diff.split("\n")) {
    const start = offset;
    offset += raw.length + 1;
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      current = {
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        lines: [],
      };
      hunks.push(current);
      oldLine = current.oldStart;
      newLine = current.newStart;
      continue;
    }
    if (!current || raw.startsWith("\\")) continue;
    const oldDone = oldLine >= current.oldStart + current.oldLines;
    const newDone = newLine >= current.newStart + current.newLines;
    if (oldDone && newDone) continue;
    const kind = raw[0];
    if (kind === "+") {
      current.lines.push({ kind: "+", text: raw.slice(1), newLine });
      newLine += 1;
    } else if (kind === "-") {
      current.lines.push({ kind: "-", text: raw.slice(1), oldLine });
      oldLine += 1;
    } else if (kind === " " || raw === "") {
      // A blank context line can arrive without its leading space.
      current.lines.push({ kind: " ", text: raw.slice(1), oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    } else continue;
    onLine?.(current.lines.at(-1)!, start);
  }
  return hunks;
}
