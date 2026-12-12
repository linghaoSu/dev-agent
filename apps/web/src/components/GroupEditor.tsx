import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";

export type GroupRow = { label: string; value: string; source?: string };

// Keep one editor for each server write, even when it supplies several rows.
// Collapsing leaves the whole draft mounted and never saves it.
export function GroupEditor({ rows, children, expanded = false }: {
  rows: GroupRow[]; children: ReactNode; expanded?: boolean;
}) {
  return <details className="group-editor" open={expanded}>
    <summary>
      {rows.map(({ label, value, source }) => <span className="group-setting-row" key={label}>
        <span>{label}</span>
        <span><strong>{value}</strong>{source && <small>{source}</small>}</span>
        <ChevronDown aria-hidden="true" size={14} />
      </span>)}
    </summary>
    {children}
  </details>;
}
