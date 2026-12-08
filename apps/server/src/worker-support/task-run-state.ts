/**
 * 一次 agent 任务运行的函数级状态（consolidation-plan-2026-11「1.3 的 MR 拆分」H3a）。
 * 原来是 worker.ts processTaskOwned 里准入之后、`try` 之前声明的局部变量与闭包，原样搬来：
 * - 只在这一段内部用的（runner 日志的写入链、是否已刷新、是否已清扫、尾巴行数上限）留作工厂私有；
 * - 不再重新赋值的常量与函数作为只读字段，processTaskOwned 解构后原名使用；
 * - 会被重新赋值、且准备 / 执行 / 完成 / catch / finally 跨段读写的，作为可变字段，processTaskOwned 改读写 `state.<同名字段>`。
 * catch 与 finally 只能看到函数级状态，所以它们读到的就是这些字段的当前值，与原来读局部变量相同。
 */
import type { AgentLog, SecretRedactor, Task } from "@ci-agent/shared";

import type { CredentialRedactionSource } from "../credential-redaction.ts";
import type { IssuedProxyTaskToken } from "../proxy-task-token.ts";
import type { ReviewViewSnapshot } from "../workspace-snapshot.ts";
import type { AgentInputWriter } from "../ports/task-handler.ts";
import type { RoundSessionHistoryFile } from "../ports/task-execution-recovery.ts";
import { messageFromError } from "./misc.ts";

/** 状态段用到的 worker 能力（原来经 `this` 取）。 */
export interface TaskRunStateDeps {
  persistRedactorFor(extraSecrets: Array<string | undefined>): SecretRedactor;
  addLog(taskId: string, stream: AgentLog["stream"], message: string): Promise<unknown>;
  sweepStoredTaskText(taskId: string, sources: readonly CredentialRedactionSource[], before: readonly string[]): Promise<string[]>;
  /** AX 的 bot 令牌（`preparation.ax?.workspaceConfig.gitlabToken`）；非 AX 为 undefined。 */
  axBotToken?: string;
}

/** 会被重新赋值、跨段读写的状态（原来是 processTaskOwned 的 `let`）。 */
export interface TaskRunMutableState {
  acceptRunnerLogs: boolean;
  runnerCancellationObserved: boolean;
  stopRunnerCancellationWatch: (() => Promise<void>) | undefined;
  /**
   * The actor's own token, once one has been resolved for this run.
   *
   * Declared up here because both the runner-log path below and the catch
   * block need it: an actor-impersonated task talks to GitLab as the end
   * user, so that token is nowhere in the config and the base redactor would
   * let it straight through.
   */
  actorTokensForRedaction: string[];
  /** Stops the mid-run poll that adds rotated actor tokens to the set above. */
  stopActorTokenWatch: (() => void) | undefined;
  /**
   * Server-side credential directories this run actually got, and the token
   * values read out of them at launch.
   *
   * Both are declared here rather than where they are computed because the
   * `finally` block needs them and the computation happens deep inside the
   * try, after credential injection has been resolved. Recomputing the
   * sources in `finally` is NOT an option: `injection` is out of scope there,
   * so the recomputation would silently fall back to "no source" and the
   * post-run sweep would never run — with nothing to notice it.
   */
  credentialRedactionSources: CredentialRedactionSource[];
  credentialSecretsForRedaction: string[];
  /**
   * The persist-side redactor for THIS run, rebuilt whenever the secret set
   * above changes. Held per run rather than on the instance because
   * `TASK_QUEUE_CONCURRENCY` > 1 runs several `processTask` calls on one
   * Worker: an instance-level cache keyed by the secret set would miss on
   * every alternating log line and rebuild the regex chain per row.
   */
  persistRedactor: SecretRedactor;
  /**
   * The per-task proxy token, once issued.
   *
   * Declared beside the actor token for the same reason: the failure paths
   * far below (runner failure hint, catch-block errorMessage) are in this
   * scope and both feed text that reaches a GitLab note, where any project
   * REPORTER could read an unredacted token. Its plaintext is also pushed
   * into `credentialSecretsForRedaction` at issue time so the persist-side
   * redactor and the post-run sweep cover it as well.
   */
  issuedProxyToken: IssuedProxyTaskToken | undefined;
  /**
   * phase2 2.8 N4: this run recovered a sealed non-native (Copilot / custom gateway credential) AX execution. It issued no
   * token (the sealed launch carries the earlier run's), so finalizeRun revokes the Task's tokens once the run is done.
   */
  axRecoveredProviderExecution: boolean;
  /**
   * 文件交付时的宿主机令牌路径与其清理钩子。声明在这一层是因为删除必须发生在
   * `finally`（与 `revoke` 同址），无论任务成功、失败还是被取消。
   */
  proxyTokenFileHost: string | undefined;
  cleanupProxyTokenFile: (() => Promise<void>) | undefined;
  /**
   * §13.2: the current round's output of a batched review view, in memory
   * and redacted exactly as stored, so the round's final message is read
   * from that round alone.
   */
  reviewViewRoundLogs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">> | undefined;
  releaseWorkspace: (() => void) | undefined;
  closeRetainedCredential?: () => Promise<void>;
  dockerRetainedWorkspaceStopped?: true;
  dockerWorkspaceExitProof?: "confirmed" | "unconfirmed";
  releaseDockerMrWorkspace?: () => Promise<void>;
  releaseMergeRequest: (() => void) | undefined;
  /** §17.2: the review view's own snapshot, removed in the finally. */
  reviewViewSnapshot: ReviewViewSnapshot | undefined;
  /** Phase 2 2.3-5c: the AX agent input writer of an AX snapshot task, handed to every agent task context of this run. */
  axAgentInputs: AgentInputWriter | undefined;
  /**
   * The agent phase is over (executeRun took the task's controller out of the shutdown set): completion finishes
   * naturally, so an input written from here on is not checked against the shutdown (!658 review ③).
   */
  axAgentPhaseOver: boolean;
  /**
   * Phase 2 2.3-6b-4: an AX snapshot task's Codex sessions carried from round to round: each round's latest session
   * history file by session id (read back from that round's execution), and the session the last round left.
   */
  axCarriedSessions: { files: Map<string, RoundSessionHistoryFile>; latest: string | undefined } | undefined;
  preserveIssueWorkspaceOnFailure: boolean;
  /**
   * Set once the startup log and PREPARING audit are written. Before that no
   * preparation, token issue or agent launch has happened, so a database
   * conflict there may be retried as a fresh start (see the catch in processTaskOwned).
   */
  startupCompleted: boolean;
  /** AX only: the task stays RUNNING for recovery instead of being finalized (set in catch, acted on in finally). */
  axRecovery: { shutdown: boolean; message: string; retryDelayMs?: number } | undefined;
  axStatusNoteDrainFailed: boolean;
  /** consolidation-plan-2026-11 1.3 H5a: the agent task handler's release from prepare (a change notice's or harvest's scratch directory), called in `finally`. */
  moduleRelease: (() => Promise<void>) | undefined;
}

/** 不再重新赋值的常量与函数（原来是 processTaskOwned 的 `const`）。 */
export interface TaskRunHelpers {
  readonly rebuildPersistRedactor: () => void;
  /**
   * Runs the post-run sweep at most once and folds whatever it learned back
   * into this run's secret set, so everything written afterwards — the
   * errorMessage, the GitLab note built from the stored logs — is redacted
   * with the refreshed values too. The note is an external, irreversible
   * write: a sweep that only happened in `finally` would fix the database
   * and leave the token in a comment that may already have been emailed out.
   */
  readonly sweepAfterRun: () => Promise<void>;
  /**
   * A bounded tail of the runner's own output, kept in memory purely so a
   * non-zero exit can name its cause. Reading it back from the log table
   * would need a query on the failure path (and the rows may still be
   * queued behind the pending runner log write).
   */
  readonly runnerOutputTail: string[];
  // Chunk boundaries are arbitrary: one JSON frame can straddle two reads,
  // so each stream keeps its unterminated remainder until the newline lands.
  readonly runnerPartialLine: Record<"stdout" | "stderr", string>;
  readonly pushRunnerTailLine: (line: string) => void;
  readonly recordRunnerLog: (stream: AgentLog["stream"], message: string) => void;
  /** Waits for every runner log line queued so far, so the next direct write lands after them. */
  readonly drainRunnerLogs: () => Promise<void>;
  readonly flushRunnerLogs: () => Promise<void>;
}

export type TaskRunState = TaskRunMutableState & TaskRunHelpers;

export function createTaskRunState(deps: TaskRunStateDeps, task: Pick<Task, "id">): TaskRunState {
  let pendingRunnerLogWrite = Promise.resolve();
  const runnerLogFailures: string[] = [];
  let runnerLogsFlushed = false;
  let sweepDone = false;
  const RUNNER_TAIL_LINES = 50;
  // AX: the bot token reaches remote workspace preparation, so it is redacted from the start.
  const credentialSecretsForRedaction: string[] = deps.axBotToken ? [deps.axBotToken] : [];

  const state: TaskRunState = {
    acceptRunnerLogs: true,
    runnerCancellationObserved: false,
    stopRunnerCancellationWatch: undefined,
    actorTokensForRedaction: [],
    stopActorTokenWatch: undefined,
    credentialRedactionSources: [],
    credentialSecretsForRedaction,
    persistRedactor: deps.persistRedactorFor(credentialSecretsForRedaction),
    issuedProxyToken: undefined,
    axRecoveredProviderExecution: false,
    proxyTokenFileHost: undefined,
    cleanupProxyTokenFile: undefined,
    reviewViewRoundLogs: undefined,
    releaseWorkspace: undefined,
    releaseMergeRequest: undefined,
    reviewViewSnapshot: undefined,
    axAgentInputs: undefined,
    axAgentPhaseOver: false,
    axCarriedSessions: undefined,
    preserveIssueWorkspaceOnFailure: false,
    startupCompleted: false,
    axRecovery: undefined,
    axStatusNoteDrainFailed: false,
    moduleRelease: undefined,

    rebuildPersistRedactor: (): void => {
      state.persistRedactor = deps.persistRedactorFor([...state.actorTokensForRedaction, ...state.credentialSecretsForRedaction]);
    },
    sweepAfterRun: async (): Promise<void> => {
      if (sweepDone) {
        return;
      }
      sweepDone = true;
      state.credentialSecretsForRedaction = await deps.sweepStoredTaskText(
        task.id,
        state.credentialRedactionSources,
        state.credentialSecretsForRedaction,
      );
      state.rebuildPersistRedactor();
    },
    runnerOutputTail: [],
    runnerPartialLine: { stdout: "", stderr: "" },
    pushRunnerTailLine: (line: string): void => {
      if (!line.trim()) return;
      state.runnerOutputTail.push(line);
      if (state.runnerOutputTail.length > RUNNER_TAIL_LINES) state.runnerOutputTail.shift();
    },
    recordRunnerLog: (stream: AgentLog["stream"], message: string): void => {
      if (!state.acceptRunnerLogs) {
        return;
      }
      if (stream === "stdout" || stream === "stderr") {
        // Line-shaped on purpose: the hint matchers `JSON.parse` a whole entry,
        // and the tail cap must count lines, not reads.
        const pieces = (state.runnerPartialLine[stream] + message).split(/\r?\n/);
        state.runnerPartialLine[stream] = pieces.pop() ?? "";
        for (const line of pieces) state.pushRunnerTailLine(line);
      }
      // Redacted before the write. This is raw agent stdout/stderr: an agent
      // that runs `printenv`, a script that echoes its credentials, or a repo
      // that talks the agent into dumping its environment would otherwise put
      // the bot PAT — or, on a write task, the requester's own OAuth token —
      // into the log table, the task log API and the console.
      const redacted = state.persistRedactor.redact(message);
      state.reviewViewRoundLogs?.push({ stream, message: redacted, timestamp: new Date().toISOString() });
      pendingRunnerLogWrite = pendingRunnerLogWrite.then(() => deps.addLog(task.id, stream, redacted))
        .then(() => undefined)
        .catch((error) => {
          runnerLogFailures.push(messageFromError(error));
        });
    },
    drainRunnerLogs: async (): Promise<void> => {
      while (true) {
        const pending = pendingRunnerLogWrite;
        await pending;
        if (pending === pendingRunnerLogWrite) {
          break;
        }
      }
    },
    flushRunnerLogs: async (): Promise<void> => {
      if (runnerLogsFlushed) {
        return;
      }
      runnerLogsFlushed = true;
      await state.drainRunnerLogs();
      if (runnerLogFailures.length === 0) {
        return;
      }
      const sample = runnerLogFailures.slice(0, 3).join("; ");
      await deps.addLog(
        task.id,
        "system",
        `Failed to persist ${runnerLogFailures.length} runner log line(s): ${sample}`,
      ).catch(() => undefined);
    },
  };
  return state;
}
