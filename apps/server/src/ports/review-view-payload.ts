import type { ReviewViewGenerationTrigger } from "@ci-agent/shared";

/** Task payload key of an `MR_REVIEW_VIEW` task. */
export const REVIEW_VIEW_PAYLOAD_KEY = "reviewView";

export interface ReviewViewTaskPayload {
  viewId: string;
  reviewTaskId: string;
  /** Regenerate (§4.2) never resumes the review session. */
  coldStart: boolean;
  /** §20.3: what started this run; absent on tasks from before tracking (read as `immediate`). */
  generationTrigger?: ReviewViewGenerationTrigger;
}

export function reviewViewTaskPayloadOf(payload: unknown): ReviewViewTaskPayload | undefined {
  if (!isRecord(payload) || !isRecord(payload[REVIEW_VIEW_PAYLOAD_KEY])) {
    return undefined;
  }
  const raw = payload[REVIEW_VIEW_PAYLOAD_KEY];
  const viewId = raw["viewId"];
  const reviewTaskId = raw["reviewTaskId"];
  if (typeof viewId !== "string" || !viewId || typeof reviewTaskId !== "string" || !reviewTaskId) {
    return undefined;
  }
  const trigger = raw["generationTrigger"];
  return {
    viewId,
    reviewTaskId,
    coldStart: raw["coldStart"] === true,
    ...(trigger === "immediate" || trigger === "open" || trigger === "regenerate" ? { generationTrigger: trigger } : {}),
  };
}

/**
 * §13.2: which round of a batched run a prompt is built for. Set only on the
 * in-memory copy of the task handed to the prompt builder, never stored.
 */
export type ReviewViewRoundMarker =
  | { kind: "plan" }
  /**
   * §17.2: `inputDir` is the round's own input directory, relative to the
   * workspace; `session` says whether the round continues a fork of the
   * planning conversation or starts fresh.
   */
  | { kind: "group"; index: number; total: number; inputDir?: string; session?: "fork" | "cold" }
  /** §15.3.2: the automatic comparison round, after the view answer was accepted. */
  | { kind: "compare" };

export function reviewViewRoundOf(payload: unknown): ReviewViewRoundMarker | undefined {
  const round = isRecord(payload) && isRecord(payload[REVIEW_VIEW_PAYLOAD_KEY])
    ? payload[REVIEW_VIEW_PAYLOAD_KEY]["round"]
    : undefined;
  if (!isRecord(round)) {
    return undefined;
  }
  if (round["kind"] === "plan") {
    return { kind: "plan" };
  }
  if (round["kind"] === "compare") {
    return { kind: "compare" };
  }
  const { index, total, inputDir, session } = round;
  return round["kind"] === "group" && typeof index === "number" && typeof total === "number"
    ? {
      kind: "group",
      index,
      total,
      ...(typeof inputDir === "string" && inputDir ? { inputDir } : {}),
      ...(session === "fork" || session === "cold" ? { session } : {}),
    }
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Phase 2 2.3-5c: the input round of a group (AgentInputWriter's `round`), the same for its fork and its cold retry. */
export function reviewViewInputRound(groupId: string): string {
  return `group-${groupId}`;
}
