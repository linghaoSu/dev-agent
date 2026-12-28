import { expect, it } from "vitest";
import { encodeHistory } from "../apps/server/src/modules/review-view/question-history.ts";
import { buildPrivateReviewQuestionPrompt } from "../apps/server/src/review-question-prompt.ts";

it.each(["zh-CN", "en", "none"] as const)("applies the shared Docker and Substrate language %s once per first or follow-up request", language => {
  const history = encodeHistory("follow-up", "first", [{ id: "first", parent: null, question: "First?", answer: "Earlier answer" }])!;
  for (const turn of [{ question: "First?" }, { question: "Next?", history }]) {
    const prompt = buildPrivateReviewQuestionPrompt({ ...turn, promptLanguageSnapshot: language }, "{}");
    expect(prompt.match(/Final output language contract:/g) ?? []).toHaveLength(language === "none" ? 0 : 1);
    expect(prompt.includes("使用简体中文")).toBe(language === "zh-CN");
    expect(prompt.includes("human-facing JSON text in English")).toBe(language === "en");
    expect(prompt).not.toMatch(/browser|playwright|selenium/i);
  }
});

it("includes explicit turns in chronological order and drops oversized older answers", () => {
  const latest = { id: "b", parent: "a", question: "改看并发", answer: null };
  const earlier = { id: "a", parent: null, question: "重试吗？", answer: "会" };
  const text = encodeHistory("c", "b", [latest, earlier])!;
  expect(JSON.parse(text)).toEqual([{ question: earlier.question, answer: earlier.answer },
    { question: latest.question, answer: null }]);
  expect(buildPrivateReviewQuestionPrompt({ question: "继续", history: text }, "{}")).toContain(text);
  expect(buildPrivateReviewQuestionPrompt({ question: "继续" }, "{}")).not.toContain(earlier.question);
  const huge = { ...earlier, answer: "长".repeat(6000) };
  expect(JSON.parse(encodeHistory("c", "b", [latest, huge])!)).toHaveLength(1);
});

it("keeps the whole parent question and marks the omitted answer tail at a Unicode boundary", () => {
  const question = "逐项核对。".repeat(760);
  const expected = { question, answer: '答"\\\n', answerTailOmitted: true };
  const remaining = 16 * 1024 - Buffer.byteLength(JSON.stringify([expected]));
  expected.answer += "😀".repeat(Math.floor(remaining / 4));
  const parent = { id: "a", parent: null, question, answer: expected.answer + "😀".repeat(100) };
  const history = encodeHistory("b", "a", [parent])!;
  expect(Buffer.byteLength(history)).toBeLessThanOrEqual(16 * 1024);
  expect(JSON.parse(history)).toEqual([expected]);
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

it("keeps the direct answer and interrupted questions, marking gaps after validating the whole chain", () => {
  const latest = { id: "4", parent: "3", question: "我问的是新代码。", answer: "只看新增行。" };
  const omitted = { id: "3", parent: "2", question: "Background?", answer: "答".repeat(5300) };
  const interrupted = { id: "2", parent: "1", question: "Do we retry? " + "界".repeat(200), answer: null };
  const earliest = { id: "1", parent: null, question: "Does it time out?", answer: null };
  const rows = [latest, omitted, interrupted, earliest];
  const text = encodeHistory("5", "4", rows)!;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16 * 1024);
  expect(JSON.parse(text)).toEqual([
    { question: earliest.question, answer: null },
    { question: interrupted.question, answer: null },
    { omittedTurnsBefore: 1, question: latest.question, answer: latest.answer },
  ]);
  // A missing or expired intermediate row must block the entire follow-up.
  expect(encodeHistory("5", "4", [latest, interrupted, earliest])).toBeUndefined();
  expect(encodeHistory("5", "4", [latest, omitted, { ...interrupted, parent: "5" }])).toBeUndefined();
  const clipped = encodeHistory("5", "4", [{ ...latest, answer: "答".repeat(6000) }, ...rows.slice(1)])!;
  expect(JSON.parse(clipped)).toMatchObject([{ question: latest.question, answerTailOmitted: true }]);
  const short = rows.map(row => row === omitted ? { ...row, answer: "Yes" } : row);
  expect(encodeHistory("5", "4", short)).toBe(JSON.stringify(short.map(({ question, answer }) => ({ question, answer })).reverse()));
});
