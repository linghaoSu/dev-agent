/**
 * §13.11 page-level way back after a jump (「跳到那里」 from a move card or
 * badge). The way back is the browser's own history: before the jump, the
 * entry being left records where the reader was (`rvReturn`: the main
 * area's scroll and the open card); the new entry carries `rvBack`, the
 * label of its「← 返回」bar. So the bar, the browser's Back and Alt+← all
 * do the same thing, and several jumps unwind one at a time.
 *
 * Both live in React Router's `location.state` (`history.state.usr`).
 */

/** The move card open at the jump, to reopen (pinned) on the way back. */
export interface ReturnCard {
  /** `MoveTrigger`'s id: which marker or badge owns the card. */
  id: string;
  /** The card's code area scroll. */
  codeScroll: number;
  /** The unchanged lines read into the card (by gap, "above" / "below"), so the scroll lands on the same code. */
  expanded?: Record<string, ExpandedGap>;
}

/** A card gap's lines as read (`GapState` without its transient fields). */
export interface ExpandedGap {
  top: Array<{ oldLine?: number; newLine?: number; text: string }>;
  bottom: Array<{ oldLine?: number; newLine?: number; text: string }>;
  end: number | null;
}

/** History state has a size limit: past this many read lines the card reopens folded (and at the move). */
export const MAX_REMEMBERED_LINES = 2000;

/** What the entry left behind restores. */
export interface JumpReturn {
  scrollTop: number;
  card: ReturnCard | null;
  anchor?: ReturnAnchor;
}

/** Only locators and geometry. Review content is reloaded under the current viewer. */
interface ReturnAnchor {
  scope: string;
  kind: "token" | "discussion";
  id: string;
  offset: number;
  fileId?: string;
  hunkId?: string;
  line?: string;
}

/** What the entry jumped to shows: 「← 返回 {label}」. */
export interface JumpBack {
  label: string;
  reveal?: { fileId: string; first: number; last: number; line: number };
}

type RouterState = { usr?: unknown; key?: string; idx?: number } & Record<string, unknown>;

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" ? (value as Record<string, unknown>) : null);

/** Writes `rvReturn` onto the current history entry, keeping the router's own fields. */
export function rememberJump(entry: JumpReturn): void {
  const state = (record(window.history.state) ?? {}) as RouterState;
  const usr = record(state.usr) ?? {};
  window.history.replaceState({ ...state, usr: { ...usr, rvReturn: entry } }, "");
}

export function rememberReviewAnchor(main: HTMLElement, source: HTMLElement, scope: string) {
  const id = source.dataset.tok ?? source.dataset.discussion;
  if (!id) return;
  const fileId = source.closest(".rv-diff-file")?.id.slice("rv-file-".length);
  const hunkId = source.closest(".rv-hunk[id]")?.id.slice("rv-hunk-".length);
  const line = source.closest<HTMLElement>("code[data-number]")?.dataset.number;
  const offset = source.getBoundingClientRect().top - main.getBoundingClientRect().top;
  rememberJump({ scrollTop: main.scrollTop, card: null, anchor: {
    scope, kind: source.dataset.tok ? "token" : "discussion", id, offset,
    ...(fileId && { fileId }), ...(hunkId && { hunkId }), ...(line && { line }),
  } });
}

export function returnOf(state: unknown, scope?: string): JumpReturn | null {
  const value = record(record(state)?.rvReturn);
  if (!value || typeof value.scrollTop !== "number") return null;
  const card = record(value.card);
  const anchor = record(value.anchor);
  let restore: ReturnAnchor | undefined;
  if (anchor) {
    if (!scope || anchor.scope !== scope || (anchor.kind !== "token" && anchor.kind !== "discussion") ||
      typeof anchor.id !== "string" || typeof anchor.offset !== "number") return null;
    restore = {
      scope, kind: anchor.kind, id: anchor.id, offset: anchor.offset,
      ...(typeof anchor.fileId === "string" && { fileId: anchor.fileId }),
      ...(typeof anchor.hunkId === "string" && { hunkId: anchor.hunkId }),
      ...(typeof anchor.line === "string" && { line: anchor.line }),
    };
  }
  return {
    scrollTop: value.scrollTop,
    ...(restore && { anchor: restore }),
    card:
      card && typeof card.id === "string"
        ? {
            id: card.id,
            codeScroll: typeof card.codeScroll === "number" ? card.codeScroll : 0,
            ...(record(card.expanded) ? { expanded: card.expanded as Record<string, ExpandedGap> } : {}),
          }
        : null,
  };
}

export function backOf(state: unknown, scope?: string): JumpBack | null {
  const value = record(record(state)?.rvBack);
  if (!value || typeof value.label !== "string" || (value.scope !== undefined && value.scope !== scope)) return null;
  const reveal = record(value.reveal);
  if (reveal && scope && value.scope === scope && typeof reveal.fileId === "string" &&
      typeof reveal.first === "number" && typeof reveal.last === "number" && typeof reveal.line === "number") {
    return { label: value.label, reveal: { fileId: reveal.fileId, first: reveal.first, last: reveal.last, line: reveal.line } };
  }
  return { label: value.label };
}

/** Alt+← outside text fields, without other modifiers. */
export function isBackShortcut(event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">): boolean {
  return event.key === "ArrowLeft" && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

export function isForwardShortcut(event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">): boolean {
  return event.key === "ArrowRight" && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

// ---------------------------------------------------------------------------
// The card to reopen: taken by the `MoveTrigger` with that id once it renders
// ---------------------------------------------------------------------------

let pending: ReturnCard | null = null;
const listeners = new Set<() => void>();

export function subscribeReopen(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function pendingReopen(): ReturnCard | null {
  return pending;
}

export function requestReopen(card: ReturnCard | null): void {
  pending = card;
  for (const listener of listeners) listener();
}

/** The trigger with this id takes the request (once). */
export function takeReopen(id: string): ReturnCard | null {
  if (pending?.id !== id) return null;
  const card = pending;
  pending = null;
  return card;
}
