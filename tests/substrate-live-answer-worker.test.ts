import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/types.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import {
  createNativeLiveAnswerWorker, nativeAnswerScope, nativeTurnNoteDigest, type LiveAnswerExchange,
} from "../apps/server/src/runtime/substrate/live-answer-worker.ts";

const approved = { text: "Selected private input", answer: "Selected private response" };
const publicAnswer = "This branch handles the null check.";

async function fixture() {
  const approvalId = randomUUID();
  const liveSelection = { sessionId: randomUUID(), turnId: approvalId };
  const payload = {
    runnerSubstrateReview: true, [nativeTurnNoteDigest]: "c".repeat(64),
    providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: "personal" },
    axPublicMrQuestion: { reviewTaskId: randomUUID(), noteId: 9, gitlabUserId: 7, credentialId: "personal", liveSelection },
  };
  const task = {
    id: randomUUID(), trigger: "SESSION_ASK", command: { kind: "ask", message: "approved-terminal-turn=" + approvalId + "\nWhy?" },
    status: "RUNNING", generation: 3, project: { id: 1, pathWithNamespace: "test/project" }, mergeRequest: { iid: 4 },
    headSha: "a".repeat(40), triggerActor: { gitlabUserId: 7 }, agent: "codex", runOwner: "owner", payload,
  } as Task;
  const controller = new AbortController();
  let reserved = false;
  let exchange: LiveAnswerExchange;
  const unregister = vi.fn();
  const store = new InMemoryStore();
  await store.updateProjectSettings(task.project.id, { projectPrompt: "Current project instructions" });
  await store.updateGroupSettings("test", { promptLanguage: "en" });
  const deps = {
    turns: { verify: vi.fn(async () => true), read: vi.fn(async () => ({ ...approved, other: "Unselected item" })) },
    authorize: vi.fn(async () => true),
    reserve: vi.fn(async () => {
      if (reserved) return false;
      reserved = true;
      return true;
    }),
    live: vi.fn(async () => true),
    store,
    redact: (value: string) => value.replaceAll("fixture-secret", "[redacted]"),
    register: vi.fn((entry: LiveAnswerExchange) => { exchange = entry; return unregister; }),
    execute: vi.fn<Parameters<typeof createNativeLiveAnswerWorker>[0]["execute"]>(async ({ assertLive, settle }) => {
      await assertLive();
      const { inputSha256, input, consume, stage } = exchange;
      expect(await settle()).toBe(false);
      expect(await consume(inputSha256)).toBe(false);
      await store.updateGroupSettings("test", { promptLanguage: "zh-CN" });
      const prompt = await input();
      expect(prompt).toContain("Current project instructions");
      expect(prompt).toContain("in English");
      expect(prompt).not.toContain("使用简体中文");
      expect(prompt).toContain(JSON.stringify({ question: "Why?", approvedTerminalTurn: approved }));
      expect(prompt).not.toContain("Unselected item");
      expect(createHash("sha256").update(prompt!).digest("hex")).toBe(inputSha256);
      expect(await consume("wrong")).toBe(false);
      expect(await stage(inputSha256, "premature")).toBe(false);
      const claimed = await Promise.all([consume(inputSha256), consume(inputSha256)]);
      expect(claimed.filter(Boolean)).toHaveLength(1);
      expect(await input()).toBeUndefined();
      expect(await stage("wrong", publicAnswer)).toBe(false);
      expect(await stage(inputSha256, publicAnswer + " fixture-secret")).toBe(true);
      expect(await stage(inputSha256, publicAnswer + " fixture-secret")).toBe(true);
      expect(await stage(inputSha256, "different")).toBe(false);
      expect(await settle()).toBe(true);
    }),
    publishOnce: vi.fn(async () => true),
  };
  const run = () => createNativeLiveAnswerWorker(deps)(task, "owner", controller.signal);
  return { task, payload, controller, deps, run, getExchange: () => exchange, unregister };
}

describe("approved native terminal answer Worker", () => {
  it("issues one bound input and sends only the sanitized final answer even under redelivery", async () => {
    const { run, task, deps, getExchange, unregister } = await fixture();
    const initial = JSON.stringify(task);
    const outcomes = await Promise.allSettled([run(), run()]);
    expect(outcomes.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(deps.execute).toHaveBeenCalledOnce();
    expect(deps.turns.read).toHaveBeenCalledOnce();
    const exchange = getExchange();
    expect(deps.publishOnce).toHaveBeenCalledOnce();
    expect(deps.publishOnce).toHaveBeenCalledWith(exchange.attempt, publicAnswer + " [redacted]", expect.any(AbortSignal));
    expect(exchange.attempt.scope).toEqual(nativeAnswerScope(task));
    expect(JSON.stringify(task)).toBe(initial);
    expect(unregister).toHaveBeenCalledOnce();
    expect(await exchange.input()).toBeUndefined();
    expect(await exchange.stage(exchange.inputSha256, publicAnswer)).toBe(false);
  });

  it.each(["detached", "cancelled", "changed-authority", "lost-lease", "unknown-model", "unknown-publish", "echo"])(
    "refuses to repeat the original attempt after %s", async mode => {
      const { deps, run, controller, getExchange, unregister } = await fixture();
      if (mode === "unknown-publish") {
        deps.publishOnce.mockRejectedValueOnce(new Error(approved.text));
      } else {
        deps.execute.mockImplementationOnce(async () => {
          const { inputSha256, input, consume, stage } = getExchange();
          await input();
          await consume(inputSha256);
          if (mode === "unknown-model") throw new Error(approved.text);
          if (mode === "detached") deps.turns.verify.mockResolvedValue(false);
          if (mode === "cancelled") controller.abort();
          if (mode === "changed-authority") deps.authorize.mockResolvedValue(false);
          if (mode === "lost-lease") deps.live.mockResolvedValue(false);
          await stage(inputSha256, mode === "echo" ? approved.answer : publicAnswer);
        });
      }
      await expect(run()).rejects.toThrow(/^Approved terminal answer is unavailable$/);
      await expect(run()).rejects.toThrow(/^Approved terminal answer is unavailable$/);
      expect(deps.execute).toHaveBeenCalledOnce();
      expect(deps.turns.read).toHaveBeenCalledOnce();
      expect(unregister).toHaveBeenCalledOnce();
      expect(deps.publishOnce).toHaveBeenCalledTimes(mode === "unknown-publish" ? 1 : 0);
    });

  it("rejects a different owner, route, credential or comment before consuming the terminal attachment", async () => {
    const { task, payload, run, deps } = await fixture();
    for (const changed of [
      { ...task, runOwner: "other" },
      { ...task, triggerActor: { ...task.triggerActor!, gitlabUserId: 8 } },
      { ...task, payload: { ...payload, runnerRoute: "docker" } },
      { ...task, payload: { ...payload, providerResolved: { ...payload.providerResolved, credentialId: "another" } } },
      { ...task, payload: { ...payload, [nativeTurnNoteDigest]: undefined } },
    ]) await expect(createNativeLiveAnswerWorker(deps)(changed, "owner", new AbortController().signal)).rejects.toThrow();
    deps.authorize.mockResolvedValue(false);
    await expect(run()).rejects.toThrow();
    expect(deps.reserve).not.toHaveBeenCalled();
    expect(deps.turns.read).not.toHaveBeenCalled();
    expect(deps.execute).not.toHaveBeenCalled();
  });
});
