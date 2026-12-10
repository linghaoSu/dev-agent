import { operationalStatusClass, operationalStatusLabel } from "../task-status.ts";
import type { Task } from "../api.ts";

export function StatusChip({ task }: { task: Task }) {
  return <span className={`status-chip ${operationalStatusClass(task)}`}>{operationalStatusLabel(task)}</span>;
}
