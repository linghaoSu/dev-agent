import type { AgentRunner, ExecutePromptOptions, RunnerEvents } from "@ci-agent/runner";
import type { RetainedContainerExecution } from "@ci-agent/runner/src/agent-runner.ts";
import type { AppConfig } from "../../config.ts";
import { dockerPlaywrightPreviewMount, prepareDockerPlaywrightPreview } from "../../docker-playwright-preview.ts";
import type { TaskExecutionStart, TaskExecutionStartInput } from "../../ports/task-execution-start.ts";

export interface DockerTaskExecutionStartInput extends TaskExecutionStartInput {
  events: RunnerEvents;
  retained?: RetainedContainerExecution;
  reserveCredential?: ExecutePromptOptions["reserveDisposableCredential"];
}

export function createDockerTaskStart(
  runner: Pick<AgentRunner, "executePrompt" | "executePromptInContainer">,
  config: Pick<AppConfig, "browserArtifactRoot">,
): TaskExecutionStart<DockerTaskExecutionStartInput> {
  return {
    async startTask({ task, runOwner, options, events, retained, reserveCredential }) {
      if (retained) return runner.executePromptInContainer({ ...options, ...retained }, events);

      const launchOptions = reserveCredential ? { ...options, reserveDisposableCredential: reserveCredential } : options;
      if (!launchOptions.playwrightBrowser?.preview || !config.browserArtifactRoot) {
        return runner.executePrompt(launchOptions, events);
      }
      const preview = await prepareDockerPlaywrightPreview(config.browserArtifactRoot, {
        taskId: task.id, generation: task.generation ?? 1, runOwner,
      });
      try {
        return await runner.executePrompt({
          ...launchOptions,
          volumeMounts: [...(launchOptions.volumeMounts ?? []), {
            source: preview.dir, destination: dockerPlaywrightPreviewMount, readOnly: false,
          }],
        }, events);
      } finally {
        await preview.close().catch(() => undefined);
      }
    },
  };
}
