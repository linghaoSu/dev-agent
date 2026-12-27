import { Star } from "lucide-react";
import { useContext } from "react";

import { ProjectStarsContext } from "../use-project-stars.ts";
import { useTaskMessages } from "./task-i18n.ts";

export function ProjectStarButton({ projectId, name }: { projectId: number; name: string }) {
  const stars = useContext(ProjectStarsContext);
  const en = useTaskMessages().locale === "en";
  if (!stars) return null;
  const starred = stars.ids?.includes(projectId) ?? false;
  return <button aria-label={(en ? "Star project " : "星标项目 ") + name} aria-pressed={starred} className="icon-button project-star"
    disabled={!stars.ids || stars.pending !== undefined} onClick={() => void stars.toggle(projectId)} type="button">
    <Star size={17} fill={starred ? "currentColor" : "none"} aria-hidden="true" />
  </button>;
}
