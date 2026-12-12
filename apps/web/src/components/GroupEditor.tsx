import { ChevronDown } from "lucide-react";
import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";

export type GroupRow = { label: string; value: string; source?: string };

const ActiveField = createContext<[string, (key: string) => void] | null>(null);

export const GroupRows = ActiveField.Provider;

export function useActiveField() {
  return useContext(ActiveField);
}

// Only single-field editors participate in the accordion. Leave a skill draft
// opened by a deep link mounted while the user edits another setting.
export function GroupEditor({ rows, children, expanded = false, field, onSelect }: {
  rows: GroupRow[]; children: ReactNode | ((cancel: () => void) => ReactNode); expanded?: boolean;
  field?: string; onSelect?: () => boolean | void;
}) {
  const active = useContext(ActiveField);
  const open = field && active ? active[0] === field : expanded;
  const summary = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!field || !open) return;
    summary.current?.nextElementSibling?.querySelector<HTMLElement>(
      'select:enabled, input:enabled, [role="radio"][aria-checked="true"]:enabled',
    )?.focus({ preventScroll: true });
  }, [field, open]);
  const close = () => {
    active?.[1]("");
    summary.current?.focus({ preventScroll: true });
  };
  return <details className="group-editor" open={open}>
    <summary ref={summary} onClick={event => {
      if (!field || !active) return;
      event.preventDefault();
      if (onSelect?.() === false) return;
      active[1](open ? "" : field);
    }}>
      {rows.map(({ label, value, source }) => <span className="group-setting-row" key={label}>
        <span>{label}</span>
        <span><strong>{value}</strong>{source && <small>{source}</small>}</span>
        <ChevronDown aria-hidden="true" size={14} />
      </span>)}
    </summary>
    {(!field || !active || open) && (typeof children === "function" ? children(close) : children)}
  </details>;
}
