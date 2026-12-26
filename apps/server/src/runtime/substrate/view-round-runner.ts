import { reviewViewInputRound, reviewViewRoundOf } from "../../ports/review-view-payload.ts";
import type { AgentInputWriter, AgentMainRound, AgentMainRoundInput, AgentRoundLog, AgentRoundOutcome, AgentRoundRunner } from "../../ports/task-handler.ts";
import { REVIEW_VIEW_INPUT_DIR } from "../../prompt-contract.ts";
import { substrateAssistantLog } from "./review-dispatch.ts";
import { substrateFailureMessage, substrateViewRoundRunId, type SubstrateReviewResult } from "./review-receipt.ts";

export const nativeViewInputsPath = "/run/ci-agent-output/view";
type Task = ReturnType<AgentRoundRunner["task"]>;
type RoundReceipt = Extract<SubstrateReviewResult, { status: "view-round-completed" | "failed" }>;

export function nativeViewInputFiles() {
  const inputs = new Map<string, Map<string, string>>();
  const writer: AgentInputWriter = {
    async writeFiles(directory, files, remove = [], round = "initial") {
      if (directory !== REVIEW_VIEW_INPUT_DIR && !directory.startsWith(`${REVIEW_VIEW_INPUT_DIR}/groups/`)) {
        throw new Error("Unexpected native view input directory");
      }
      const prefix = directory === REVIEW_VIEW_INPUT_DIR ? "" : directory.slice(REVIEW_VIEW_INPUT_DIR.length + 1) + "/";
      const entries = inputs.get(round) ?? new Map<string, string>();
      for (const name of remove) entries.delete(prefix + name);
      for (const [name, content] of Object.entries(files)) entries.set(prefix + name, content);
      inputs.set(round, entries);
    },
  };
  return { writer, files: (task: Task) => {
    const round = reviewViewRoundOf(task.payload);
    if (round?.kind === "compare") return Object.fromEntries(inputs.get("compare") ?? []);
    if (round?.kind !== "group") return Object.fromEntries(inputs.get("initial") ?? []);
    const files = inputs.get(reviewViewInputRound(`g${round.index}`));
    if (!files) throw new Error("Native view group inputs are missing");
    return Object.fromEntries(files);
  } };
}

interface NativeViewRounds {
  task: AgentRoundRunner["task"];
  signal: AbortSignal;
  dispatch(task: Task, attempt: string, signal: AbortSignal): Promise<RoundReceipt>;
  publish(logs: readonly AgentRoundLog[], tokenPhase?: string): Promise<void>;
  beginRound: AgentRoundRunner["beginRound"];
  record: AgentRoundRunner["record"];
  log: AgentRoundRunner["log"];
  drain: AgentRoundRunner["drain"];
  stopIfCancelled: AgentRoundRunner["stopIfCancelled"];
}

export function nativeViewRoundRunner(deps: NativeViewRounds): AgentRoundRunner {
  const failedOutcome = (): AgentRoundOutcome => ({ ok: false, reason: "Substrate view round failed" });
  async function execute(task: Task, attempt: string, signal: AbortSignal, tokenPhase?: string) {
    const result = await deps.dispatch(task, attempt, signal);
    if (result.status === "failed") {
      const reason = substrateFailureMessage(result);
      // The single round returns only an exit code, so propagate its verified stage here.
      if (attempt === "initial" && result.stage) throw new Error(reason);
      return { exitCode: result.exitCode ?? 1, logs: [], outcome: { ok: false, reason } as const };
    }
    const runId = substrateViewRoundRunId(task.id, attempt);
    const timestamp = new Date().toISOString();
    const logs: AgentRoundLog[] = [{ stream: "stdout", timestamp, message: substrateAssistantLog(result.answer, runId) }];
    if (result.usage) logs.push({ stream: "stdout", timestamp,
      message: JSON.stringify({ type: "turn.completed", usage: result.usage, thread_id: runId }) });
    await deps.publish(logs, tokenPhase);
    return { exitCode: 0, logs, outcome: { ok: true, finalMessage: result.answer } as const };
  }

  async function runMain(input: AgentMainRoundInput & { captureLogs: true }):
    Promise<AgentMainRound & { logs: AgentRoundLog[]; outcome: AgentRoundOutcome }>;
  async function runMain(input: AgentMainRoundInput & { captureLogs: false }): Promise<AgentMainRound>;
  async function runMain(input: AgentMainRoundInput & { captureLogs: boolean }) {
    const task = input.taskView();
    const result = await execute(task, reviewViewRoundOf(task.payload)?.kind === "plan" ? "plan" : "initial", deps.signal);
    const status = { exitCode: result.exitCode, resumed: false };
    await input.whileCapturing?.(status);
    return input.captureLogs ? { ...status, logs: result.logs, outcome: result.outcome } : status;
  }

  return {
    task: deps.task,
    resumeSessionId: undefined,
    get aborted() { return deps.signal.aborted; },
    maxParallelRounds: 1,
    runMain,
    async rebuildMain() {},
    async runRound(input) {
      if (input.session.kind !== "cold") throw new Error("Native view rounds require a fresh Actor");
      const signal = input.parallel ? AbortSignal.any([deps.signal, input.parallel.signal]) : deps.signal;
      try {
        const { logs, outcome } = await execute(input.taskView, input.attempt, signal, input.tokenPhase);
        return { logs, outcome, threw: false };
      } catch {
        return { logs: [], outcome: failedOutcome(), threw: true };
      }
    },
    promoteSession: async () => undefined,
    beginRound: deps.beginRound,
    record: deps.record,
    log: deps.log,
    drain: deps.drain,
    stopIfCancelled: deps.stopIfCancelled,
    failedOutcome,
  };
}
