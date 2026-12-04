/**
 * The one way the console copies text, on every page it can be served from:
 * a secure https origin, a self-signed https one, and plain http on a LAN IP
 * (http://127.0.0.1). `navigator.clipboard` exists only in a secure
 * context, and even there the browser may refuse it (permission policy, a
 * certificate the user clicked through), so a copy that relied on it alone
 * failed on the test machines.
 *
 * Order:
 * 1. Not a secure context, or no async clipboard: go straight to the
 *    `execCommand("copy")` fallback, synchronously, before anything is
 *    awaited. `execCommand` needs the click's user activation, and an
 *    `async` function runs up to its first `await` inside the caller's stack,
 *    so this path keeps the gesture in every browser.
 * 2. Secure context: `navigator.clipboard.writeText`. When it rejects we
 *    still try `execCommand`. By then we are a microtask or two past the
 *    click: Chromium and Safari accept it (transient activation lasts
 *    seconds), Firefox may not, and then the copy reports failure. Calling
 *    `execCommand` first instead would avoid that, but it moves focus and the
 *    selection on every copy on the pages where the async API works, which
 *    is the common case; the trade is made for the common case.
 * 3. Both failed: false, and the caller shows「复制失败」.
 */

export interface ClipboardEnv {
  isSecureContext: boolean;
  clipboard?: Pick<Clipboard, "writeText"> | undefined;
  document?: Document | undefined;
}

function browserEnv(): ClipboardEnv {
  const scope = globalThis as { isSecureContext?: boolean; navigator?: Navigator; document?: Document };
  return { isSecureContext: scope.isSecureContext === true, clipboard: scope.navigator?.clipboard, document: scope.document };
}

/** Writes `text` to the clipboard; false only when every way failed. */
export async function copyText(text: string, env: ClipboardEnv = browserEnv()): Promise<boolean> {
  const asyncApi = env.isSecureContext && typeof env.clipboard?.writeText === "function" ? env.clipboard : undefined;
  if (!asyncApi) return copyWithExecCommand(text, env.document);
  try {
    await asyncApi.writeText(text);
    return true;
  } catch {
    return copyWithExecCommand(text, env.document);
  }
}

/**
 * Where a focused dialog or popover traps focus (a modal `<dialog>` makes
 * everything outside it inert), a textarea on <body> cannot be selected; it
 * goes inside the container that holds focus instead.
 */
const FOCUS_CONTAINER = 'dialog, [role="dialog"], [role="alertdialog"], [popover], [data-radix-popper-content-wrapper]';

/** The legacy path: select a hidden, read-only textarea and `execCommand("copy")`, then put focus and the selection back. */
export function copyWithExecCommand(text: string, doc: Document | undefined): boolean {
  if (!doc?.body || typeof doc.execCommand !== "function") return false;
  const active = doc.activeElement && doc.activeElement !== doc.body ? (doc.activeElement as HTMLElement) : null;
  const selection = doc.getSelection?.() ?? null;
  const ranges: Range[] = [];
  if (selection) for (let index = 0; index < selection.rangeCount; index += 1) ranges.push(selection.getRangeAt(index));
  const activeField = active && isTextField(active) ? { start: active.selectionStart, end: active.selectionEnd, direction: active.selectionDirection } : null;

  const host = (active?.closest?.(FOCUS_CONTAINER) as HTMLElement | null) ?? doc.body;
  const area = doc.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.setAttribute("aria-hidden", "true");
  area.tabIndex = -1;
  // Off screen without scrolling to it: fixed, so the page never jumps; 12pt
  // so iOS does not zoom in on focus.
  area.style.cssText = "position:fixed;top:0;left:-9999px;width:1px;height:1px;padding:0;border:0;opacity:0;font-size:12pt;";
  host.appendChild(area);
  let ok = false;
  try {
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    ok = doc.execCommand("copy") === true;
  } catch {
    ok = false;
  } finally {
    area.remove();
    // Putting things back is best effort: the copy already happened.
    try {
      if (active && typeof active.focus === "function") active.focus({ preventScroll: true });
      if (activeField && active && isTextField(active) && activeField.start !== null && activeField.end !== null) {
        active.setSelectionRange(activeField.start, activeField.end, activeField.direction ?? undefined);
      } else if (selection) {
        selection.removeAllRanges();
        for (const range of ranges) selection.addRange(range);
      }
    } catch {
      // An <input type="email"> has no selection API, and so on.
    }
  }
  return ok;
}

function isTextField(element: Element): element is HTMLInputElement | HTMLTextAreaElement {
  return (element.tagName === "TEXTAREA" || element.tagName === "INPUT") && typeof (element as HTMLInputElement).setSelectionRange === "function";
}
