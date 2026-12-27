/** Only aggregate facts can cross the isolated preview boundary. */
export const PREVIEW_FAILURES = [
  "route_missing", "access_denied", "build_pending", "empty_data", "version_mismatch", "revision_unknown",
  "api_unavailable", "comparison_failed", "navigation_failed", "binding_changed", "check_failed", "evidence_missing",
] as const;
export type PreviewFailure = typeof PREVIEW_FAILURES[number];
export const PREVIEW_STAGES = ["prepare", "login", "page", "api"] as const;
export type PreviewStage = typeof PREVIEW_STAGES[number];

/** A missing measurement was unavailable. Null means the step did not run. */
export interface FixPreviewEvidence {
  v: 1;
  source: "playwright" | "pipeline";
  retry: boolean;
  prepareMs?: number;
  /** Time to acquire a new browser context, already included in prepareMs. */
  browserMs?: number;
  loginMs?: number | null;
  pageMs?: number | null;
  apiMs?: number | null;
  versionMatch?: boolean;
  /** One-based ordinal of the matching authorized path, never the URL. */
  apiRef?: number;
  apiAvailable?: boolean;
  fieldsMatch?: boolean;
  totalMatches?: boolean;
  failedStage?: PreviewStage;
  reason?: PreviewFailure;
}

export interface PublicFixPreview {
  taskId: string;
  sha: string;
  count?: number;
  source?: "playwright";
  pipelineId?: number;
  evidence?: FixPreviewEvidence;
}

const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** A projection rather than a pass-through of stored JSON. Internal bindings,
 * assertion payloads and unrecognised fields never become browser data. */
export function publicFixPreview(taskId: string, raw: unknown): PublicFixPreview | undefined {
  const proof = record(raw);
  if (!proof || proof.taskId !== taskId || typeof proof.sha !== "string" || !/^[0-9a-f]{40}$/.test(proof.sha)) return;
  const result: PublicFixPreview = { taskId, sha: proof.sha };
  if (positive(proof.count)) {
    if (positive(proof.pipelineId)) result.pipelineId = proof.pipelineId;
    else if (proof.source === "playwright") result.source = proof.source;
    if (result.source || result.pipelineId) result.count = proof.count;
  }
  const data = record(proof.evidence);
  if (data?.v !== 1 || (data.source !== "playwright" && data.source !== "pipeline") || typeof data.retry !== "boolean") return result;
  const facts: FixPreviewEvidence = { v: 1, source: data.source, retry: data.retry };
  for (const key of ["prepareMs", "loginMs", "pageMs", "apiMs"] as const) {
    const value = data[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 86_400_000) facts[key] = value;
    else if (value === null && key !== "prepareMs") facts[key] = null;
  }
  const failure = PREVIEW_FAILURES.find(reason => reason === data.reason);
  const stage = PREVIEW_STAGES.find(name => name === data.failedStage);
  if (failure) facts.reason = failure;
  if (stage) facts.failedStage = stage;
  if (data.source === "playwright") {
    if (facts.prepareMs !== undefined && typeof data.browserMs === "number" && Number.isSafeInteger(data.browserMs) &&
        data.browserMs >= 0 && data.browserMs <= facts.prepareMs) facts.browserMs = data.browserMs;
    if (typeof data.versionMatch === "boolean") facts.versionMatch = data.versionMatch;
    if (positive(data.apiRef) && data.apiRef <= 10_000) facts.apiRef = data.apiRef;
    if (facts.apiRef && facts.versionMatch === true && data.apiAvailable === true) {
      facts.apiAvailable = true;
      if (typeof data.fieldsMatch === "boolean") facts.fieldsMatch = data.fieldsMatch;
      if (typeof data.totalMatches === "boolean") facts.totalMatches = data.totalMatches;
    }
  }
  result.evidence = facts;
  return result;
}
