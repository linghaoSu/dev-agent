import { composeRedactors, createTaskRedactor } from "@ci-agent/shared";
import type { AppConfig } from "../../../config.ts";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import type { TaskStore } from "../../../store.ts";
import { messageFromError } from "../../../worker-support/misc.ts";
import type { AxTaskExecutionStartInput, WorkerAxRuntime } from "../worker-runtime.ts";
import { taskAxSandboxRef } from "../task/sandbox.ts";
import { recoverWorkerAxBrowser, resumeWorkerAxBrowser, startWorkerAxBrowser } from "../worker-browser.ts";
import { isAxProviderRoute, runTaskAxNativeAgent, runTaskAxProviderAgent, taskAxAgentExecutionId } from "./ax-task-agent.ts";

/** Start or follow the ordinary task's saved provider route and its browser, if any. */
export async function startAxWorkerTask(
  store: TaskStore, config: AppConfig, ax: WorkerAxRuntime, input: AxTaskExecutionStartInput,
): Promise<number> {
  const { task, runOwner, stage, options } = input;
  const taskRef = taskAxSandboxRef(task);
  const resolved = providerResolvedFromTask(task);
  const native = !isAxProviderRoute(resolved);
  const supportsBrowser = native || resolved.gateway === "claude-apikey" || resolved.gateway === "codex-native-oauth";
  const browserPolicy = supportsBrowser ? options.playwrightBrowser : undefined;
  const resuming = task.runnerExecution?.execution.executionId === taskAxAgentExecutionId(task.id, stage);
  const issueImplementation = task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION";
  const browserInput = { store, ax, config, taskId: task.id, runOwner, agent: taskRef, signal: options.abortSignal };
  const browser = supportsBrowser && resuming && issueImplementation
    ? await resumeWorkerAxBrowser(browserInput)
    : browserPolicy ? await startWorkerAxBrowser({ ...browserInput, policy: browserPolicy }) : undefined;

  const browserToken = browser?.env.CI_AGENT_PLAYWRIGHT_TOKEN;
  const common = {
    store, db: ax.db, config, guest: ax.guest, taskRef, taskId: task.id, runOwner, stage,
    options: browserPolicy ? { ...options, playwrightBrowser: undefined, env: { ...options.env, ...browser?.env } } : options,
    tokenPhase: input.tokenPhase, onFinalizing: input.onFinalizing, onOutput: input.onOutput,
    privateFiles: input.privateFiles, resumeExecution: input.resumeExecution,
    timeoutMs: ax.timeoutMs,
    redactor: browserToken ? composeRedactors(input.redactor, createTaskRedactor({ secrets: [browserToken], patterns: false })) : input.redactor,
  };
  let exitCode: number;
  try {
    if (native) {
      exitCode = await runTaskAxNativeAgent({
        ...common, injection: input.injection, evidenceOnly: input.evidenceOnly,
      });
    } else {
      exitCode = await runTaskAxProviderAgent({ ...common, evidenceOnly: input.evidenceOnly, withheldSecrets: input.withheldSecrets });
    }
  } catch (error) {
    await browser?.complete(false).catch((cleanupError) => {
      input.onBrowserCleanupError(input.redactor.redact(messageFromError(cleanupError)));
    });
    throw error;
  }
  if (browser) {
    await browser.complete(!options.abortSignal?.aborted);
  } else if (supportsBrowser && task.runnerExecution && issueImplementation) {
    await recoverWorkerAxBrowser(browserInput);
  }
  return exitCode;
}
