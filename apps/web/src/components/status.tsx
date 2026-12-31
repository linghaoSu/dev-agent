import { operationalStatusClass, operationalStatusLabel } from "../task-status.ts";
import type { TaskLocale } from "./task-i18n.ts";
import type { Task, TaskDetail } from "../api.ts";

export function StatusChip({ task, locale, projectSlot }: { task: Task; locale?: TaskLocale; projectSlot?: TaskDetail["projectSlot"] }) {
  return <span className={`status-chip ${operationalStatusClass(task)}`}>{operationalStatusLabel(task, locale, projectSlot)}</span>;
}
