export const REVIEW_VIEW_DIFF_PAYLOAD_KEY = "reviewViewDiff";

export interface ReviewViewDiffTaskPayload {
  viewId: string;
  /** The review the view belongs to; the console nests the task under it. */
  reviewTaskId: string;
  key: string;
  fromSha: string;
  toSha: string;
}

export function reviewViewDiffTaskPayloadOf(payload: unknown): ReviewViewDiffTaskPayload | undefined {
  if (!isRecord(payload) || !isRecord(payload[REVIEW_VIEW_DIFF_PAYLOAD_KEY])) return undefined;
  const raw = payload[REVIEW_VIEW_DIFF_PAYLOAD_KEY];
  const { viewId, reviewTaskId, key, fromSha, toSha } = raw;
  if (![viewId, reviewTaskId, key, fromSha, toSha].every((value) => typeof value === "string" && value.length > 0)) return undefined;
  return { viewId, reviewTaskId, key, fromSha, toSha } as ReviewViewDiffTaskPayload;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
