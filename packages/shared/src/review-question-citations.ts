import type { DiffFile, SourceEvidence, EvidenceVerification } from "./review-view.ts";

export function repositoryPath(path: string) {
  return path.length > 0 && path.length <= 1024 && !/[\\\x00-\x1f\x7f]/.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== ".." && part !== ".git");
}

export type QuestionCitation = SourceEvidence & EvidenceVerification & {
  href: string; side: "new" | "old"; questionId: string; index: number; endLine: number;
};

export function questionCitationTarget({ side, path, startLine, endLine }: QuestionCitation, files: Iterable<DiffFile>) {
  for (const file of files) {
    if ((side === "new" ? file.newPath : file.oldPath) !== path) continue;
    for (const hunk of file.hunks) {
      const start = side === "new" ? hunk.newStart : hunk.oldStart;
      const count = side === "new" ? hunk.newLines : hunk.oldLines;
      const line = Math.max(start, startLine);
      const last = Math.min(start + count - 1, endLine);
      if (line <= last) return { fileId: file.fileId, anchor: { hunkId: hunk.hunkId, side, line, endLine: last, endSide: side } };
    }
  }
}

/** Both ends resolve the same ordinal. The browser never supplies a repository path or SHA. */
export function questionCitations(questionId: string, answer: string) {
  const result: QuestionCitation[] = [];
  const link = /\[([^\]\n]{1,100})\]\((#code\/(head|base)\/([^\s()?#]{1,3072}):([1-9]\d{0,7})(?:-([1-9]\d{0,7}))?)\)/gu;
  for (const [, label, href, side, encoded, first, last] of answer.matchAll(link)) {
    let path;
    try { path = decodeURIComponent(encoded!); } catch { continue; }
    const startLine = Number(first);
    const endLine = Number(last ?? first);
    if (!repositoryPath(path) || endLine < startLine || result.some(item => item.href === href)) continue;
    const index = result.length;
    result.push({ id: `chat-${questionId}-${index}`, kind: "source", label: label!, href: href!, path,
      side: side === "base" ? "old" : "new", questionId, index, startLine, endLine, verification: "unverified" });
    if (result.length === 40) break;
  }
  return result;
}
