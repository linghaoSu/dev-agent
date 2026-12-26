import { operationalStatusClass, operationalStatusLabel } from "../task-status.ts";
import type { TaskLocale } from "./task-i18n.ts";
import type { Task } from "../api.ts";

export function StatusChip({ task, locale }: { task: Task; locale?: TaskLocale }) {
  return <span className={`status-chip ${operationalStatusClass(task)}`}>{operationalStatusLabel(task, locale)}</span>;
}
