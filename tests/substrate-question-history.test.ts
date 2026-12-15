import { expect, it } from "vitest";
import { encodeHistory } from "../apps/server/src/modules/review-view/substrate-question-history.ts";
import { buildPrivateReviewQuestionPrompt } from "../apps/server/src/review-question-prompt.ts";

it("includes only complete explicit turns in chronological order within the UTF-8 budget", () => {
  const latest = { id: "b", parent: "a", question: "改看并发", answer: null };
  const earlier = { id: "a", parent: null, question: "重试吗？", answer: "会" };
  const text = encodeHistory("c", "b", [latest, earlier])!;
  expect(JSON.parse(text)).toEqual([{ question: earlier.question, answer: earlier.answer },
    { question: latest.question, answer: null }]);
  expect(buildPrivateReviewQuestionPrompt({ question: "继续" }, "{}", text)).toContain(text);
  expect(buildPrivateReviewQuestionPrompt({ question: "继续" }, "{}")).not.toContain(earlier.question);
  const huge = { ...earlier, answer: "长".repeat(6000) };
  expect(JSON.parse(encodeHistory("c", "b", [latest, huge])!)).toHaveLength(1);
  expect(encodeHistory("c", "a", [huge])).toBeUndefined();
});

it("rejects missing and cyclic ancestry and stops at eight turns", () => {
  const chain = Array.from({ length: 9 }, (_, i) => ({
    id: String(i), parent: String(i + 1), question: String(i), answer: "ok",
  }));
  expect(encodeHistory("root", "0", [])).toBeUndefined();
  expect(encodeHistory("root", "0", chain.slice(0, 4))).toBeUndefined();
  expect(encodeHistory("root", "0", chain)).toBeUndefined();
  expect(JSON.parse(encodeHistory("root", "0", chain.slice(0, 8))!)).toHaveLength(8);
  expect(encodeHistory("root", "0", [{ ...chain[0]!, parent: "root" }])).toBeUndefined();
});
