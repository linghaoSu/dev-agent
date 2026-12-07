import type { AgentRunner, AuthCheckOptions, ExecutePromptOptions, PersistentContainerOptions, RunnerEvents } from "@ci-agent/runner";
import type { RetainedContainerExecution } from "@ci-agent/runner/src/agent-runner.ts";
import type { AppConfig } from "../../config.ts";
import { dockerPlaywrightPreviewMount, prepareDockerPlaywrightPreview } from "../../docker-playwright-preview.ts";
import type { RetainedReviewExecutionRecovery, ReviewExecutionReceiptResult } from "../../ports/task-execution-recovery.ts";
import type { TaskExecutionStart, TaskExecutionStartInput } from "../../ports/task-execution-start.ts";
import { providerResolvedFromTask } from "../../provider-config.ts";
import type { TaskStore } from "../../store.ts";
import { startCodexResponsesRelay } from "./codex-responses-relay.ts";
import { RUNNER_PROXY_TOKEN_FILE_LABEL } from "../../proxy-token-file.ts";

export interface DockerTaskExecutionStartInput extends TaskExecutionStartInput {
  events: RunnerEvents;
  retained?: RetainedContainerExecution;
  reserveCredential?: ExecutePromptOptions["reserveDisposableCredential"];
}

type ReserveRetainedCredential = NonNullable<AuthCheckOptions["reserveDisposableCredential"]>;

type DockerTaskRuntime = TaskExecutionStart<DockerTaskExecutionStartInput> & {
  readonly canRecoverRetainedReview: boolean;
  recoverRetainedReview(
    taskId: string, runOwner: string, signal: AbortSignal,
  ): Promise<ReviewExecutionReceiptResult | "unavailable" | "unconfirmed">;
  releaseTerminalReviewReceipt(taskId: string, originalOwner?: string): Promise<void>;
  prepareRetainedWorkspace(options: PersistentContainerOptions, reserve?: ReserveRetainedCredential): Promise<(() => Promise<void>) | undefined>;
  runningWorkspaceMounts(containerName: string): Promise<string[]>;
  stopRetainedWorkspace(containerName: string): Promise<void>;
  cancelLiveTask(taskId: string, reason: string): Promise<void>;
  checkAuth(options: AuthCheckOptions, events: RunnerEvents, onStart: () => Promise<void>): Promise<number | undefined>;
  supportsProxyTokenFile(reference: string, onUnsupportedImage: () => Promise<unknown>): Promise<boolean>;
};

export function createDockerTaskRuntime(
  runner: Pick<AgentRunner, "executePrompt" | "executePromptInContainer" | "ensurePersistentContainer" |
    "startRetainedCredentialContainer" | "containerLaunch" | "stopPersistentContainer" |
    "cancelTask" | "checkAuth" | "imageId" | "imageLabels">,
  config: Pick<AppConfig, "browserArtifactRoot" | "workspaceRoot" | "port">,
  store: Pick<TaskStore, "getTask">,
  receipts?: RetainedReviewExecutionRecovery,
): DockerTaskRuntime {
  const proxyTokenFileSupport = new Map<string, boolean>();
  return {
    canRecoverRetainedReview: Boolean(receipts),
    async recoverRetainedReview(taskId, runOwner, signal) {
      if (signal.aborted) return "unconfirmed";
      if (!receipts) return "unavailable";
      return receipts.recover(taskId, runOwner, signal).catch(() => "unconfirmed" as const);
    },
    async releaseTerminalReviewReceipt(taskId, originalOwner) {
      await receipts?.releaseTerminal(taskId, originalOwner);
    },
    async prepareRetainedWorkspace(options, reserve) {
      if (reserve && runner.startRetainedCredentialContainer) {
        return runner.startRetainedCredentialContainer(options, reserve);
      }
      await runner.ensurePersistentContainer(options);
    },
    async runningWorkspaceMounts(containerName) {
      const container = await runner.containerLaunch(containerName);
      return container?.running ? container.mountSources ?? [] : [];
    },
    stopRetainedWorkspace: (containerName) => runner.stopPersistentContainer(containerName),
    async cancelLiveTask(taskId, reason) {
      await runner.cancelTask?.(taskId, reason);
    },
    async checkAuth(options, events, onStart) {
      if (typeof runner.checkAuth !== "function") return undefined;
      await onStart();
      return runner.checkAuth(options, events);
    },
    async supportsProxyTokenFile(reference, onUnsupportedImage) {
      if (typeof runner.imageId !== "function" || typeof runner.imageLabels !== "function") return false;
      try {
        // A tag can change without a server restart. Cache only an inspected image's ID.
        const imageId = await runner.imageId(reference);
        if (!imageId) return false;
        const cached = proxyTokenFileSupport.get(imageId);
        if (cached !== undefined) return cached;
        const labels = await runner.imageLabels(reference);
        const supported = labels?.[RUNNER_PROXY_TOKEN_FILE_LABEL] === "1";
        proxyTokenFileSupport.set(imageId, supported);
        if (!supported) await onUnsupportedImage();
        return supported;
      } catch {
        return false;
      }
    },
    async startTask({ task, runOwner, options, events, retained, reserveCredential }) {
      if (retained) return runner.executePromptInContainer({ ...options, ...retained }, events);

      const launchOptions = reserveCredential ? { ...options, reserveDisposableCredential: reserveCredential } : options;
      const generation = task.generation ?? 1;
      const provider = providerResolvedFromTask(task);
      const token = options.env?.CODEX_API_KEY;
      const relay = task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" && options.playwrightBrowser &&
        options.dockerNetwork === "none" && provider?.actual === "custom" && provider.gateway === "codex-apikey" && provider.credentialId && token
        ? await startCodexResponsesRelay({
          root: config.workspaceRoot, port: config.port, credentialId: provider.credentialId, token, signal: options.abortSignal,
          async stillCurrent() {
            if (options.abortSignal?.aborted) return false;
            const current = await store.getTask(task.id);
            return current?.status === "RUNNING" && current.runOwner === runOwner &&
              (current.generation ?? 1) === generation && Date.parse(current.runClaimUntil ?? "") > Date.now();
          },
        }) : undefined;
      try {
        const isolatedOptions = relay ? { ...launchOptions, codexResponsesSocket: relay.socketPath } : launchOptions;
        if (!isolatedOptions.playwrightBrowser?.preview || !config.browserArtifactRoot) {
          return await runner.executePrompt(isolatedOptions, events);
        }
        const preview = await prepareDockerPlaywrightPreview(config.browserArtifactRoot, { taskId: task.id, generation, runOwner });
        try {
          return await runner.executePrompt({
            ...isolatedOptions,
            volumeMounts: [...(isolatedOptions.volumeMounts ?? []), {
              source: preview.dir, destination: dockerPlaywrightPreviewMount, readOnly: false,
            }],
          }, events);
        } finally {
          await preview.close().catch(() => undefined);
        }
      } finally {
        await relay?.close();
      }
    },
  };
}
