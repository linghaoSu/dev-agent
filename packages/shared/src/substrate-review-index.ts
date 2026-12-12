const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const run = /^review-index-[a-f0-9]{40}$/;

export const REVIEW_INDEX_AUDIENCE = "dev-agent-substrate-review-index-v1";
export const REVIEW_INDEX_MAX_GZIP_BYTES = 7 * 1024 * 1024;
export const REVIEW_INDEX_MAX_RESULT_BYTES = 10 * 1024 * 1024;

export interface SubstrateReviewIndexInput {
  runId: string;
  repositoryUrl: string;
  headSha: string;
  previousHeadSha: string;
  commits: string[];
}

const failureStages = ["fetch", "tree", "archive", "coverage", "vue", "artifact", "timeout"] as const;
export type ReviewIndexFailureStage = typeof failureStages[number];

export type SubstrateReviewIndexResult =
  | { status: "failed"; headSha: string; stage?: ReviewIndexFailureStage }
  | { status: "completed"; headSha: string; indexes: { sha: string; gzip: string }[] };

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseSubstrateReviewIndexInput(value: unknown, gitlabOrigin: string): SubstrateReviewIndexInput | undefined {
  if (!object(value) || typeof value.runId !== "string" || !run.test(value.runId)
    || typeof value.repositoryUrl !== "string" || value.repositoryUrl.length > 2048
    || typeof value.headSha !== "string" || !commit.test(value.headSha)
    || typeof value.previousHeadSha !== "string" || !commit.test(value.previousHeadSha)
    || value.headSha === value.previousHeadSha || value.headSha.length !== value.previousHeadSha.length
    || !Array.isArray(value.commits) || value.commits.length < 1 || value.commits.length > 2
    || new Set(value.commits).size !== value.commits.length
    || value.commits.some(sha => sha !== value.headSha && sha !== value.previousHeadSha)) return undefined;
  const url = URL.parse(value.repositoryUrl);
  if (!url || url.origin !== gitlabOrigin || url.protocol !== "https:" || url.username || url.password
    || url.search || url.hash || !url.pathname.endsWith(".git")) return undefined;
  return { runId: value.runId, repositoryUrl: url.href, headSha: value.headSha, previousHeadSha: value.previousHeadSha,
    commits: value.commits };
}

export function parseSubstrateReviewIndexResult(value: unknown, input: SubstrateReviewIndexInput): SubstrateReviewIndexResult | undefined {
  if (!object(value) || value.headSha !== input.headSha) return undefined;
  if (value.status === "failed") {
    const stage = failureStages.find(candidate => candidate === value.stage);
    return { status: "failed", headSha: input.headSha, ...(stage && { stage }) };
  }
  if (value.status !== "completed" || !Array.isArray(value.indexes) || value.indexes.length !== input.commits.length) return undefined;
  const indexes: { sha: string; gzip: string }[] = [];
  let size = 0;
  for (const [position, entry] of value.indexes.entries()) {
    const sha = input.commits[position]!;
    if (!object(entry) || entry.sha !== sha || typeof entry.gzip !== "string" || !entry.gzip.length
      || entry.gzip.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(entry.gzip)) return undefined;
    size += entry.gzip.length / 4 * 3 - (entry.gzip.endsWith("==") ? 2 : entry.gzip.endsWith("=") ? 1 : 0);
    if (size > REVIEW_INDEX_MAX_GZIP_BYTES) return undefined;
    indexes.push({ sha, gzip: entry.gzip });
  }
  return { status: "completed", headSha: input.headSha, indexes };
}
