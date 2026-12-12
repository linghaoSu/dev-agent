import { describe, expect, it } from "vitest";
import {
  parseSubstrateReviewIndexInput, parseSubstrateReviewIndexResult, REVIEW_INDEX_MAX_GZIP_BYTES,
} from "../packages/shared/src/substrate-review-index.ts";

const headSha = "a".repeat(40);
const previousHeadSha = "b".repeat(40);
const gitlab = "https://git.example.test";
const input = {
  runId: "review-index-" + "c".repeat(40), repositoryUrl: gitlab + "/fixture/review.git",
  headSha, previousHeadSha, commits: [headSha, previousHeadSha],
};

describe("Substrate review index artifacts", () => {
  it("binds one or two distinct requested commits to an exact HTTPS repository", () => {
    expect(parseSubstrateReviewIndexInput(input, gitlab)).toEqual(input);
    expect(parseSubstrateReviewIndexInput({ ...input, commits: [previousHeadSha] }, gitlab)).toMatchObject({ commits: [previousHeadSha] });
    for (const patch of [
      { commits: [headSha, headSha] }, { commits: ["d".repeat(40)] }, { headSha: "--all" },
      { repositoryUrl: "https://other.example.test/fixture/review.git" }, { repositoryUrl: gitlab + "/fixture/review.git?token=fixture" },
    ]) expect(parseSubstrateReviewIndexInput({ ...input, ...patch }, gitlab)).toBeUndefined();
  });

  it("only persists bounded failure diagnostics from the claimed head", () => {
    const failed = { status: "failed", headSha };
    expect(parseSubstrateReviewIndexResult(failed, input)).toEqual(failed);
    expect(parseSubstrateReviewIndexResult({ ...failed, stage: "vue", stderr: "private" }, input))
      .toEqual({ ...failed, stage: "vue" });
    expect(parseSubstrateReviewIndexResult({ ...failed, stage: "private" }, input)).toEqual(failed);
    expect(parseSubstrateReviewIndexResult({ ...failed, headSha: previousHeadSha, stage: "vue" }, input)).toBeUndefined();
  });

  it("rejects reordered and over-limit gzip artifacts", () => {
    const gzip = Buffer.from("fixture").toString("base64");
    const result = { status: "completed", headSha, indexes: [
      { sha: headSha, gzip }, { sha: previousHeadSha, gzip },
    ] };
    expect(parseSubstrateReviewIndexResult(result, input)).toEqual(result);
    expect(parseSubstrateReviewIndexResult({ ...result, indexes: [...result.indexes].reverse() }, input)).toBeUndefined();
    expect(parseSubstrateReviewIndexResult({ ...result, headSha: previousHeadSha }, input)).toBeUndefined();
    expect(parseSubstrateReviewIndexResult({ ...result, indexes: [
      { sha: headSha, gzip: Buffer.alloc(REVIEW_INDEX_MAX_GZIP_BYTES).toString("base64") }, { sha: previousHeadSha, gzip },
    ] }, input)).toBeUndefined();
  });
});
