import { describe, expect, it } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import { runReviewViewRounds } from "../apps/server/src/modules/review-view/rounds.ts";
import type { PreparedReviewViewRun } from "../apps/server/src/modules/review-view/run.ts";
import type { AgentMainRound, AgentMainRoundInput, AgentRoundRunner } from "../apps/server/src/ports/task-handler.ts";
import type { Task } from "../packages/shared/src/index.ts";

/**
 * !575 评审意见（随 1.2 M8d-2 修）：不收集日志时 runMain 不返回 outcome。单轮且不接对比轮的视图只以
 * captureLogs: false 调 runMain，只用它的 exitCode；runReviewViewRounds 不读、也拿不到 outcome。
 */
describe("runReviewViewRounds: a single round without a comparison", () => {
  const task = { id: "view-task", agent: "codex", payload: {} } as unknown as Task;
  const prepared = { batched: false, layout: "units", view: { id: "view-1" } } as unknown as PreparedReviewViewRun;

  const roundsWith = (exitCode: number, calls: Array<AgentMainRoundInput & { captureLogs: boolean }>): AgentRoundRunner => {
    const unexpected = (name: string) => () => {
      throw new Error(`${name} is not called for a single round without a comparison`);
    };
    return {
      task: () => task,
      resumeSessionId: undefined,
      aborted: false,
      runMain: (async (input: AgentMainRoundInput & { captureLogs: boolean }): Promise<AgentMainRound> => {
        calls.push(input);
        // A non-capturing round has no lines to judge: the result carries no logs and no outcome.
        return { exitCode, resumed: false };
      }) as AgentRoundRunner["runMain"],
      rebuildMain: unexpected("rebuildMain"),
      runRound: unexpected("runRound"),
      beginRound: unexpected("beginRound"),
      promoteSession: unexpected("promoteSession"),
      record: unexpected("record"),
      log: unexpected("log"),
      drain: unexpected("drain"),
      stopIfCancelled: unexpected("stopIfCancelled"),
      failedOutcome: unexpected("failedOutcome"),
    };
  };

  it.each([0, 3])("runs one non-capturing round and hands back its exit code %i", async (exitCode) => {
    const calls: Array<AgentMainRoundInput & { captureLogs: boolean }> = [];
    const result = await runReviewViewRounds({
      store: {} as never,
      config: {} as AppConfig,
      prepared,
      rounds: roundsWith(exitCode, calls),
    });

    expect(result).toEqual({ exitCode, batched: false });
    expect(calls.map((call) => call.captureLogs)).toEqual([false]);
    expect(calls[0]?.whileCapturing).toBeUndefined();
  });
});
