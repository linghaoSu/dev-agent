/**
 * Every keyboard shortcut of the review view, in one table, so a new one can
 * be checked against the ones already taken (tests/ui-review-view-shortcuts.test.ts).
 *
 * A scope is where the key is listened for:
 * - `page`: the whole page (layout.ts `layoutShortcut`), outside text fields;
 * - `card`: while the type card is open (HoverViews.tsx `TypeCard`);
 * - `token`: an identifier in the diff has focus (HoverViews.tsx `paneProps.onKeyDown`);
 * - `peek`: inside the definition / references peek (DefinitionPeek.tsx, ReferencesPeek.tsx).
 *
 * `page` keys reach every other scope too, so a key is taken at most once per
 * scope and, apart from the layered Esc, never both in `page` and elsewhere.
 * Alt + letter is avoided: Windows / Linux browsers keep it (Alt+D is the
 * address bar), and macOS turns ⌥ + letter into a character.
 */

export type ShortcutScope = "page" | "card" | "token" | "peek";

export interface ReviewShortcut {
  id: string;
  scope: ShortcutScope;
  /** Normalized combos: modifiers in the order Ctrl, Meta, Shift, Alt, then the key (`Alt+Enter`, `D`, `[`). */
  keys: readonly string[];
  /** What the key does, as the guide says it. */
  label: string;
}

export const REVIEW_SHORTCUTS: readonly ReviewShortcut[] = [
  { id: "toggle-sidebar", scope: "page", keys: ["["], label: "浮动 / 固定左栏" },
  { id: "toggle-aside", scope: "page", keys: ["]"], label: "展开 / 收起单元侧栏" },
  { id: "toggle-fullscreen", scope: "page", keys: ["F"], label: "进入 / 退出全屏" },
  { id: "next-unit", scope: "page", keys: ["J"], label: "下一个单元" },
  { id: "previous-unit", scope: "page", keys: ["K"], label: "上一个单元" },
  { id: "escape", scope: "page", keys: ["Escape"], label: "退出全屏 / 收回浮动左栏（弹层先关）" },

  { id: "token-enter", scope: "token", keys: ["Enter", "Space"], label: "钉住 / 取消钉住卡片" },
  { id: "token-move", scope: "token", keys: ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"], label: "在标识符之间移动" },
  { id: "token-peek", scope: "token", keys: ["Alt+Enter", "Alt+F12"], label: "查看定义" },
  { id: "token-references", scope: "token", keys: ["Shift+Alt+Enter", "Shift+F12"], label: "查看引用" },
  { id: "token-jump", scope: "token", keys: ["Ctrl+Enter", "Meta+Enter"], label: "跳到定义" },

  { id: "card-peek", scope: "card", keys: ["Alt+Enter", "Alt+F12"], label: "查看定义" },
  { id: "card-references", scope: "card", keys: ["Shift+Alt+Enter", "Shift+F12"], label: "查看引用" },
  { id: "card-back", scope: "card", keys: ["Backspace", "Alt+ArrowLeft"], label: "返回上一层" },
  { id: "card-tabs", scope: "card", keys: ["ArrowLeft", "ArrowRight"], label: "切换「类型 | 文档」页签" },
  { id: "card-docs", scope: "card", keys: ["D"], label: "完整文档" },
  { id: "card-escape", scope: "card", keys: ["Escape"], label: "关闭卡片" },

  { id: "peek-back", scope: "peek", keys: ["Backspace", "Alt+ArrowLeft"], label: "返回上一层" },
  { id: "peek-tabs", scope: "peek", keys: ["ArrowLeft", "ArrowRight"], label: "切换「定义 | 引用 | 文档」页签" },
  { id: "peek-resize", scope: "peek", keys: ["ArrowUp", "ArrowDown"], label: "调整面板高度（拖动条聚焦时）" },
  { id: "peek-escape", scope: "peek", keys: ["Escape"], label: "关闭面板" },
];

/** Keys that are meant to be layered: the innermost open layer takes them first. */
export const LAYERED_KEYS: ReadonlySet<string> = new Set(["Escape"]);

export function shortcut(id: string): ReviewShortcut {
  const found = REVIEW_SHORTCUTS.find((each) => each.id === id);
  if (!found) throw new Error(`未登记的快捷键：${id}`);
  return found;
}

/** The key as shown on the page (`D`, `⌥↵`). */
export function shortcutHint(id: string): string {
  return shortcut(id).keys[0]!.replace("Shift+", "⇧").replace("Alt+", "⌥").replace("Enter", "↵");
}

interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/**
 * Whether an event is one of a shortcut's combos. A letter is matched by its
 * key (any case) or its physical key, so a Chinese input method or a non-US
 * layout still reaches it.
 */
export function matchesShortcut(event: KeyLike, id: string): boolean {
  return shortcut(id).keys.some((combo) => {
    const parts = combo.split("+");
    const key = parts.pop()!;
    if (event.ctrlKey !== parts.includes("Ctrl") || event.metaKey !== parts.includes("Meta") || event.altKey !== parts.includes("Alt")) return false;
    if (event.shiftKey !== parts.includes("Shift")) return false;
    if (/^[A-Z]$/.test(key)) return event.key.toUpperCase() === key || event.code === `Key${key}`;
    if (key === "Space") return event.key === " ";
    return event.key === key;
  });
}
