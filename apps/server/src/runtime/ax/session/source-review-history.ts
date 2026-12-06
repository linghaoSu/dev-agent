import type { SavedTaskExecutionRecovery } from "../../../ports/task-execution-recovery.ts";
import { axRefusal } from "../task/refusal.ts";
import { AxSourceSandboxBusyError, AxSourceSandboxUnavailableError, readAxSourceSessionHistory } from "./ax-source-sandbox-read.ts";

type Dependencies = Pick<Parameters<typeof readAxSourceSessionHistory>[0], "db" | "client" | "guest" | "store" | "timeoutMs">;

export function createAxReviewSourceHistoryReader(deps: Dependencies, gitlabToken: string): SavedTaskExecutionRecovery["readReviewSourceSessionHistory"] {
  return async input => {
    try {
      return await readAxSourceSessionHistory({ ...deps, ...input, currentSecrets: gitlabToken ? [gitlabToken] : [] });
    } catch (error) {
      input.signal.throwIfAborted();
      throw axRefusal(error instanceof AxSourceSandboxBusyError ? "评审沙箱暂时被占用，审查视图没能续接评审会话，请稍后在页面上重新生成"
        : error instanceof AxSourceSandboxUnavailableError ? "评审沙箱已不可用，本次无法续接评审会话，请在页面上重新生成（将不带续接）"
          : "审查视图没能读取评审沙箱里的会话，请稍后在页面上重新生成", error instanceof Error ? error.message : String(error));
    }
  };
}
