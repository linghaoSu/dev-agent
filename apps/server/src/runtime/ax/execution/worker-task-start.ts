import { composeRedactors, createTaskRedactor, type AxExecutionIdentity, type SecretRedactor } from "@ci-agent/shared";
import type { AppConfig } from "../../../config.ts";
import type { CredentialInjection } from "../../../credential-injection.ts";
import type { TaskExecutionStartInput } from "../../../ports/task-execution-start.ts";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import type { TaskStore } from "../../../store.ts";
import { messageFromError } from "../../../worker-support/misc.ts";
import type { WorkerAxRuntime } from "../../../worker.ts";
import { taskAxSandboxRef } from "../task/sandbox.ts";
import { recoverWorkerAxBrowser, resumeWorkerAxBrowser, startWorkerAxBrowser } from "../worker-browser.ts";
import { isAxProviderRoute, runTaskAxNativeAgent, runTaskAxProviderAgent, taskAxAgentExecutionId } from "./ax-task-agent.ts";

export interface AxTaskExecutionStartInput extends TaskExecutionStartInput {
  stage: string;
  injection?: CredentialInjection;
  privateFiles?: Array<{ path: string; content: Buffer | string; executable?: boolean }>;
  resumeExecution?: AxExecutionIdentity;
  evidenceOnly?: true;
  tokenPhase?: string;
  withheldSecrets: readonly string[];
  redactor: SecretRedactor;
  onFinalizing?: () => void;
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  onBrowserCleanupError: (message: string) => void;
}

/** Start or follow the ordinary task's saved provider route and its browser, if any. */
export async function startAxWorkerTask(
  store: TaskStore, config: AppConfig, ax: WorkerAxRuntime, input: AxTaskExecutionStartInput,
): Promise<number> {
  const { task, runOwner, stage, options } = input;
  const taskRef = taskAxSandboxRef(task);
  const native = !isAxProviderRoute(providerResolvedFromTask(task));
  const nativePolicy = native ? options.playwrightBrowser : undefined;
  const resuming = task.runnerExecution?.execution.executionId === taskAxAgentExecutionId(task.id, stage);
  const issueImplementation = task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION";
  const browserInput = { store, ax, config, taskId: task.id, runOwner, agent: taskRef, signal: options.abortSignal };
  const browser = native && resuming && issueImplementation
    ? await resumeWorkerAxBrowser(browserInput)
    : nativePolicy ? await startWorkerAxBrowser({ ...browserInput, policy: nativePolicy }) : undefined;

  const common = {
    store, db: ax.db, config, guest: ax.guest, taskRef, taskId: task.id, runOwner, stage, options,
    tokenPhase: input.tokenPhase, onFinalizing: input.onFinalizing, onOutput: input.onOutput,
    privateFiles: input.privateFiles, resumeExecution: input.resumeExecution,
    timeoutMs: ax.timeoutMs, redactor: input.redactor,
  };
  let exitCode: number;
  try {
    if (native) {
      const browserToken = browser?.env.CI_AGENT_PLAYWRIGHT_TOKEN;
      exitCode = await runTaskAxNativeAgent({
        ...common, injection: input.injection, evidenceOnly: input.evidenceOnly,
        options: nativePolicy ? { ...options, playwrightBrowser: undefined, env: { ...options.env, ...browser?.env } } : options,
        redactor: browserToken ? composeRedactors(input.redactor, createTaskRedactor({ secrets: [browserToken], patterns: false })) : input.redactor,
      });
    } else {
      exitCode = await runTaskAxProviderAgent({ ...common, withheldSecrets: input.withheldSecrets });
    }
  } catch (error) {
    await browser?.complete(false).catch((cleanupError) => {
      input.onBrowserCleanupError(input.redactor.redact(messageFromError(cleanupError)));
    });
    throw error;
  }
  if (browser) {
    await browser.complete(!options.abortSignal?.aborted);
  } else if (native && task.runnerExecution && issueImplementation) {
    await recoverWorkerAxBrowser(browserInput);
  }
  return exitCode;
}
