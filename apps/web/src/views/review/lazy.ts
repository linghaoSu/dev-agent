/**
 * §13.4 lazy loading: when `diffLinesOmitted` is set, the view's hunks carry
 * no lines, and each file's lines come from `GET …/files/:fileId` once the
 * file nears the viewport (or once「插入建议」needs them).
 *
 * Per file: idle (placeholder) → loading → loaded | error; error → loading
 * only on an explicit retry, so a failing file does not refetch in a loop
 * while it stays on screen.
 */

import type { DiffFile, DiffHunk } from "@ci-agent/shared";

export type LazyStatus = "idle" | "loading" | "loaded" | "error";

export interface LazyFiles {
  status: Readonly<Record<string, LazyStatus>>;
  hunks: Readonly<Record<string, DiffHunk[]>>;
  errors: Readonly<Record<string, string>>;
}

export type LazyEvent =
  | { type: "need"; fileId: string }
  | { type: "loaded"; fileId: string; hunks: DiffHunk[] }
  | { type: "failed"; fileId: string; message: string }
  | { type: "retry"; fileId: string };

export const EMPTY_LAZY: LazyFiles = { status: {}, hunks: {}, errors: {} };

export function lazyStatus(state: LazyFiles, fileId: string): LazyStatus {
  return state.status[fileId] ?? "idle";
}

export function lazyReducer(state: LazyFiles, event: LazyEvent): LazyFiles {
  const current = lazyStatus(state, event.fileId);
  const set = (status: LazyStatus, patch: Partial<LazyFiles> = {}): LazyFiles => ({
    ...state,
    ...patch,
    status: { ...state.status, [event.fileId]: status },
  });
  switch (event.type) {
    case "need":
      return current === "idle" ? set("loading") : state;
    case "retry":
      return current === "error" ? set("loading") : state;
    case "loaded": {
      if (current !== "loading") return state;
      const { [event.fileId]: _cleared, ...errors } = state.errors;
      return set("loaded", { hunks: { ...state.hunks, [event.fileId]: event.hunks }, errors });
    }
    case "failed":
      return current === "loading" ? set("error", { errors: { ...state.errors, [event.fileId]: event.message } }) : state;
  }
}

/** Files to request now: marked loading and not already in flight. */
export function filesToFetch(state: LazyFiles, inFlight: ReadonlySet<string>): string[] {
  return Object.entries(state.status)
    .filter(([fileId, status]) => status === "loading" && !inFlight.has(fileId))
    .map(([fileId]) => fileId);
}

/**
 * The file as the page draws it: unchanged when lines were sent inline, with
 * the fetched hunks once loaded, null while its lines are still missing.
 * Fetched hunks are matched by id so the view's structure (and its trivia)
 * stays the source of truth.
 */
export function fileWithLines(file: DiffFile, omitted: boolean, state: LazyFiles): DiffFile | null {
  if (!omitted || file.binary || file.hunks.length === 0) return file;
  const fetched = state.hunks[file.fileId];
  if (!fetched) return null;
  const byId = new Map(fetched.map((hunk) => [hunk.hunkId, hunk]));
  return { ...file, hunks: file.hunks.map((hunk) => ({ ...hunk, lines: byId.get(hunk.hunkId)?.lines ?? [] })) };
}
