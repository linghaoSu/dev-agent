/**
 * The citation record a prompt contribution leaves on the task's payload, and the check of a finding's citations
 * against it (project-profile-design §4.4). Moved verbatim from modules/project-profile/inject.ts (1.2 P3-2) so the
 * reporter reads it without importing the module; the payload key stays `projectProfile`, so tasks written before
 * still read the same.
 */

/** Stored on the task's payload so the report can check citations against what was injected. */
export const PROJECT_PROFILE_PAYLOAD_KEY = "projectProfile";

export interface TaskProfilePayload {
  seqs: number[];
  citeFooter: boolean;
}

/** The profile facts the report needs, from a task's payload. */
export function taskProfilePayload(payload: unknown): TaskProfilePayload | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const value = (payload as Record<string, unknown>)[PROJECT_PROFILE_PAYLOAD_KEY];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { seqs, citeFooter } = value as { seqs?: unknown; citeFooter?: unknown };
  if (!Array.isArray(seqs)) return undefined;
  return {
    seqs: seqs.filter((seq): seq is number => Number.isInteger(seq) && seq > 0),
    citeFooter: citeFooter !== false,
  };
}

/**
 * The rule ids a finding cites, kept to the ones this task was given: an id
 * the agent made up, or a rule the budget cut, is dropped (project-profile-design §4.4).
 */
export function citedSeqs(raw: unknown, injected: readonly number[]): number[] {
  if (!Array.isArray(raw)) return [];
  const seqs = raw.flatMap((item) => {
    const match = typeof item === "string" ? /^\s*P-(\d+)\s*$/i.exec(item) : null;
    const seq = match ? Number(match[1]) : typeof item === "number" ? item : NaN;
    return Number.isInteger(seq) && injected.includes(seq) ? [seq] : [];
  });
  return [...new Set(seqs)];
}
