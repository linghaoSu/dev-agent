/**
 * 审查视图生成任务的轮次编排（consolidation-plan-2026-11「1.2 的 MR 拆分」M8d-1；共享笔记 phase1-1.2-m8d-rounds-interface 第 7 节）。
 * 由 worker.ts executeRun 里的视图胶水原样搬来：单轮（可接对比轮）、批量（plan 轮、并行 group 轮、分叉失败转冷启动）、
 * 对比轮（续接 / 分叉 / 冷启动）。每一轮都经平台的轮次原语（ports/task-handler.ts 的 AgentRoundRunner）跑；
 * 会话怎么选、什么时候提升、日志与取消检查的次序都与原来逐步相同（包括看起来不一致的地方，见笔记第 8 节的债务候选）。
 * 由视图的 agent 处理器（view-agent-task.ts）的 runAgent 调用（M8d-3 起；M8d-1、M8d-2 时由 worker 内联调用）。
 */
import { REVIEW_VIEW_COMPARE_TOKEN_PHASE, parseAgentTranscript } from "@ci-agent/shared";

import { reviewViewConfig, type AppConfig } from "../../config.ts";
import type { AgentRoundOutcome, AgentRoundRunner } from "../../ports/task-handler.ts";
import type { ReviewViewNormalizeResult } from "./normalize.ts";
import {
  finalAssistantMessage,
  normalizeSingleRoundReviewView,
  runAutoComparison,
  runBatchedReviewView,
  type PreparedReviewViewRun,
} from "./run.ts";
import { withReviewViewLayout, withReviewViewRound } from "./task.ts";

/** System log line opening each round of a review view (review-view-design §13.2): "审查视图 · 规划" / "审查视图 · 第 2/5 组「…」"; was worker.ts REVIEW_VIEW_ROUND_LOG_PREFIX. */
export const REVIEW_VIEW_ROUND_LOG_PREFIX = "审查视图 · ";

export interface ReviewViewRoundsInput {
  store: Parameters<typeof normalizeSingleRoundReviewView>[0];
  config: AppConfig;
  prepared: PreparedReviewViewRun;
  rounds: AgentRoundRunner;
}

/** What the rounds leave for the view's completion: the runner's exit code and the normalized answer of the path taken. */
export interface ReviewViewRoundsResult {
  exitCode: number;
  batched: boolean;
  batchedResult?: ReviewViewNormalizeResult;
  singleRoundResult?: ReviewViewNormalizeResult;
}

type RoundSession = { kind: "resume" | "fork"; id: string } | { kind: "cold" };

/**
 * How many group rounds of a batched view run at once (phase 2 2.3-5a): the configured REVIEW_VIEW_GROUP_CONCURRENCY,
 * lowered to the platform's limit when it gives one (1 on AX), never raised by it.
 */
export function reviewViewGroupConcurrency(config: AppConfig, platformLimit: number | undefined): number {
  const configured = reviewViewConfig(config).groupConcurrency;
  return platformLimit === undefined ? configured : Math.min(configured, platformLimit);
}

/**
 * The attempt a round passes to AgentRoundRunner.runRound (phase 2 2.3-1): the round's own identity, never the order
 * of the calls, so a reclaimed run names each try as before. The comparison round runs once per task; a group is its
 * number of the plan's total, and its try, since a cold retry after a failed fork is a new execution.
 */
export function reviewViewRoundAttempt(
  round: { kind: "compare" } | { kind: "group"; index: number; total: number; session: "fork" | "cold" },
): string {
  return round.kind === "compare" ? "compare" : `group-${round.index}-of-${round.total}-${round.session}`;
}

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runReviewViewRounds(input: ReviewViewRoundsInput): Promise<ReviewViewRoundsResult> {
  const { store, config, prepared, rounds } = input;

  /**
   * review-view-design §15.3.2 / §15.4: the automatic comparison round, once the view
   * answer passed. It continues the view's conversation (a resume of
   * the single round's session, a fork of the plan's) or starts cold.
   * Its output is held and written between two phase markers, so its
   * tokens are metered apart from the view's. A failure of the round
   * fails only the comparison; only a stopped task stops the run.
   */
  const runCompareRound = async (viewResult: ReviewViewNormalizeResult, session: RoundSession): Promise<void> => {
    try {
      const outcome = await runAutoComparison({
        store,
        config,
        task: rounds.task(),
        prepared,
        viewResult,
        stopIfCancelled: () => rounds.stopIfCancelled(),
        log: async (message) => {
          await rounds.log(message);
        },
        runRound: async (): Promise<AgentRoundOutcome> => {
          await rounds.beginRound(`${REVIEW_VIEW_ROUND_LOG_PREFIX}上一版建议的处理状态（${session.kind === "cold" ? "冷启动" : session.kind === "fork" ? "复制会话" : "续接会话"}）`);
          const round = await rounds.runRound({
            taskView: withReviewViewRound(rounds.task(), { kind: "compare" }),
            // The comparison round runs once per task, on whichever session it got (no retry).
            attempt: reviewViewRoundAttempt({ kind: "compare" }),
            session,
            tokenPhase: REVIEW_VIEW_COMPARE_TOKEN_PHASE,
          });
          await rounds.drain();
          if (round.threw) {
            await rounds.stopIfCancelled();
          }
          return round.outcome;
        },
      });
      if (!outcome.ran) {
        rounds.record(`Review view ${prepared.view.id}: comparison skipped, ${outcome.reason}`);
      }
    } catch (error) {
      // A stopped task stops here; any other failure leaves the view as it is.
      await rounds.stopIfCancelled();
      rounds.record(`Review view ${prepared.view.id}: comparison failed: ${messageFromError(error)}`);
    }
    await rounds.drain();
  };

  if (!prepared.batched) {
    // review-view-design §15.3.2: a view that goes on to the comparison round is normalized
    // here, from its own round's output, before the round adds a later
    // final message to the log.
    const compareNext = Boolean(prepared.compare?.previous);
    // review-view-design §15.1.2: a single-round view's prompt follows the layout prepare decided.
    const taskView = () => withReviewViewLayout(rounds.task(), prepared.layout);
    if (!compareNext) {
      return { exitCode: (await rounds.runMain({ taskView, captureLogs: false })).exitCode, batched: false };
    }
    const run = await rounds.runMain({ taskView, captureLogs: true });
    if (run.exitCode !== 0) {
      return { exitCode: run.exitCode, batched: false };
    }
    await rounds.drain();
    const singleRoundResult = await normalizeSingleRoundReviewView(
      store,
      prepared,
      finalAssistantMessage(parseAgentTranscript(run.logs)) ?? "",
      undefined,
      rounds.task().outputLocale,
    );
    let session: RoundSession = { kind: "cold" };
    if (rounds.task().agent === "codex") {
      if (run.resumed && rounds.resumeSessionId) {
        session = { kind: "resume", id: rounds.resumeSessionId };
      } else {
        // A cold view round: its session is promoted now, so the comparison can continue it.
        const promoted = await rounds.promoteSession();
        if (promoted) session = { kind: "resume", id: promoted };
      }
    }
    await runCompareRound(singleRoundResult, session);
    return { exitCode: 0, batched: false, singleRoundResult };
  }

  // review-view-design §13.2 / §17.2 batched review view. The planning round resumes the
  // review's session when it can (a resume that fails starts cold).
  // Group rounds then run in parallel, each in a fork of the session the
  // plan left (`codex exec fork`): one session cannot be continued by
  // several processes at once, and a fork never grows with the other
  // groups. A fork that fails starts the round cold. Each group's output
  // is held back and written to the task log in one piece when the
  // round ends, so the log (and the token count read from it) never
  // interleaves two sessions.
  let forkSource = rounds.task().agent === "codex" ? rounds.resumeSessionId : undefined;
  const batchedResult = await runBatchedReviewView({
    store,
    task: rounds.task(),
    prepared,
    ...(prepared.codeIndex ? { codeIndex: prepared.codeIndex } : {}),
    concurrency: reviewViewGroupConcurrency(config, rounds.maxParallelRounds),
    log: async (message) => {
      await rounds.log(message);
    },
    runRound: async (round, control) => {
      await rounds.beginRound(`${REVIEW_VIEW_ROUND_LOG_PREFIX}${round.label}`);
      let outcome: AgentRoundOutcome;
      if (round.kind === "plan") {
        const planView = () => withReviewViewRound(rounds.task(), { kind: "plan" });
        // Outside the try, as before: a failure here fails the batched run, not just this round.
        await rounds.rebuildMain(planView());
        try {
          const run = await rounds.runMain({
            taskView: planView,
            captureLogs: true,
            whileCapturing: async (planRun) => {
              if (planRun.exitCode === 0 && !planRun.resumed) {
                // A cold plan: its session is the one the groups fork.
                const promoted = await rounds.promoteSession();
                forkSource = rounds.task().agent === "codex" ? promoted : undefined;
              }
            },
          });
          outcome = run.outcome;
        } catch (error) {
          outcome = rounds.failedOutcome(error);
        }
      } else {
        const attempt = async (session: "fork" | "cold"): Promise<AgentRoundOutcome> => (await rounds.runRound({
          taskView: withReviewViewRound(rounds.task(), {
            kind: "group",
            index: round.index,
            total: round.total,
            inputDir: round.inputDir,
            session,
          }),
          session: session === "fork" ? { kind: "fork", id: forkSource! } : { kind: "cold" },
          // The group's own number (of the plan's total) and the try: a cold retry after a failed fork is a new execution.
          attempt: reviewViewRoundAttempt({ kind: "group", index: round.index, total: round.total, session }),
          // Its own container name / pid file, so parallel rounds of one task do not collide.
          parallel: { executionId: `${rounds.task().id}-g${round.index}`, signal: control.signal },
        })).outcome;
        outcome = await attempt(forkSource ? "fork" : "cold");
        if (forkSource && !outcome.ok && !control.signal.aborted && !rounds.aborted) {
          // An older CLI without `exec fork`, or a parent session gone: this round starts fresh.
          rounds.record(`Review view group ${round.index}/${round.total}: fork of ${forkSource} failed (${outcome.reason}); starting cold`);
          await rounds.stopIfCancelled();
          outcome = await attempt("cold");
        }
      }
      if (!outcome.ok) {
        // A failed round costs the group, not the task — unless the task itself stopped.
        await rounds.stopIfCancelled();
      }
      return outcome;
    },
  });
  if (prepared.compare?.previous) {
    await runCompareRound(batchedResult, forkSource ? { kind: "fork", id: forkSource } : { kind: "cold" });
  }
  return { exitCode: 0, batched: true, batchedResult };
}
