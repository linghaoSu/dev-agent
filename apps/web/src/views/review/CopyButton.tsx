/**
 * §18.8.16 one-click copy of a path: a small icon button beside the path.
 * After a click the icon turns into a tick and「已复制」shows beside it for
 * 1.5 s (「复制失败」when every way to copy failed, see lib/clipboard.ts); a screen reader hears
 * it through the live region. No page toast: copying is small and frequent.
 */
import { useEffect, useMemo, useState } from "react";

import { copyText } from "../../lib/clipboard.ts";
import { Icon } from "./icons.tsx";
import { tip } from "./Tooltip.tsx";

export const COPY_FEEDBACK_MS = 1_500;

export type CopyState = "idle" | "copied" | "failed";

export { copyText };

/** The button's state machine: a copy shows its outcome, which falls back to idle after `COPY_FEEDBACK_MS`; a newer copy restarts the wait. */
export function copyController(setState: (state: CopyState) => void, write: (text: string) => Promise<boolean> = copyText) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    async copy(text: string): Promise<void> {
      const ok = await write(text);
      setState(ok ? "copied" : "failed");
      clearTimeout(timer);
      timer = setTimeout(() => setState("idle"), COPY_FEEDBACK_MS);
    },
    dispose(): void {
      clearTimeout(timer);
    },
  };
}

export function CopyPathButton({ text, label = "复制路径", className, ariaLabel }: {
  text: string; label?: string; className?: string; ariaLabel?: string;
}) {
  const [state, setState] = useState<CopyState>("idle");
  const controller = useMemo(() => copyController(setState), []);
  useEffect(() => () => controller.dispose(), [controller]);
  return (
    <span className={`rv-copy${state === "idle" ? "" : ` rv-copy-${state}`}${className ? ` ${className}` : ""}`}>
      <button
        aria-label={ariaLabel ?? `${label}：${text}`}
        className="rv-copy-btn"
        onClick={(event) => {
          // Inside a link or a <summary>: copying must not also open or toggle it.
          event.preventDefault();
          event.stopPropagation();
          void controller.copy(text);
        }}
        type="button"
        {...tip(label)}
      >
        <Icon name={state === "copied" ? "check" : "copy"} />
      </button>
      <span aria-live="polite" className={state === "idle" ? "rv-sr-only" : "rv-copy-note"} role="status">
        {state === "copied" ? "已复制" : state === "failed" ? "复制失败" : ""}
      </span>
    </span>
  );
}
