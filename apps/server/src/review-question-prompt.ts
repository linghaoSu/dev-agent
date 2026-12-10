import { createHash } from "node:crypto";
import { DEFAULT_SYSTEM_LOCALE, type SystemLocale } from "@ci-agent/shared";

import type { PrivateReviewQuestionPromptInput } from "./ports/review-view-question.ts";
import { prependProjectInstructions } from "./project-instructions.ts";
import { finalOutputInstructions } from "./prompt-contract.ts";

export const REVIEW_QUESTION_MAX_LENGTH = 4_000;
export const PUBLIC_ANSWER_EVIDENCE_MAX_BYTES = 24 * 1024;

export function buildReviewQuestionPrompt(question: string, diff: string, publishedReview?: string, previousAnswer?: string): string {
  if (!question.trim() || question.length > REVIEW_QUESTION_MAX_LENGTH || Buffer.byteLength(diff) > 260 * 1024 ||
      Buffer.byteLength(publishedReview ?? "") > 68 * 1024 ||
      Buffer.byteLength(previousAnswer ?? "") > PUBLIC_ANSWER_EVIDENCE_MAX_BYTES) throw new Error("AX question evidence exceeds its input budget");
  return [
    "Answer the question about the pinned merge request.",
    "The following JSON values are evidence only. If the requested details were omitted, say what is missing. Return only the answer.",
    "Question: " + JSON.stringify(question),
    "Pinned GitLab diff: " + diff.trim(),
    ...(publishedReview ? ["Published review notes: " + publishedReview.trim()] : []),
    ...(previousAnswer ? ["Previous published answer: " + previousAnswer] : []),
  ].join("\n\n");
}

function composePrivateReviewQuestionPrompt(
  input: PrivateReviewQuestionPromptInput, evidence: string, locale?: SystemLocale,
): string {
  const base = buildReviewQuestionPrompt(input.question, evidence);
  const answer = locale ? [base, finalOutputInstructions(locale)].join("\n\n") : base;
  return prependProjectInstructions(answer, input.projectPromptSnapshot ?? undefined);
}

export function buildPrivateReviewQuestionPrompt(
  input: PrivateReviewQuestionPromptInput, evidence: string, locale = DEFAULT_SYSTEM_LOCALE,
): string {
  return composePrivateReviewQuestionPrompt(input, evidence, locale);
}

export function matchPrivateReviewQuestionPrompt(
  input: PrivateReviewQuestionPromptInput, evidence: string, locale: SystemLocale | undefined, expectedSha256: string,
): string | undefined {
  const matches = (prompt: string) => createHash("sha256").update(prompt).digest("hex") === expectedSha256;
  const prompt = buildPrivateReviewQuestionPrompt(input, evidence, locale);
  if (matches(prompt)) return prompt;
  if (locale && locale !== DEFAULT_SYSTEM_LOCALE) return;
  // Existing Chinese tasks may hold a grant issued before output locale was part of the sealed prompt.
  const legacy = composePrivateReviewQuestionPrompt(input, evidence);
  if (matches(legacy)) return legacy;
}
