import { Star } from "lucide-react";
import { createContext, useContext, useEffect, useState } from "react";

import { fetchProjectStars, saveProjectStar } from "../api.ts";

export const ProjectStarsContext = createContext<ReturnType<typeof useProjectStars> | undefined>(undefined);

export function useProjectStars(userId: number | undefined) {
  const [stars, setStars] = useState<{ userId: number; ids: number[] }>();
  const [pending, setPending] = useState<number>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (userId === undefined) return;
    let active = true;
    setError(undefined);
    void fetchProjectStars().then(
      (ids) => { if (active) setStars({ userId, ids }); },
      () => { if (active) setError("无法读取星标项目"); },
    );
    return () => { active = false; };
  }, [userId]);

  const ids = stars?.userId === userId ? stars?.ids : undefined;
  async function toggle(projectId: number) {
    if (ids === undefined || pending !== undefined) return;
    const starred = !ids.includes(projectId);
    setPending(projectId);
    setError(undefined);
    try {
      await saveProjectStar(projectId, starred);
      setStars((current) => current && current.userId === userId
        ? { ...current, ids: starred ? [...current.ids, projectId] : current.ids.filter((id) => id !== projectId) }
        : current);
      setRevision((current) => current + 1);
    } catch {
      setError("无法保存项目星标，请重试");
    } finally {
      setPending(undefined);
    }
  }
  return { ids, pending, error, revision, toggle };
}

export function ProjectStarButton({ projectId, name }: { projectId: number; name: string }) {
  const stars = useContext(ProjectStarsContext);
  if (!stars) return null;
  const starred = stars.ids?.includes(projectId) ?? false;
  return <button aria-label={`星标项目 ${name}`} aria-pressed={starred} className="icon-button project-star"
    disabled={!stars.ids || stars.pending !== undefined} onClick={() => void stars.toggle(projectId)} type="button">
    <Star size={17} fill={starred ? "currentColor" : "none"} aria-hidden="true" />
  </button>;
}
