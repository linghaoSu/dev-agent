import { operationalStatusClass, operationalStatusLabel } from "../task-status.ts";
import type { Task } from "../api.ts";

/** `value` null means not known yet (first load): a skeleton bar, never a misleading 0. */
export function StatusTile({ label, value, tone }: { label: string; value: number | null; tone: "teal" | "amber" | "red" | "gray" }) {
  return (
    <div className={`status-tile ${tone}`}>
      <span>{label}</span>
      <strong>{value === null ? <i aria-label="加载中" className="skeleton" /> : value}</strong>
    </div>
  );
}

export function StatusChip({ task }: { task: Task }) {
  return <span className={`status-chip ${operationalStatusClass(task)}`}>{operationalStatusLabel(task)}</span>;
}
