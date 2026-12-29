import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, rmdir, writeFile } from "node:fs/promises";
import { serveProjectTools } from "../../../../../docker/substrate-review/project-tool-socket.ts";
import type { ProjectToolRuntime } from "../project-tool-runtime.ts";
import { createConnection } from "node:net";
import path from "node:path";
import type { Task } from "@ci-agent/shared";
import { TaskExecutionUnconfirmedError, type AgentRunner, type AuthCheckOptions, type DockerAgentRunner, type ExecutePromptOptions,
  type PersistentContainerOptions, type RunnerEvents } from "@ci-agent/runner";
import type { RetainedContainerExecution } from "@ci-agent/runner/src/agent-runner.ts";
import { startDockerCodexOAuthEgress } from "@ci-agent/runner/src/docker-codex-oauth-egress.ts";
import type { AppConfig } from "../../config.ts";
import { canTunnelNativeDockerCodexOAuth, dockerPlaywrightPreviewMount, hasIsolatedReviewArtifacts, isDockerVisualTask, prepareDockerPlaywrightPreview } from "../../docker-playwright-preview.ts";
import type { TaskExecutionCleanup } from "../../ports/task-execution-cleanup.ts";
import type { TaskExecutionObservation } from "../../ports/task-execution-observation.ts";
import type { RetainedReviewExecutionRecovery, ReviewExecutionReceiptResult } from "../../ports/task-execution-recovery.ts";
import type { TaskExecutionStart, TaskExecutionStartInput } from "../../ports/task-execution-start.ts";
import type { IssueWorkspacePreparation, MergeRequestWorkspacePreparation } from "../../ports/task-workspace-preparation.ts";
import { providerResolvedFromTask, type CopilotResponsesPath } from "../../provider-config.ts";
import type { TaskStore } from "../../store.ts";
import type { WorkspaceProvider } from "../../workspace.ts";
import { withWorkspaceGitLog } from "../../workspace-git-retry.ts";
import { startCodexResponsesRelay } from "./codex-responses-relay.ts";
import { RUNNER_PROXY_TOKEN_FILE_LABEL } from "../../proxy-token-file.ts";
import { IssuePolicyError } from "../../worker-support/issue-plan.ts";
import { readApprovedIssuePlanMarkdown } from "../../worker-support/issue-plan-text-source.ts";
import { messageFromError } from "../../worker-support/misc.ts";

export const dockerApprovedIssuePlanPath = "/run/ci-agent-approved-issue-plan.md";

type ScopedCopilotResponses = { path: CopilotResponsesPath; token: string };

export function isolatedCodexOAuthIssue(
  config: Pick<AppConfig, "serverEgressProxy">, task: Task, options: Pick<ExecutePromptOptions, "dockerNetwork" | "playwrightBrowser">,
): boolean {
  return task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" && !task.containerId && Boolean(options.playwrightBrowser) &&
    options.dockerNetwork === "none" && canTunnelNativeDockerCodexOAuth(config, task);
}

export function isolatedCodexResponsesBinding(
  task: Task, options: Pick<ExecutePromptOptions, "dockerNetwork" | "playwrightBrowser" | "env">, copilot?: ScopedCopilotResponses,
) {
  const provider = providerResolvedFromTask(task);
  if (task.agent !== "codex" || (task.trigger !== "ISSUE_PLAN_APPROVED_IMPLEMENTATION" && !isDockerVisualTask(task)) ||
      !options.playwrightBrowser || options.dockerNetwork !== "none" || !provider?.credentialId) return;
  if (provider.actual === "copilot" && copilot) {
    return { target: { kind: "copilot" as const, path: copilot.path }, token: copilot.token };
  }
  const token = options.env?.CODEX_API_KEY;
  if (provider.actual === "custom" && provider.gateway && token) {
    return { target: { kind: "api-key" as const, credentialId: provider.credentialId }, token };
  }
}

export interface DockerTaskExecutionStartInput extends TaskExecutionStartInput {
  events: RunnerEvents;
  retained?: RetainedContainerExecution;
  reserveCredential?: ExecutePromptOptions["reserveDisposableCredential"];
  copilotResponses?: ScopedCopilotResponses;
}

type ReserveRetainedCredential = NonNullable<AuthCheckOptions["reserveDisposableCredential"]>;

type DockerTaskRuntime = TaskExecutionStart<DockerTaskExecutionStartInput> & TaskExecutionObservation &
  IssueWorkspacePreparation & MergeRequestWorkspacePreparation &
  TaskExecutionCleanup & {
  inspectMrExecution: NonNullable<AgentRunner["inspectMrExecution"]>;
  readonly canRecoverRetainedReview: boolean;
  recoverRetainedReview(
    taskId: string, runOwner: string, signal: AbortSignal,
  ): Promise<ReviewExecutionReceiptResult | "unavailable" | "unconfirmed">;
  releaseTerminalReviewReceipt(taskId: string, originalOwner?: string): Promise<void>;
  prepareRetainedWorkspace(options: PersistentContainerOptions, reserve?: ReserveRetainedCredential, projectId?: number): Promise<(() => Promise<void>) | undefined>;
  runningWorkspaceMounts(containerName: string): Promise<string[]>;
  stopRetainedWorkspace(containerName: string): Promise<void>;
  cancelLiveTask(taskId: string, reason: string): Promise<void>;
  checkAuth(options: AuthCheckOptions, events: RunnerEvents, onStart: () => Promise<void>): Promise<number | undefined>;
  supportsProxyTokenFile(reference: string, onUnsupportedImage: () => Promise<unknown>): Promise<boolean>;
  requireGeminiReviewImage(reference: string): Promise<void>;
};

export function createDockerTaskRuntime(
  runner: Pick<DockerAgentRunner, "executePrompt"> & Pick<AgentRunner, "executePromptInContainer" | "ensurePersistentContainer" |
    "inspectMrExecution" | "startRetainedCredentialContainer" | "containerLaunch" | "stopPersistentContainer" |
    "cancelTask" | "checkAuth" | "imageId" | "imageLabels">,
  config: Pick<AppConfig, "browserArtifactRoot" | "workspaceRoot" | "port" | "serverEgressProxy">,
  store: Pick<TaskStore, "getIssuePlanArtifact" | "getTask" | "addLog">,
  receipts?: RetainedReviewExecutionRecovery,
  workspaceProvider?: () => (Pick<WorkspaceProvider, "prepareIssue" | "prepareMergeRequest"> &
    Partial<Pick<WorkspaceProvider, "configureLocalGitIdentity" | "getWorkspaceChanges" | "discardIssueWorkspace">>) | undefined,
  tools?: ProjectToolRuntime,
): DockerTaskRuntime {
  const proxyTokenFileSupport = new Map<string, boolean>();
  const destination = "/run/ci-agent-tools";
  async function toolMount(identity: string) {
    const source = path.join(config.workspaceRoot, ".tools-" + createHash("sha256").update(identity).digest("hex").slice(0, 20));
    try {
      await mkdir(source, { recursive: true, mode: 0o711 });
      return { source, destination, readOnly: true };
    } catch {
      // The optional tool channel must not prevent ordinary Runner work.
      return undefined;
    }
  }
  const runtime: DockerTaskRuntime = {
    inspectMrExecution: (identity, retire) => runner.inspectMrExecution?.(identity, retire) ?? Promise.resolve("unknown"),
    canRecoverRetainedReview: Boolean(receipts),
    async observeExecutionFailure({ task, error }) {
      return { status: task.status === "RUNNING" && error instanceof TaskExecutionUnconfirmedError ? "unconfirmed" : "unclassified" };
    },
    async prepareIssueWorkspace({ task, identity }) {
      const provider = workspaceProvider?.();
      if (!provider) throw new Error("WorkspaceProvider is required to prepare issue tasks");
      await store.addLog(task.id, "system", "Preparing issue workspace");
      const workspace = await withWorkspaceGitLog((message) => store.addLog(task.id, "system", message),
        () => provider.prepareIssue(task.project, task.issue, task.id));
      const currentProvider = workspaceProvider?.();
      await currentProvider?.configureLocalGitIdentity?.(workspace.workspacePath, identity);
      return workspace;
    },
    async prepareMergeRequestWorkspace({ task, identity, runOwner }) {
      const provider = workspaceProvider?.();
      if (!provider) throw new Error("WorkspaceProvider is required to prepare merge request tasks");
      const generation = task.generation ?? 1;
      const workspace = await withWorkspaceGitLog((message) => store.addLog(task.id, "system", message),
        () => task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION"
          ? provider.prepareMergeRequest(task.project, task.mergeRequest, generation, identity, { taskId: task.id, runOwner })
          : generation > 1
          ? provider.prepareMergeRequest(task.project, task.mergeRequest, generation)
          : provider.prepareMergeRequest(task.project, task.mergeRequest));
      const currentProvider = workspaceProvider?.();
      await currentProvider?.configureLocalGitIdentity?.(workspace.workspacePath, identity);
      return workspace;
    },
    async observeIssuePlanWorkspace({ workspacePath, preparedHeadSha }) {
      const provider = workspaceProvider?.();
      if (typeof provider?.getWorkspaceChanges === "function") return provider.getWorkspaceChanges(workspacePath, preparedHeadSha);
    },
    async discardIssueWorkspace({ workspacePath }) {
      const provider = workspaceProvider?.();
      if (typeof provider?.discardIssueWorkspace !== "function") {
        throw new IssuePolicyError("issue workspace policy hooks are required");
      }
      try {
        await provider.discardIssueWorkspace(workspacePath);
      } catch (error) {
        throw new IssuePolicyError(`failed to discard issue workspace: ${messageFromError(error)}`);
      }
    },
    async recoverRetainedReview(taskId, runOwner, signal) {
      if (signal.aborted) return "unconfirmed";
      if (!receipts) return "unavailable";
      return receipts.recover(taskId, runOwner, signal).catch(() => "unconfirmed" as const);
    },
    async releaseTerminalReviewReceipt(taskId, originalOwner) {
      await receipts?.releaseTerminal(taskId, originalOwner);
    },
    async prepareRetainedWorkspace(options, reserve, projectId) {
      if (tools && projectId && await tools.configured(projectId)) {
        const mount = await toolMount(options.containerName);
        if (mount) options = { ...options, volumeMounts: [...(options.volumeMounts ?? []), mount],
          managedMountDestinations: [...(options.managedMountDestinations ?? []), destination] };
      }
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
    async requireGeminiReviewImage(reference) {
      // Addon references, including a claimed pilot release, are immutable digest pins.
      const labels = await runner.imageLabels?.(reference).catch(() => undefined);
      if (labels?.["io.dev-agent.agy-review-gateway"] !== "1") {
        throw new Error("Docker AGY 评审需要支持任务网关的新版镜像，请核对已拉取的扩展版本");
      }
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
    async startTask({ task, runOwner, options, events, retained, reserveCredential, copilotResponses }) {
      if (retained) return runner.executePromptInContainer({ ...options, ...retained }, events);

      const launchOptions = reserveCredential ? { ...options, reserveDisposableCredential: reserveCredential } : options;
      const generation = task.generation ?? 1;
      const binding = isolatedCodexResponsesBinding(task, options, copilotResponses);
      if (options.playwrightBrowser && isDockerVisualTask(task) && (!binding || !hasIsolatedReviewArtifacts(task))) {
        throw new Error("Docker Playwright review requires a verified task and scoped Codex Responses transport");
      }
      const nativeOAuth = isolatedCodexOAuthIssue(config, task, options);
      const ownership = { root: config.workspaceRoot, signal: options.abortSignal,
        async stillCurrent() {
          if (options.abortSignal?.aborted) return false;
          const current = await store.getTask(task.id);
          return current?.status === "RUNNING" && current.runOwner === runOwner &&
            (current.generation ?? 1) === generation && Date.parse(current.runClaimUntil ?? "") > Date.now();
        },
      };
      const relay = binding ? await startCodexResponsesRelay({ ...ownership, port: config.port, ...binding }) :
        nativeOAuth ? await startDockerCodexOAuthEgress({
          ...ownership,
          async connect(origin, signal) {
            const socket = createConnection({ host: origin, port: 443 });
            try {
              await once(socket, "connect", { signal });
              return socket;
            } catch (error) {
              socket.destroy();
              throw error;
            }
          },
        }) : undefined;
      try {
        let isolatedOptions: ExecutePromptOptions = launchOptions;
        if (relay) {
          isolatedOptions = {
            ...launchOptions,
            providerTransport: { kind: nativeOAuth ? "codex-oauth-connect" : "codex-responses", socketPath: relay.socketPath },
          };
          if (task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION") {
            const markdown = await readApprovedIssuePlanMarkdown(store, task);
            const source = path.join(path.dirname(relay.socketPath), "approved-issue-plan.md");
            await writeFile(source, markdown, { mode: 0o600, flag: "wx" });
            isolatedOptions.volumeMounts = [...(launchOptions.volumeMounts ?? []), { source, destination: dockerApprovedIssuePlanPath, readOnly: true }];
          }
        }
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
  if (!tools) return runtime;
  return { ...runtime, async startTask(input) {
    const { task, runOwner, options, retained } = input;
    if (!tools.enabled(task.id, runOwner, "docker")) return runtime.startTask(input);
    const mount = await toolMount(retained?.containerName ?? runOwner);
    const name = randomBytes(16).toString("hex") + ".sock";
    const close = mount && await serveProjectTools(path.join(mount.source, name),
      (body, signal) => tools.run(task.id, runOwner, "docker", body, signal)).catch(() => undefined);
    try {
      if (!mount || !close) {
        await store.addLog(task.id, "system", "[project-run] 未验证 项目工具通信不可用。");
        return await runtime.startTask(input);
      }
      return await runtime.startTask({ ...input, options: {
        ...options, env: { ...options.env, CI_AGENT_PROJECT_TOOL_SOCKET: destination + "/" + name },
        ...(!retained && { volumeMounts: [...(options.volumeMounts ?? []), mount] }),
      } });
    } finally {
      await close?.();
      if (mount && !retained) await rmdir(mount.source).catch(() => undefined);
    }
  } };
}
