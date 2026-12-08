import assert from "node:assert/strict";
import type { ContinueAxLiveQuestion } from "../../apps/server/src/http/ax-public-mr-question.ts";
import type { AxOwnedQuestionSession } from "../../apps/server/src/runtime/ax/session/codex-approved-turn.ts";
import { axPublicMrQuestionFromTask } from "../../apps/server/src/review-question/public-task.ts";
import type { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { ensurePublicQuestionStatusNote } from "../../apps/server/src/status-note.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";

export function hostedLiveMrQuestions(store: TaskStore, reporter: GitLabReporter) {
  const sources = new Map<string, AxOwnedQuestionSession>();
  const jobs = new Map<string, Promise<void>>();
  const continueQuestion: ContinueAxLiveQuestion = ({ source, task, assertAuthorization }) => {
    const attempt = (async () => {
      const pin = axPublicMrQuestionFromTask(task);
      const native = sources.get(source.session.id);
      const selected = task.command?.kind === "ask" && /^approved-terminal-turn=([a-f0-9-]{36})\n([\s\S]+)$/.exec(task.command.message);
      if (!pin || !native || !selected || native.taskId !== source.task.id || native.credentialId !== pin.credentialId ||
          native.gitlabUserId !== pin.gitlabUserId) throw new Error("Hosted canonical question lost its exact Session binding");
      const running = await store.updateTaskIfStatus(task.id, "PENDING", { status: "RUNNING" });
      if (!running) throw new Error("Hosted canonical question task claim failed");
      const answer = await native.answer(selected[1]!, selected[2]!, assertAuthorization);
      if (!answer) throw new Error("Hosted canonical question did not receive an authorized answer");
      await assertAuthorization();
      await native.assertOwned();
      const nextReportAt = new Date(Date.now() + 45_000).toISOString();
      const sending = await store.updateTaskIfStatus(task.id, "RUNNING", { status: "COMPLETED", reportStatus: "SENDING", reportAttempts: 0,
        nextReportAt, reportableGeneration: task.generation, reportableHeadSha: task.headSha });
      if (!sending) throw new Error("Hosted canonical question report claim failed");
      const target = await ensurePublicQuestionStatusNote(sending, store, reporter);
      await assertAuthorization();
      await native.assertOwned();
      await reporter.reportSuccess(target, [JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } })]);
      const reported = await store.updateTaskIfReportState({ id: task.id, reportStatus: "SENDING", reportAttempts: 0, nextReportAt,
        patch: { reportStatus: "REPORTED", reportAttempts: 1, nextReportAt: undefined } });
      if (!reported) throw new Error("Hosted canonical question writeback claim was lost");
    })();
    jobs.set(task.id, attempt);
    void attempt.catch(() => {});
  };
  return { sources, jobs, continueQuestion, observe: (source: AxOwnedQuestionSession) => sources.set(source.sessionId, source) };
}
