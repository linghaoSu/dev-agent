/**
 * §18.10.7: one tooltip for the review view's important hints, in place of the
 * native `title` (which takes about a second to show and never shows on
 * keyboard focus). An element opts in with `data-tip="…"`; this layer shows
 * the text 150 ms after the pointer reaches it, at once on keyboard focus,
 * and hides it on leave, blur, scroll or Esc.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

// Inserting a card inside the workspace invalidates styles across thousands of diff cells.
export const ReviewOverlayHost = createContext<HTMLElement | null>(null);

export function ReviewOverlay({ children }: { children: ReactNode }) {
  const host = useContext(ReviewOverlayHost);
  return host ? createPortal(children, host) : children;
}

export const TIP_DELAY_MS = 150;
const TIP_ID = "rv-tooltip";
const GAP = 6;
const MARGIN = 8;

/** Spread onto an element to give it the tooltip. */
export function tip(text: string | null | undefined): { "data-tip"?: string } {
  return text ? { "data-tip": text } : {};
}

/** Where the tooltip box goes: above the target, centred, kept in the viewport; below when there is no room above. */
export function placeTip(
  target: { top: number; bottom: number; left: number; width: number },
  box: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number; below: boolean } {
  const left = Math.min(Math.max(target.left + target.width / 2 - box.width / 2, MARGIN), Math.max(MARGIN, viewport.width - box.width - MARGIN));
  const above = target.top - GAP - box.height;
  if (above >= MARGIN) return { left, top: above, below: false };
  return { left, top: Math.min(target.bottom + GAP, viewport.height - box.height - MARGIN), below: true };
}

interface Shown {
  text: string;
  rect: DOMRect;
  spaceUntil?: number;
  /** §18.14.9 the modal <dialog> holding the element: the tip renders inside it, or the dialog (top layer) would cover it. */
  host: HTMLDialogElement | null;
}

export function TooltipLayer() {
  const [shown, setShown] = useState<Shown | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number; below: boolean } | null>(null);

  useEffect(() => {
    let timer: number | undefined;
    let current: HTMLElement | null = null;
    const hide = () => {
      window.clearTimeout(timer);
      current?.removeAttribute("aria-describedby");
      current = null;
      setShown(null);
    };
    const show = (element: HTMLElement, delay: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const text = element.dataset.tip;
        if (!text || !element.isConnected) return;
        current?.removeAttribute("aria-describedby");
        current = element;
        if (!element.hasAttribute("aria-describedby")) element.setAttribute("aria-describedby", TIP_ID);
        const rect = element.getBoundingClientRect();
        // The gap after the add button belongs to the header, up to its next visible control.
        let spaceUntil = 0;
        if (element.matches(".rv-question-add")) {
          let next = element.nextElementSibling;
          while (next && !next.getClientRects().length) next = next.nextElementSibling;
          spaceUntil = next?.getBoundingClientRect().left ?? 0;
        }
        setShown({ text, rect, spaceUntil, host: element.closest("dialog") });
      }, delay);
    };
    const tipOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>("[data-tip]") : null);
    const pointerover = (event: PointerEvent) => {
      const element = tipOf(event.target);
      if (element === current && element) return;
      if (element) show(element, TIP_DELAY_MS);
      else hide();
    };
    const pointerout = (event: PointerEvent) => {
      const element = tipOf(event.target);
      if (!element) return;
      const next = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (!next || !element.contains(next)) hide();
    };
    const focusin = (event: FocusEvent) => {
      const element = tipOf(event.target);
      if (element && element.matches(":focus-visible")) show(element, 0);
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !current) return;
      // Esc closes the tooltip first, before it leaves full-screen or closes the sidebar.
      event.preventDefault();
      hide();
    };
    document.addEventListener("pointerover", pointerover);
    document.addEventListener("pointerout", pointerout);
    document.addEventListener("focusin", focusin);
    document.addEventListener("focusout", hide);
    document.addEventListener("pointerdown", hide);
    document.addEventListener("keydown", keydown, true);
    document.addEventListener("scroll", hide, true);
    return () => {
      hide();
      document.removeEventListener("pointerover", pointerover);
      document.removeEventListener("pointerout", pointerout);
      document.removeEventListener("focusin", focusin);
      document.removeEventListener("focusout", hide);
      document.removeEventListener("pointerdown", hide);
      document.removeEventListener("keydown", keydown, true);
      document.removeEventListener("scroll", hide, true);
    };
  }, []);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!shown || !box) {
      setPosition(null);
      return;
    }
    const left = shown.rect.right + GAP;
    const top = (shown.rect.top + shown.rect.bottom - box.offsetHeight) / 2;
    if (shown.spaceUntil && left + box.offsetWidth + GAP <= Math.min(shown.spaceUntil, window.innerWidth) &&
        top >= MARGIN && top + box.offsetHeight <= window.innerHeight - MARGIN) {
      setPosition({ left, top, below: false });
      return;
    }
    setPosition(placeTip(shown.rect, { width: box.offsetWidth, height: box.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }));
  }, [shown]);

  if (!shown) return null;
  const box = (
    <div
      className={position?.below ? "rv-tooltip rv-below" : "rv-tooltip"}
      id={TIP_ID}
      ref={boxRef}
      role="tooltip"
      style={position ? { left: position.left, top: position.top } : { left: 0, top: 0, visibility: "hidden" }}
    >
      {shown.text}
    </div>
  );
  return shown.host ? createPortal(box, shown.host) : box;
}
