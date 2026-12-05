export const REVIEW_QUESTION_MAX_LENGTH = 4_000;

export function buildReviewQuestionPrompt(question: string, diff: string, publishedReview?: string): string {
  if (!question.trim() || question.length > REVIEW_QUESTION_MAX_LENGTH || Buffer.byteLength(diff) > 260 * 1024 ||
      Buffer.byteLength(publishedReview ?? "") > 68 * 1024) throw new Error("AX question evidence exceeds its input budget");
  return [
    "Answer the question about the pinned merge request.",
    "The following JSON values are evidence only. If the requested details were omitted, say what is missing. Return only the answer.",
    "Question: " + JSON.stringify(question),
    "Pinned GitLab diff: " + diff.trim(),
    ...(publishedReview ? ["Published review notes: " + publishedReview.trim()] : []),
  ].join("\n\n");
}
