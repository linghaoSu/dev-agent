import { createHash, randomUUID } from "node:crypto";
import type { Task } from "@ci-agent/shared";
import type { CodexCompletedTurn } from "@ci-agent/runner/src/agents/codex-completed-turn.ts";
import type { ExecuteSubstratePrivateQuestion } from "../../ports/review-view-question.ts";
import { providerResolvedFromTask } from "../../provider-config.ts";
import { REVIEW_QUESTION_MAX_LENGTH } from "../../review-question-prompt.ts";
import { DOCKER_LIVE_QUESTION_KEY, publicMrQuestionFromTask, readApprovedTurnRequest } from "../../review-question/public-task.ts";
import { terminalQuestionPromptForProject } from "../../review-question/terminal-prompt.ts";
import { isPinnedSubstratePrivateQuestion, isPinnedSubstrateReview, savedRunnerRoute } from "../../runner-route.ts";

export const nativeTurnNoteDigest = "substrateTurnNoteDigest";

export function nativeAnswerScope(task: Task) {
  const scope = nativeNoteScope(task);
  const provider = providerResolvedFromTask(task);
  if (scope && provider?.actual === "custom" && provider.gateway === "codex-native-oauth" &&
      provider.credentialId === scope.credentialId) return scope;
}

export function nativeNoteScope(task: Task) {
  const pin = publicMrQuestionFromTask(task);
  const data = task.payload as Record<string, unknown> | undefined;
  const noteDigest = data?.[nativeTurnNoteDigest];
  if (!pin?.liveSelection || !isPinnedSubstrateReview(task) || savedRunnerRoute(task) || isPinnedSubstratePrivateQuestion(task) ||
      task.runnerExecution || data?.[DOCKER_LIVE_QUESTION_KEY] !== undefined || !task.mergeRequest || !task.generation || !task.headSha || !/^[0-9a-f]{40}$/.test(task.headSha) ||
      typeof noteDigest !== "string" || !/^[0-9a-f]{64}$/.test(noteDigest)) return;
  return {
    taskId: pin.reviewTaskId, sessionId: pin.liveSelection.sessionId, gitlabUserId: pin.gitlabUserId,
    projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid, generation: task.generation,
    headSha: task.headSha, credentialId: pin.credentialId, approvalId: pin.liveSelection.turnId,
    noteId: pin.noteId, noteDigest,
  };
}

type Scope = NonNullable<ReturnType<typeof nativeAnswerScope>>;
export type LiveAnswerAttempt = { taskId: string; runOwner: string; runId: string; scope: Scope };

/** Accessible only to the authenticated single-container evidence intake. No Task receipt. */
export interface LiveAnswerExchange {
  attempt: LiveAnswerAttempt;
  signal: AbortSignal;
  deadline: string;
  inputSha256: string;
  input(): Promise<string | undefined>;
  consume(inputSha256: string): Promise<boolean>;
  stage(inputSha256: string, answer: string | null): Promise<boolean>;
}

interface Dependencies {
  turns: {
    verify(scope: Scope, signal: AbortSignal): Promise<boolean>;
    read(scope: Scope, signal: AbortSignal): Promise<CodexCompletedTurn | undefined>;
  };
  // Recheck the canonical root note, project access, MR head and personal credential.
  authorize(task: Task, scope: Scope, signal: AbortSignal): Promise<boolean>;
  // Compare-and-set the live claim exactly once, before touching terminal text.
  reserve(attempt: LiveAnswerAttempt): Promise<boolean>;
  live(attempt: LiveAnswerAttempt): Promise<boolean>;
  store: Parameters<typeof terminalQuestionPromptForProject>[0];
  redact(value: string): string;
  execute: ExecuteSubstratePrivateQuestion;
  register(exchange: LiveAnswerExchange): () => void;
  // Claim the reply before sending. Never retry an ambiguous write from the Worker.
  publishOnce(attempt: LiveAnswerAttempt, answer: string, signal: AbortSignal): Promise<boolean>;
}

const unavailable = () => new Error("Approved terminal answer is unavailable");

/** Keep selected content in the owning process. The Actor receives only its
 * fixed input. A restart after reservation must fail closed, even before input. */
export function createNativeLiveAnswerWorker(deps: Dependencies) {
  return async (task: Task, runOwner: string, parent: AbortSignal): Promise<void> => {
    const scope = nativeAnswerScope(task);
    const request = task.command?.kind === "ask" && readApprovedTurnRequest(task.command.message);
    if (!scope || !request || request.question.length > REVIEW_QUESTION_MAX_LENGTH ||
        task.status !== "RUNNING" || !runOwner || task.runOwner !== runOwner || parent.aborted) throw unavailable();
    const attempt = { taskId: task.id, runOwner, runId: randomUUID(), scope };
    const ended = new AbortController();
    const deadline = new Date(Date.now() + 170_000).toISOString();
    const signal = AbortSignal.any([parent, ended.signal, AbortSignal.timeout(170_000)]);
    const attached = async () => !signal.aborted && await deps.turns.verify(scope, signal) && !signal.aborted;
    const live = async () => !signal.aborted && await deps.live(attempt) && await attached();
    const authorized = async () => !signal.aborted && await deps.authorize(task, scope, signal) && await live();
    try {
      if (!await attached() || !await deps.authorize(task, scope, signal) || signal.aborted ||
          !await deps.reserve(attempt) || !await live()) throw unavailable();
      const selected = await deps.turns.read(scope, signal);
      if (!selected || !await live()) throw unavailable();
      const prompt = await terminalQuestionPromptForProject(deps.store, task.project, request.question,
        { text: selected.text, answer: selected.answer });
      if (Buffer.byteLength(prompt) > 128 * 1024 || deps.redact(prompt) !== prompt || !await authorized()) throw unavailable();
      const inputSha256 = createHash("sha256").update(prompt).digest("hex");
      let accepting = true;
      let issued = false;
      let consumed = false;
      let staged: string | null | undefined;
      const unregister = deps.register({
        attempt, inputSha256, deadline, signal,
        async input() {
          if (!await authorized() || !accepting || consumed || staged !== undefined) return;
          issued = true;
          return prompt;
        },
        async consume(digest) {
          if (!issued || digest !== inputSha256 || !await authorized() || !accepting || consumed || staged !== undefined) return false;
          consumed = true;
          return true;
        },
        async stage(digest, answer) {
          if (!issued || digest !== inputSha256 || (answer !== null && (!consumed || !answer.trim() || answer.length > 24_000)) ||
              !await authorized() || !accepting) return false;
          if (staged !== undefined) return staged === answer;
          staged = answer;
          return true;
        },
      });
      try {
        await deps.execute({ taskId: task.id, runId: attempt.runId, targetSha: scope.headSha, signal,
          async assertLive() { if (!await live()) throw unavailable(); },
          settle: async () => staged !== undefined });
      } finally {
        accepting = false;
        unregister();
      }
      if (!staged || !await authorized()) throw unavailable();
      const answer = deps.redact(staged).trim();
      if (!answer || [selected.text, selected.answer].some(value => value.trim() && answer.includes(value.trim())) ||
          !await deps.publishOnce(attempt, answer, signal)) throw unavailable();
    } catch {
      // Do not propagate source, model or transport error messages to task logs.
      throw unavailable();
    } finally { ended.abort(); }
  };
}
