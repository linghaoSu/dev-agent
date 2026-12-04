import type { ReactNode } from "react";

export function EmptyPanel({ hint, icon, label }: { hint?: string; icon?: ReactNode; label: string }) {
  return (
    <div className="empty-state">
      {icon}
      <div className="empty-title">{label}</div>
      {hint ? <div className="empty-hint">{hint}</div> : null}
    </div>
  );
}
