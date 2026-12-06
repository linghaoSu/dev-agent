import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { SavedTaskExecutionRecovery } from "../../../ports/task-execution-recovery.ts";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import type { TaskStore } from "../../../store.ts";
import { ownAxNativeResult, taskAxAgentExecutionId } from "../execution/ax-task-agent.ts";
import { readAxExecutionSessionHistory } from "./history.ts";

export function createAxRoundHistoryReader(
  store: Pick<TaskStore, "getTask">,
  guest: AxGuestClient,
): SavedTaskExecutionRecovery["readRoundSessionHistory"] {
  return async (taskId, stage, currentSecrets) => {
    const task = await store.getTask(taskId);
    const result = task ? ownAxNativeResult(task, taskAxAgentExecutionId(taskId, stage)) : undefined;
    if (!task?.workspacePath || !result) return { status: "fresh", reason: "no completed result" };
    const history = await readAxExecutionSessionHistory({
      guest, task, execution: result.execution, exitCode: result.exitCode,
      sourceWorkspace: task.workspacePath, workspace: task.workspacePath,
      credentialId: providerResolvedFromTask(task)?.credentialId, currentSecrets,
    });
    if (history.status === "fresh") return { status: "fresh", reason: history.reason };
    // The verified history contains one rollout for the selected conversation.
    return { status: "resumed", sessionId: history.sessionId, file: history.files[0]! };
  };
}
