import { ChevronDown } from "lucide-react";
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export type GroupRow = { label: string; value: string; source?: string };

export function useGroupField(initial = "") {
  const [key, setKey] = useState(initial);
  const current = useRef({ busy: false, dirty: false });
  const select = (next: string, onSelect?: () => boolean | void, discard = false) => {
    if (current.current.busy) return false;
    if (current.current.dirty && !discard && !window.confirm("放弃本项未保存的修改？切换后将恢复上次保存的内容。")) return false;
    if (onSelect?.() === false) return false;
    setKey(next);
    return true;
  };
  return [key, select, current] as const;
}

const ActiveField = createContext<ReturnType<typeof useGroupField> | null>(null);

export const GroupRows = ActiveField.Provider;

export function ProjectSettingsFields({ children }: { children: ReactNode }) {
  const field = useGroupField();
  return <GroupRows value={field}>{children}</GroupRows>;
}

export function useActiveField() {
  return useContext(ActiveField);
}

// Only single-field editors participate in the accordion. Leave a skill draft
// opened by a deep link mounted while the user edits another setting.
export function GroupEditor({ rows, children, expanded = false, field, onSelect, dirty = false, busy = false, saved = false }: {
  rows: GroupRow[]; children: ReactNode | ((cancel: () => void) => ReactNode); expanded?: boolean;
  field?: string; onSelect?: () => boolean | void; dirty?: boolean; busy?: boolean; saved?: boolean;
}) {
  const active = useContext(ActiveField);
  const open = field && active ? active[0] === field : expanded;
  const summary = useRef<HTMLElement>(null);
  const policy = active?.[2];
  useLayoutEffect(() => {
    if (!field || !open || !policy) return;
    policy.current = { busy, dirty };
    return () => { policy.current = { busy: false, dirty: false }; };
  }, [field, open, policy, busy, dirty]);
  useLayoutEffect(() => {
    // Close an explicit-save editor after the server responds, keeping the receipt visible.
    if (field && open && saved && !busy && active?.[1]("", undefined, true)) summary.current?.focus();
  }, [field, open, active, saved, busy]);
  useLayoutEffect(() => {
    if (!field || !open) return;
    const panel = summary.current?.nextElementSibling;
    const control = panel?.querySelector<HTMLElement>(
      'select:enabled, input:enabled, textarea:enabled, [role="radio"][aria-checked="true"]:enabled',
    ) ?? panel?.querySelector<HTMLElement>("button:enabled, summary") ?? summary.current;
    control?.focus({ preventScroll: true });
    control?.scrollIntoView({ block: "nearest" });
  }, [field, open]);
  const close = (discard = false) => {
    if (!active?.[1]("", onSelect, discard)) return;
    summary.current?.focus();
  };
  return <details className="group-editor" open={open} onKeyDown={event => {
    if (event.key !== "Escape" || !field || !open || !active || event.defaultPrevented) return;
    event.preventDefault();
    close();
  }}>
    <summary ref={summary} onClick={event => {
      if (!field || !active) return;
      event.preventDefault();
      if (open) close();
      else active[1](field, onSelect);
    }}>
      {rows.map(({ label, value, source }) => <span className="group-setting-row" key={label}>
        <span>{label}</span>
        <span className="group-setting-value"><strong>{value}</strong><small>{source}</small></span>
        <ChevronDown aria-hidden="true" size={14} />
      </span>)}
    </summary>
    {(!field || !active || open) && (typeof children === "function" ? children(() => close(true)) : children)}
  </details>;
}
