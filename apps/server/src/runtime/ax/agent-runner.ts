import type { PrismaClient } from "@prisma/client";
import type { AgentRunner } from "@ci-agent/runner";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { inertSecretRedactor } from "@ci-agent/shared";
import type { AppConfig } from "../../config.ts";
import type { TaskStore } from "../../store.ts";
import type { AxControlledBackendStopAdapter } from "./task/ax-controlled-backend-stop.ts";
import type { AxOpencodeLogin } from "./native-credentials.ts";
import { cleanupTaskAxNativeAgent } from "./execution/ax-task-agent.ts";
import { canStopUnconfirmedAxExecution, stopOwnedAxExecution, stopUnconfirmedAxExecution } from "./execution/checkpoint.ts";
import type { ControlledRuntimeRecord } from "../../task-control-types.ts";

export function createAxRunner(input: {
  store: TaskStore;
  db: PrismaClient;
  config: AppConfig;
  login: Pick<AxOpencodeLogin, "probe" | "start">;
  runtime: { guest: AxGuestClient; timeoutMs: number; backendStop?: AxControlledBackendStopAdapter };
}): AgentRunner {
  const { store, db, config, login, runtime } = input;
  const unsupported = (operation: string): never => { throw new Error(`AX ${operation} is not wired yet; refusing Docker fallback`); };
  // AX user Sessions run through SessionManager's AX adapter, not this runner
  // (startInteractive stays refused). Native auth probes and interactive
  // logins run in their own sandboxes; the server confirms each stopped
  // (confirmProbeStopped / confirmLoginStopped) before releasing the
  // credential reservation.
  return {
    imageId: async () => undefined,
    imageLabels: async () => undefined,
    containerLaunch: async () => unsupported("container inspection"),
    listRunningContainerMountSources: async () => unsupported("local workspace retention"),
    checkAuth: (options, events) => login.probe(options, events, "auth"),
    listModels: (options, events) => login.probe(options, events, "models"),
    executePrompt: async () => unsupported("unclaimed execution"),
    executePromptInContainer: async () => unsupported("container execution"),
    startInteractive: () => unsupported("interactive session"),
    startInteractiveLogin: options => login.start(options),
    removeContainersByLabel: async () => unsupported("container label cleanup"),
    ensurePersistentContainer: async () => unsupported("persistent Docker container"),
    stopPersistentContainer: async () => unsupported("persistent Docker container stop"),
    cancelTask: async (taskId) => {
      const task = await store.getTask(taskId);
      if (!task) return;
      const state = task.runnerExecution;
      if (!state || state.backend !== "ax") {
        if (task.containerId) unsupported("cancel of a Docker task");
        return; // No AX execution was recorded; launch requires its checkpoint.
      }
      if (state.phase === "prepared" || state.phase === "exited") return;
      const owned = (state as typeof state & { controlledRuntime?: ControlledRuntimeRecord }).controlledRuntime;
      if (task.status === "CANCELLED" && owned?.phase === "running" && !owned.frozen
        && owned.initialize.state === "PLANNED" && owned.threadStart.state === "PLANNED") {
        // The strict adapter is enabled only after the complete protocol
        // chain is deployed. Generic StopProcess is no whole-backend ACK.
        if (!runtime.backendStop) unsupported("cancelled bootstrap strict backend stop");
        await cleanupTaskAxNativeAgent({ store, db, config, guest: runtime.guest, taskId, timeoutMs: runtime.timeoutMs,
          redactor: inertSecretRedactor, backendStop: runtime.backendStop });
        return;
      }
      if (state.processId) await stopOwnedAxExecution(runtime.guest, state.execution, state.processId);
      else if (task.status === "CANCELLED" && canStopUnconfirmedAxExecution(state)) await stopUnconfirmedAxExecution(runtime.guest, state.execution);
      else return unsupported("cancel without a saved process identity");
      // Receipt/credential synchronization remains under the Worker's cleanup claim.
    },
  };
}
