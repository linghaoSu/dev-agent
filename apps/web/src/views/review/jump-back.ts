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
}

/** What the entry jumped to shows: 「← 返回 {label}」. */
export interface JumpBack {
  label: string;
}

type RouterState = { usr?: unknown; key?: string; idx?: number } & Record<string, unknown>;

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" ? (value as Record<string, unknown>) : null);

/** Writes `rvReturn` onto the current history entry, keeping the router's own fields. */
export function rememberJump(entry: JumpReturn): void {
  const state = (record(window.history.state) ?? {}) as RouterState;
  const usr = record(state.usr) ?? {};
  window.history.replaceState({ ...state, usr: { ...usr, rvReturn: entry } }, "");
}

export function returnOf(state: unknown): JumpReturn | null {
  const value = record(record(state)?.rvReturn);
  if (!value || typeof value.scrollTop !== "number") return null;
  const card = record(value.card);
  return {
    scrollTop: value.scrollTop,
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

export function backOf(state: unknown): JumpBack | null {
  const value = record(record(state)?.rvBack);
  return value && typeof value.label === "string" ? { label: value.label } : null;
}

/** Alt+← outside text fields, without other modifiers. */
export function isBackShortcut(event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">): boolean {
  return event.key === "ArrowLeft" && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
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
