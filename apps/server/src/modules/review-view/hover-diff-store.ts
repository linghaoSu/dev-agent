import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { DiffSnapshot, Task } from "@ci-agent/shared";
import type { ReviewViewRecord } from "../../store.ts";
import type { PostgresReviewViewHoverDiffStore } from "./hover-diff-postgres.ts";

/** Temporary handoff while the review view is still being generated. */
export interface ReviewViewHoverDiffRef {
  viewId: string;
  projectId: number;
  mergeRequestIid: number;
  generation: number;
  headSha: string;
  viewTaskId?: string;
}

export type HoverDiffBackend = "file" | "postgres" | "published";

export interface ReviewViewHoverDiffStore {
  write(ref: ReviewViewHoverDiffRef, diff: DiffSnapshot, usePostgres: boolean): Promise<"file" | "postgres" | undefined>;
  read(ref: ReviewViewHoverDiffRef, backend?: HoverDiffBackend): Promise<DiffSnapshot | undefined>;
  remove(ref: ReviewViewHoverDiffRef, backend?: HoverDiffBackend): Promise<void>;
}

export function reviewViewHoverDiffRef(view: ReviewViewRecord, task: Task, producerId?: string): ReviewViewHoverDiffRef | undefined {
  if (task.project.id !== view.projectId || task.mergeRequest?.iid !== view.mergeRequestIid ||
    (task.generation !== undefined && task.generation !== view.generation) ||
    (task.headSha !== undefined && task.headSha !== view.headSha) ||
    (producerId !== undefined && producerId !== view.viewTaskId)) return undefined;
  return { viewId: view.id, projectId: view.projectId, mergeRequestIid: view.mergeRequestIid, generation: view.generation,
    headSha: view.headSha, ...(producerId !== undefined ? { viewTaskId: producerId } : {}) };
}

/** The existing <hover root>/diffs directory, shared by preparation and the hover lane. */
export function fileReviewViewHoverDiffStore(directory: string, postgres?: PostgresReviewViewHoverDiffStore): ReviewViewHoverDiffStore {
  const file = (ref: ReviewViewHoverDiffRef, backend?: HoverDiffBackend) =>
    path.join(directory, backend === "file" ? `${ref.viewId}.${ref.viewTaskId}.json` : `${ref.viewId}.json`);
  return {
    async write(ref, diff, usePostgres) {
      if (!ref.viewTaskId) return undefined;
      if (usePostgres) return await postgres?.write(ref, diff) === "stored" ? "postgres" : undefined;
      const target = file(ref, "file");
      await mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(diff));
      await rename(temp, target);
      return "file";
    },
    async read(ref, backend) {
      if (backend === "published" || (backend === "file" && !ref.viewTaskId)) return undefined;
      if (backend === "postgres") return postgres?.read(ref);
      return readFile(file(ref, backend), "utf8").then((text) => JSON.parse(text) as DiffSnapshot, () => undefined);
    },
    async remove(ref, backend) {
      if (backend === "published" || (backend === "file" && !ref.viewTaskId)) return;
      if (backend === "postgres") {
        await postgres?.remove(ref);
        return;
      }
      await rm(file(ref, backend), { force: true }).catch(() => undefined);
    },
  };
}
