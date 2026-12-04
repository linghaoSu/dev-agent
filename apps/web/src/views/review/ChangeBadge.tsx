import { DEF_CHANGE_LABEL, type DefChange } from "./def-change.ts";

/** §18.8.22 the change badge of a definition; nothing at all when it is not new, changed or deleted in this MR. */
export function ChangeBadge({ change }: { change: DefChange | null }) {
  if (!change) return null;
  return <span className={`rv-change-badge rv-change-badge-${change}`}>{DEF_CHANGE_LABEL[change]}</span>;
}
