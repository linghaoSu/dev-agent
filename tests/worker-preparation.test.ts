import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { GitLabReporter } from "../apps/server/src/reporter.ts";
import type { ArtifactService } from "../apps/server/src/artifacts/service.ts";
import { ArtifactError } from "../apps/server/src/artifacts/types.ts";
import { GitLabContextProvider } from "../apps/server/src/gitlab-context.ts";
import { InMemoryStore, type CreateTaskInput } from "../apps/server/src/store.ts";
import { createWorkerPreparationDependencies, type Worker, type WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import type { CodeImpactProvider, InterfaceChangeImpactProvider } from "../apps/server/src/ports/review-context.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import { enforceCredentialId, ownCredentialSetup } from "./helpers/enforce-fixture.ts";
import { WorkspaceProvider } from "../apps/server/src/workspace.ts";
import type { WorkspaceChangeSummary } from "../apps/server/src/workspace-changes.ts";
import { DockerAgentRunner, type ExecutePromptOptions, type RunnerEvents } from "../packages/runner/src/index.ts";
import {
  ensurePersistentContainerWithClient,
  type DockerContainerClient,
  type PersistentContainerOptions,
} from "../packages/runner/src/docker-runner.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { GitLabUserAuthUnavailableError } from "../apps/server/src/http/gitlab-user-auth.ts";
import {
  MANUAL_REVIEW_RERUN_REASON,
  type IssueContextSnapshot,
  type MergeRequestContextSnapshot,
  type SkillSnapshot,
} from "../packages/shared/src/index.ts";

type IsAny<T> = 0 extends (1 & T) ? true : false;
type IsEqual<Actual, Expected> =
  (<T>() => T extends Actual ? 1 : 2) extends (<T>() => T extends Expected ? 1 : 2)
    ? (<T>() => T extends Expected ? 1 : 2) extends (<T>() => T extends Actual ? 1 : 2) ? true : false
    : false;
type IssuePolicyWorkspaceMethods = Pick<
  WorkspaceProvider,
  "isWorkspaceDirty" | "discardIssueWorkspace"
>;
type WorkerWorkspaceProvider = NonNullable<WorkerPreparationDependencies["workspaceProvider"]>;
type WorkerWorkspaceProviderIsNotAny = IsAny<WorkerWorkspaceProvider> extends true ? false : true;
const workerWorkspaceProviderIsNotAny: WorkerWorkspaceProviderIsNotAny = true;
void workerWorkspaceProviderIsNotAny;
type WorkerIssuePolicyWorkspaceMethods = Pick<
  WorkerWorkspaceProvider,
  "isWorkspaceDirty" | "discardIssueWorkspace"
>;
type IsWorkspaceDirtySignature = WorkerWorkspaceProvider["isWorkspaceDirty"];
type DiscardIssueWorkspaceSignature = WorkerWorkspaceProvider["discardIssueWorkspace"];
type IsWorkspaceDirtyIsNotAny = IsAny<IsWorkspaceDirtySignature> extends true ? false : true;
type DiscardIssueWorkspaceIsNotAny = IsAny<DiscardIssueWorkspaceSignature> extends true ? false : true;
const isWorkspaceDirtyIsNotAny: IsWorkspaceDirtyIsNotAny = true;
const discardIssueWorkspaceIsNotAny: DiscardIssueWorkspaceIsNotAny = true;
void isWorkspaceDirtyIsNotAny;
void discardIssueWorkspaceIsNotAny;
type IsWorkspaceDirtyHasExactSignature = IsEqual<
  IsWorkspaceDirtySignature,
  (workspacePath: string, preparedHeadSha: string) => Promise<boolean>
>;
type DiscardIssueWorkspaceHasExactSignature = IsEqual<
  DiscardIssueWorkspaceSignature,
  (workspacePath: string) => Promise<void>
>;
const isWorkspaceDirtyHasExactSignature: IsWorkspaceDirtyHasExactSignature = true;
const discardIssueWorkspaceHasExactSignature: DiscardIssueWorkspaceHasExactSignature = true;
void isWorkspaceDirtyHasExactSignature;
void discardIssueWorkspaceHasExactSignature;

function createWorkspaceChanges(
  entries: string[],
  options: { preparedHeadSha?: string; currentHeadSha?: string } = {},
): WorkspaceChangeSummary {
  const preparedHeadSha = options.preparedHeadSha ?? "issue-sha";
  const currentHeadSha = options.currentHeadSha ?? preparedHeadSha;
  return {
    entries: entries.map((raw) => ({
      raw,
      status: raw.slice(0, 2).trim() || raw.slice(0, 2),
      path: raw.length > 3 ? raw.slice(3) : raw,
    })),
    headChanged: currentHeadSha !== preparedHeadSha,
    preparedHeadSha,
    currentHeadSha,
  };
}

function assertIssuePolicyWorkspaceProvider(
  provider: IssuePolicyWorkspaceMethods & WorkerIssuePolicyWorkspaceMethods,
): void {
  void provider;
}

assertIssuePolicyWorkspaceProvider(new WorkspaceProvider({
  gitlabUrl: "https://gitlab.example",
  gitlabToken: "token",
  workspaceRoot: "/tmp/ci-agent",
  defaultBranch: "main",
}));

describe("worker-owned task preparation", () => {
  /**
   * 启动对账对镜像过期的 retained 容器只记数不重建（staleImagePolicy: "defer"），
   * 镜像升级推迟到这里：该 MR 的下一个任务按默认口径 rm + create，并挂回同一个
   * workspace 宿主目录——工作区不丢。真实的 reuse 规划跑在假 docker client 上。
   */
  it("recreates a retained container whose runner image went stale before the next task, keeping the workspace mount", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const dockerClient = {
      inspectContainer: vi.fn(async () => ({
        // 上一次部署的镜像（tag 是提交 SHA），容器仍在跑。
        image: "runner:previous-deploy",
        state: "running",
        mounts: [{ source: "/tmp/ci-agent/123-mr-45", destination: "/work-123-mr-45" }],
        labels: {},
      })),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async (_options: PersistentContainerOptions) => undefined),
      removeContainer: vi.fn(async () => undefined),
    } satisfies DockerContainerClient;
    const ensured: PersistentContainerOptions[] = [];
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      ensurePersistentContainer: vi.fn(async (options: PersistentContainerOptions) => {
        ensured.push(options);
        return ensurePersistentContainerWithClient(dockerClient, options, { containerMismatchPolicy: "recreate" });
      }),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { workspaceProvider });

    await worker.processTask(task.id);

    // 任务路径从不传 defer：只有启动对账才推迟。
    expect(ensured[0]?.staleImagePolicy).toBeUndefined();
    expect(dockerClient.removeContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(dockerClient.createContainer).toHaveBeenCalledTimes(1);
    expect(dockerClient.createContainer.mock.calls[0]![0]).toMatchObject({
      containerName: "ci-agent-mr-123-45",
      runnerImage: "runner:latest",
      workspaceHostPath: "/tmp/ci-agent/123-mr-45",
      workspaceContainerPath: "/work-123-mr-45",
    });
    expect(runner.executePromptInContainer).toHaveBeenCalledWith(
      expect.objectContaining({ containerName: "ci-agent-mr-123-45" }),
      expect.any(Object),
    );
  });

  it("prepares an MR workspace and retained container before running the agent", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { workspaceProvider });

    await worker.processTask(task.id);

    expect(workspaceProvider.prepareMergeRequest).toHaveBeenCalledWith(task.project, task.mergeRequest);
    expect(runner.ensurePersistentContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: "ci-agent-mr-123-45",
        workspaceHostPath: "/tmp/ci-agent/123-mr-45",
        workspaceContainerPath: "/work-123-mr-45",
        labels: expect.objectContaining({
          "ci-agent.kind": "mr",
          "ci-agent.project-id": "123",
          "ci-agent.merge-request-iid": "45",
          "ci-agent.lifecycle-key": "123:45",
          "ci-agent.lifecycle-generation": "1",
          "ci-agent.workspace-path": "/tmp/ci-agent/123-mr-45",
          "ci-agent.runner-image": "runner:latest",
        }),
      }),
    );
    const completed = await store.getTask(task.id);
    expect(completed?.workspacePath).toBe("/tmp/ci-agent/123-mr-45");
    expect(completed?.headSha).toBe("sha-1");
    expect(completed?.containerId).toBe("ci-agent-mr-123-45");
    expect((await store.getMergeRequestLifecycle(123, 45))?.workspacePath).toBe("/tmp/ci-agent/123-mr-45");
    expect(runner.executePromptInContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: "ci-agent-mr-123-45",
        workspaceHostPath: "/tmp/ci-agent/123-mr-45",
        workspaceContainerPath: "/work-123-mr-45",
      }),
      expect.any(Object),
    );
    expect(runner.checkAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: "ci-agent-mr-123-45",
        workspaceHostPath: "/tmp/ci-agent/123-mr-45",
        workspaceContainerPath: "/work-123-mr-45",
      }),
      expect.any(Object),
    );
  });

  it.each(["unregistered", "not-synced", "missing", "ambiguous"] as const)(
    "warns and continues when Sketch artifact pinning returns %s",
    async (code) => {
      const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-artifact-warning-"));
      try {
        const store = new InMemoryStore();
        const sketchUrl = "https://www.sketch.com/s/123e4567-e89b-12d3-a456-426614174000/a/overview";
        const task = await store.createTask(createReviewInput({
          payload: { object_attributes: { description: sketchUrl } },
        }));
        const workspaceProvider = {
          prepareMergeRequest: vi.fn(async () => ({
            workspacePath: "/tmp/ci-agent/123-mr-45",
            headSha: "sha-1",
          })),
          prepareIssue: vi.fn(),
          ...createNoopIssuePolicyHooks(),
        };
        const ensurePersistentContainer = vi.fn(async () => "ci-agent-mr-123-45");
        const executePromptInContainer = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
        const runner = {
          checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
          ensurePersistentContainer,
          executePromptInContainer,
          executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
        } as unknown as DockerAgentRunner;
        const artifacts = {
          prepareCapabilities: vi.fn(async () => {
            throw new ArtifactError(code, `${code} Sketch source`);
          }),
        } as unknown as ArtifactService;
        const config: AppConfig = {
          ...createConfig(),
          artifactRoot,
        };
        const worker = await createEnforceWorker(store, config, runner, undefined, {
          workspaceProvider,
          artifacts,
        });

        await worker.processTask(task.id);

        const completed = await store.getTask(task.id);
        expect(completed?.status).toBe("COMPLETED");
        expect(completed?.errorMessage).toBeUndefined();
        const messages = (await store.getLogs(task.id)).map((log) => log.message);
        expect(messages).toContain(
          `CI_AGENT_ARTIFACT_PIN_WARNING ${JSON.stringify({
            kind: "artifact-pin",
            code,
            message: `${code} Sketch source`,
          })}`,
        );
        const runnerOptions = executePromptInContainer.mock.calls[0]?.[0] as {
          prompt: string;
          env: Record<string, string>;
        };
        expect(runnerOptions.prompt).toContain(`[artifact-warning:${code}]`);
        expect(runnerOptions.prompt).toContain("Do not claim that you inspected the Sketch file");
        expect(runnerOptions.env.AGENT_CAPABILITIES_FILE).toBeUndefined();
        expect(runnerOptions.env.FE_ARTIFACT_SERVICE_URL).toBeUndefined();
        expect(runnerOptions.env.FE_ARTIFACT_TOKEN).toBeUndefined();
        expect(runnerOptions.env.AGENT_CAPABILITIES_FILE).toBeUndefined();
        expect(ensurePersistentContainer).toHaveBeenCalledWith(expect.objectContaining({
          volumeMounts: expect.arrayContaining([
            expect.objectContaining({
              source: `${artifactRoot}/private-task-caps`,
              destination: "/run/ci-agent/artifact-caps",
            }),
          ]),
        }));
      } finally {
        await rm(artifactRoot, { recursive: true, force: true });
      }
    },
  );

  it("redacts the fresh MR description and runs without artifact pins when the service is disabled", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN",
      payload: {
        object_kind: "pipeline",
        object_attributes: { id: 987, status: "failed" },
        merge_request: { iid: 45, title: "Add feature" },
      },
    }));
    const sketchUrl = "https://www.sketch.com/s/123e4567-e89b-12d3-a456-426614174000/a/overview";
    const redactionFixtureValue = "pipeline-mr-fixture";
    const getMergeRequest = vi.fn(async (_projectId: number | string, mergeRequestIid: number) => ({
      iid: mergeRequestIid,
      title: "Add feature",
      description: `Design: ${sketchUrl}\nVUE_APP_AUTH=${redactionFixtureValue}`,
      state: "opened",
      web_url: "https://gitlab.example/group/project/-/merge_requests/45",
      source_branch: "feature",
      target_branch: "main",
      sha: "sha-1",
    }));
    const contextProvider = new GitLabContextProvider({
      getIssue: vi.fn(async () => { throw new Error("unexpected issue lookup"); }),
      listIssueNotes: vi.fn(async () => []),
      getMergeRequest,
      listMergeRequestNotes: vi.fn(async () => []),
      listMergeRequestDiscussions: vi.fn(async () => []),
    }, { now: () => new Date("2026-08-19T00:00:00.000Z"), integrationParamPrefixes: ["VUE_APP_"] });
    const getMergeRequestContext = vi.spyOn(contextProvider, "getMergeRequestContext");
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const executePromptInContainer = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer,
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      workspaceProvider,
      contextProvider,
    });

    await worker.processTask(task.id);

    expect(getMergeRequestContext).toHaveBeenCalledWith(expect.objectContaining({
      trigger: "MR_FIX_PLAN",
      selector: "mr-auto-fix",
    }));
    expect(getMergeRequest).toHaveBeenCalledWith(123, 45);
    expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    const storedSnapshot = await store.getLatestGitLabContextSnapshotForTask(task.id);
    expect(storedSnapshot && "mergeRequest" in storedSnapshot
      ? storedSnapshot.mergeRequest.description
      : undefined).toContain(sketchUrl);
    expect(JSON.stringify(storedSnapshot)).toContain("VUE_APP_AUTH=[REDACTED]");
    expect(JSON.stringify(storedSnapshot)).not.toContain(redactionFixtureValue);
    const taskLogs = (await store.getLogs(task.id)).map((log) => log.message).join("\n");
    // Sketch links in the description no longer drive pinning, so mentioning one
    // with the service disabled is not a warning-worthy condition.
    expect(taskLogs).not.toContain("CI_AGENT_ARTIFACT_PIN_WARNING");
    const runnerOptions = executePromptInContainer.mock.calls[0]?.[0] as {
      prompt: string;
      env: Record<string, string>;
    };
    expect(runnerOptions.prompt).not.toContain("[artifact-warning:");
    expect(runnerOptions.prompt).not.toContain(redactionFixtureValue);
    expect(taskLogs).not.toContain(redactionFixtureValue);
    expect(runnerOptions.env.AGENT_CAPABILITIES_FILE).toBeUndefined();
  });

  it("continues with the prompt warning when its audit-log write fails", async () => {
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-artifact-warn-"));
    try {
      const store = new InMemoryStore();
      const originalAddLog = store.addLog.bind(store);
      vi.spyOn(store, "addLog").mockImplementation(async (taskId, stream, message) => {
        if (message.startsWith("CI_AGENT_ARTIFACT_PIN_WARNING ")) {
          throw new Error("warning log unavailable");
        }
        return await originalAddLog(taskId, stream, message);
      });
      const task = await store.createTask(createReviewInput({}));
      // A malformed existing snapshot must not be silently repinned: the task
      // still runs, but the agent is told its pins are unavailable.
      const capabilitiesDir = path.join(artifactRoot, "private-task-caps", task.id);
      await mkdir(capabilitiesDir, { recursive: true });
      await writeFile(path.join(capabilitiesDir, "agent-capabilities.json"), "{not-json", "utf8");
      const executePromptInContainer = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
      const runner = {
        checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
        ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
        executePromptInContainer,
        executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      } as unknown as DockerAgentRunner;
      const workspaceProvider = {
        prepareMergeRequest: vi.fn(async () => ({
          workspacePath: "/tmp/ci-agent/123-mr-45",
          headSha: "sha-1",
        })),
        prepareIssue: vi.fn(),
        ...createNoopIssuePolicyHooks(),
      };
      const worker = await createEnforceWorker(
        store,
        { ...createConfig(), artifactRoot },
        runner,
        undefined,
        {
          workspaceProvider,
          artifacts: {
            prepareCapabilities: vi.fn(async () => {
              throw new Error("must not repin a task with an unreadable snapshot");
            }),
          } as unknown as ArtifactService,
        },
      );

      await worker.processTask(task.id);

      expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
      expect(executePromptInContainer).toHaveBeenCalledOnce();
      const runnerOptions = executePromptInContainer.mock.calls[0]?.[0] as { prompt: string };
      expect(runnerOptions.prompt).toContain("[artifact-warning:unavailable]");
    } finally {
      await rm(artifactRoot, { recursive: true, force: true });
    }
  });

  it("rewrites a pre-mount snapshot to mounted paths instead of repinning", async () => {
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-artifact-legacy-"));
    try {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput({}));
      const hash = `sha256:${"b".repeat(64)}`;
      const capabilitiesDir = path.join(artifactRoot, "private-task-caps", task.id);
      await mkdir(capabilitiesDir, { recursive: true });
      // Snapshot written before the blob mount existed: no usable pin.path.
      await writeFile(path.join(capabilitiesDir, "agent-capabilities.json"), JSON.stringify({
        artifact_workspace: {
          version: "1",
          root: "",
          pins: [{
            kind: "design-source",
            format: "sketch",
            sourceId: "design-main",
            pin: { hash, path: "", downloadPath: `/api/artifacts/v1/blobs/sha256-${"b".repeat(64)}` },
            stale: false,
          }],
        },
      }));
      const executePromptInContainer = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
      const runner = {
        checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
        ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
        executePromptInContainer,
        executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      } as unknown as DockerAgentRunner;
      const workspaceProvider = {
        prepareMergeRequest: vi.fn(async () => ({
          workspacePath: "/tmp/ci-agent/123-mr-45",
          headSha: "sha-1",
        })),
        prepareIssue: vi.fn(),
        ...createNoopIssuePolicyHooks(),
      };
      const worker = await createEnforceWorker(
        store,
        { ...createConfig(), artifactRoot },
        runner,
        undefined,
        {
          workspaceProvider,
          artifacts: {
            prepareCapabilities: vi.fn(async () => {
              throw new Error("must not repin a task that already has a snapshot");
            }),
          } as unknown as ArtifactService,
        },
      );

      await worker.processTask(task.id);

      expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
      const rewritten = JSON.parse(
        await readFile(path.join(capabilitiesDir, "agent-capabilities.json"), "utf8"),
      );
      // Digest preserved (immutability), path now points into the read-only mount.
      expect(rewritten.artifact_workspace.pins[0].pin.hash).toBe(hash);
      expect(rewritten.artifact_workspace.pins[0].pin.path).toBe(
        `/run/ci-agent/artifact-blobs/sha256-${"b".repeat(64)}.sketch`,
      );
      const runnerOptions = executePromptInContainer.mock.calls[0]?.[0] as {
        env: Record<string, string>;
      };
      expect(runnerOptions.env.AGENT_CAPABILITIES_FILE).toBe(
        `/run/ci-agent/artifact-caps/${task.id}/agent-capabilities.json`,
      );
    } finally {
      await rm(artifactRoot, { recursive: true, force: true });
    }
  });

  it("warns instead of injecting when a pre-mount snapshot cannot be rewritten", async () => {
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-artifact-nowrite-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "ci-agent-artifact-outside-"));
    try {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput({}));
      const capsRoot = path.join(artifactRoot, "private-task-caps");
      await mkdir(capsRoot, { recursive: true });
      // Point the task's capabilities dir outside ARTIFACT_ROOT. The legacy file
      // still reads back, but writeCapabilitiesFile refuses to write through a
      // directory that escapes its intended root — a deterministic failure that
      // does not depend on the test process UID (a root CI container ignores
      // chmod, but not this check).
      await symlink(outside, path.join(capsRoot, task.id));
      await writeFile(path.join(outside, "agent-capabilities.json"), JSON.stringify({
        artifact_workspace: {
          version: "1",
          root: "",
          pins: [{
            kind: "design-source",
            format: "sketch",
            sourceId: "design-main",
            pin: {
              hash: `sha256:${"c".repeat(64)}`,
              path: "",
              downloadPath: `/api/artifacts/v1/blobs/sha256-${"c".repeat(64)}`,
            },
            stale: false,
          }],
        },
      }));
      const executePromptInContainer = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
      const runner = {
        checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
        ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
        executePromptInContainer,
        executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      } as unknown as DockerAgentRunner;
      const workspaceProvider = {
        prepareMergeRequest: vi.fn(async () => ({
          workspacePath: "/tmp/ci-agent/123-mr-45",
          headSha: "sha-1",
        })),
        prepareIssue: vi.fn(),
        ...createNoopIssuePolicyHooks(),
      };
      const worker = await createEnforceWorker(
        store,
        { ...createConfig(), artifactRoot },
        runner,
        undefined,
        {
          workspaceProvider,
          artifacts: {
            prepareCapabilities: vi.fn(async () => {
              throw new Error("must not repin a task that already has a snapshot");
            }),
          } as unknown as ArtifactService,
        },
      );

      await worker.processTask(task.id);

      expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
      // The stale file is still on disk with its empty pin.path, so it must not
      // be handed to the agent.
      const stale = JSON.parse(
        await readFile(path.join(outside, "agent-capabilities.json"), "utf8"),
      );
      expect(stale.artifact_workspace.pins[0].pin.path).toBe("");
      const runnerOptions = executePromptInContainer.mock.calls[0]?.[0] as {
        prompt: string;
        env: Record<string, string>;
      };
      expect(runnerOptions.env.AGENT_CAPABILITIES_FILE).toBeUndefined();
      expect(runnerOptions.prompt).toContain("[artifact-warning:unavailable]");
      // Assert the upgrade branch specifically, not some other unavailable path.
      const logs = (await store.getLogs(task.id)).map((log) => log.message).join("\n");
      expect(logs).toContain("failed to upgrade existing task capabilities");
    } finally {
      await rm(artifactRoot, { recursive: true, force: true }).catch(() => undefined);
      await rm(outside, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("reuses immutable pins when the reuse audit-log write fails", async () => {
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-artifact-reuse-"));
    try {
      const store = new InMemoryStore();
      const originalAddLog = store.addLog.bind(store);
      vi.spyOn(store, "addLog").mockImplementation(async (taskId, stream, message) => {
        if (message.startsWith("Artifact pins reused (immutable for task):")) {
          throw new Error("reuse log unavailable");
        }
        return await originalAddLog(taskId, stream, message);
      });
      const sketchUrl = "https://www.sketch.com/s/123e4567-e89b-12d3-a456-426614174000/a/overview";
      const task = await store.createTask(createReviewInput({
        payload: { object_attributes: { description: sketchUrl } },
      }));
      const capabilitiesDir = path.join(artifactRoot, "private-task-caps", task.id);
      await mkdir(capabilitiesDir, { recursive: true });
      await writeFile(path.join(capabilitiesDir, "agent-capabilities.json"), JSON.stringify({
        artifact_workspace: {
          version: "1",
          root: "",
          pins: [{
            kind: "design-source",
            format: "sketch",
            sourceId: "design-main",
            pin: {
              hash: `sha256:${"a".repeat(64)}`,
              path: "",
              downloadPath: `/api/artifacts/v1/blobs/sha256-${"a".repeat(64)}`,
            },
            stale: false,
          }],
        },
      }));
      const prepareCapabilities = vi.fn(async () => {
        throw new Error("must not repin an existing task");
      });
      const executePromptInContainer = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
      const runner = {
        checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
        ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
        executePromptInContainer,
        executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      } as unknown as DockerAgentRunner;
      const workspaceProvider = {
        prepareMergeRequest: vi.fn(async () => ({
          workspacePath: "/tmp/ci-agent/123-mr-45",
          headSha: "sha-1",
        })),
        prepareIssue: vi.fn(),
        ...createNoopIssuePolicyHooks(),
      };
      const config: AppConfig = {
        ...createConfig(),
        artifactRoot,
      };
      const worker = await createEnforceWorker(store, config, runner, undefined, {
        workspaceProvider,
        artifacts: { prepareCapabilities } as unknown as ArtifactService,
      });

      await worker.processTask(task.id);

      expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
      expect(prepareCapabilities).not.toHaveBeenCalled();
      const runnerOptions = executePromptInContainer.mock.calls[0]?.[0] as {
        env: Record<string, string>;
      };
      expect(runnerOptions.env.AGENT_CAPABILITIES_FILE).toBe(
        `/run/ci-agent/artifact-caps/${task.id}/agent-capabilities.json`,
      );
      // Design sources come from the read-only mount; runners get no credentials.
      expect(runnerOptions.env.FE_ARTIFACT_TOKEN).toBeUndefined();
    } finally {
      await rm(artifactRoot, { recursive: true, force: true });
    }
  });

  it("warns without repinning when an existing task capability has a malformed nested pin", async () => {
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-artifact-malformed-resume-"));
    try {
      const store = new InMemoryStore();
      const sketchUrl = "https://www.sketch.com/s/123e4567-e89b-12d3-a456-426614174000/a/overview";
      const task = await store.createTask(createReviewInput({
        payload: { object_attributes: { description: sketchUrl } },
      }));
      const capabilitiesDir = path.join(artifactRoot, "private-task-caps", task.id);
      await mkdir(capabilitiesDir, { recursive: true });
      await writeFile(path.join(capabilitiesDir, "agent-capabilities.json"), JSON.stringify({
        artifact_workspace: {
          version: "1",
          root: "",
          pins: [{}],
        },
      }));
      const prepareCapabilities = vi.fn(async () => {
        throw new Error("must not repin a task with an existing malformed snapshot");
      });
      const executePromptInContainer = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
      const runner = {
        checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
        ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
        executePromptInContainer,
        executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      } as unknown as DockerAgentRunner;
      const workspaceProvider = {
        prepareMergeRequest: vi.fn(async () => ({
          workspacePath: "/tmp/ci-agent/123-mr-45",
          headSha: "sha-1",
        })),
        prepareIssue: vi.fn(),
        ...createNoopIssuePolicyHooks(),
      };
      const config: AppConfig = {
        ...createConfig(),
        artifactRoot,
      };
      const worker = await createEnforceWorker(store, config, runner, undefined, {
        workspaceProvider,
        artifacts: { prepareCapabilities } as unknown as ArtifactService,
      });

      await worker.processTask(task.id);

      expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
      expect(prepareCapabilities).not.toHaveBeenCalled();
      const logs = (await store.getLogs(task.id)).map((log) => log.message);
      expect(logs).toContain(
        `CI_AGENT_ARTIFACT_PIN_WARNING ${JSON.stringify({
          kind: "artifact-pin",
          code: "unavailable",
          message: "existing task capabilities are malformed; refusing to repin the task",
        })}`,
      );
      const runnerOptions = executePromptInContainer.mock.calls[0]?.[0] as {
        prompt: string;
        env: Record<string, string>;
      };
      expect(runnerOptions.prompt).toContain("[artifact-warning:unavailable]");
      expect(runnerOptions.env.AGENT_CAPABILITIES_FILE).toBeUndefined();
      expect(runnerOptions.env.FE_ARTIFACT_SERVICE_URL).toBeUndefined();
      expect(runnerOptions.env.FE_ARTIFACT_TOKEN).toBeUndefined();
    } finally {
      await rm(artifactRoot, { recursive: true, force: true });
    }
  });

  it("retries a pending write task when GitLab actor authentication is temporarily unavailable", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({
      trigger: "SLASH_FIX",
      triggerActor: { gitlabUserId: 42, username: "alice" },
    }));
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      enqueueTask,
      userAuth: {
        authenticateUserId: vi.fn(async () => {
          throw new GitLabUserAuthUnavailableError("temporarily unavailable");
        }),
        hasWriteScope: () => true,
      },
    });

    await worker.processTask(task.id);

    await expect(store.getTask(task.id)).resolves.toMatchObject({ status: "PENDING" });
    expect(enqueueTask).toHaveBeenCalledWith(task.id, { delayMs: 30_000 });
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it.each(["merge request", "issue"] as const)(
    "retries a pending %s write task when the OAuth prompt cannot be posted",
    async (kind) => {
      const store = new InMemoryStore();
      const input = kind === "merge request"
        ? createReviewInput({
            trigger: "SLASH_FIX",
            triggerActor: { gitlabUserId: 42, username: "alice" },
          })
        : createIssueInput({
            trigger: "ISSUE_PLANNED_IMPLEMENTATION",
            triggerActor: { gitlabUserId: 42, username: "alice" },
          });
      const task = await store.createTask(input);
      const enqueueTask = vi.fn(async () => undefined);
      const createNote = vi.fn()
        .mockRejectedValueOnce(new Error("GitLab request failed 503: unavailable"))
        .mockResolvedValue(undefined);
      const worker = await createEnforceWorker(
        store,
        createConfig(),
        { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner,
        undefined,
        {
          enqueueTask,
          gitlabClient: kind === "merge request"
            ? { createDraftMergeRequest: vi.fn(), createMergeRequestNote: createNote }
            : { createDraftMergeRequest: vi.fn(), createIssueNote: createNote },
          userAuth: {
            authenticateUserId: vi.fn(async () => undefined),
            hasWriteScope: () => true,
          },
        },
      );

      await worker.processTask(task.id);

      await expect(store.getTask(task.id)).resolves.toMatchObject({
        status: "PENDING",
        awaitingActorOauthUserId: 42,
      });
      expect((await store.getTask(task.id))?.awaitingActorOauthSince).toBeUndefined();
      expect(enqueueTask).toHaveBeenLastCalledWith(task.id, { delayMs: 30_000 });

      await worker.processTask(task.id);

      expect(createNote).toHaveBeenCalledTimes(2);
      expect(enqueueTask).toHaveBeenLastCalledWith(task.id, { delayMs: 15 * 60_000 });
      expect((await store.getTask(task.id))?.awaitingActorOauthSince).toBeDefined();
    },
  );

  it("retries final actor authorization once before running an MR write task", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({
      trigger: "SLASH_FIX",
      triggerActor: { gitlabUserId: 42, username: "alice", email: "alice@example.test" },
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async () => 0),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const authorized = {
      id: 42,
      username: "alice",
      scopes: ["api", "write_repository"],
      accessToken: "actor-token",
    };
    const authenticateUserId = vi.fn()
      .mockResolvedValueOnce(authorized)
      .mockRejectedValueOnce(new GitLabUserAuthUnavailableError("temporarily unavailable"))
      .mockResolvedValueOnce(authorized);
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      workspaceProvider,
      userAuth: {
        authenticateUserId,
        hasWriteScope: (user) => user.scopes.includes("api") && user.scopes.includes("write_repository"),
      },
    });

    try {
      const processing = worker.processTask(task.id);
      await vi.waitFor(() => expect(authenticateUserId).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(30_000);
      await processing;

      expect(authenticateUserId).toHaveBeenCalledTimes(3);
      expect(runner.executePromptInContainer).toHaveBeenCalledTimes(1);
      await expect(store.getTask(task.id)).resolves.toMatchObject({ status: "COMPLETED" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rechecks authorization after registering a wait and proceeds without a lost wakeup", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({
      trigger: "SLASH_FIX",
      triggerActor: { gitlabUserId: 42, username: "alice", email: "alice@example.test" },
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async () => 0),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const authenticateUserId = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue({
        id: 42,
        username: "alice",
        name: "Alice",
        email: "alice@example.test",
        scopes: ["api", "write_repository"],
        accessToken: "actor-token",
      });
    const createMergeRequestNote = vi.fn(async (_request: {
      projectId: number | string;
      mergeRequestIid: number;
      body: string;
    }) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      workspaceProvider,
      gitlabClient: {
        createDraftMergeRequest: vi.fn(),
        createMergeRequestNote,
      },
      userAuth: {
        authenticateUserId,
        hasWriteScope: (user) => user.scopes.includes("api") && user.scopes.includes("write_repository"),
      },
    });

    await worker.processTask(task.id);

    await expect(store.getTask(task.id)).resolves.toMatchObject({
      status: "COMPLETED",
      awaitingActorOauthSince: undefined,
      awaitingActorOauthUserId: undefined,
    });
    expect(authenticateUserId).toHaveBeenCalledTimes(3);
    expect(createMergeRequestNote).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).toHaveBeenCalled();
  });

  it("terminates and comments when final actor authorization disappears before container execution", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({
      trigger: "SLASH_FIX",
      triggerActor: { gitlabUserId: 42, username: "alice", email: "alice@example.test" },
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async () => 0),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const authorized = {
      id: 42,
      username: "alice",
      scopes: ["api", "write_repository"],
      accessToken: "actor-token",
    };
    const authenticateUserId = vi.fn()
      .mockResolvedValueOnce(authorized)
      .mockResolvedValueOnce(undefined);
    const createMergeRequestNote = vi.fn(async (_request: {
      projectId: number | string;
      mergeRequestIid: number;
      body: string;
    }) => undefined);
    const createDraftMergeRequest = vi.fn();
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      workspaceProvider,
      gitlabClient: { createDraftMergeRequest, createMergeRequestNote },
      userAuth: {
        authenticateUserId,
        hasWriteScope: (user) => user.scopes.includes("api") && user.scopes.includes("write_repository"),
      },
    });

    await worker.processTask(task.id);

    await expect(store.getTask(task.id)).resolves.toMatchObject({
      status: "FAILED",
      errorMessage: "Actor OAuth authorization unavailable before write (unauthorized)",
    });
    expect(runner.checkAuth).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(createDraftMergeRequest).not.toHaveBeenCalled();
    expect(createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("本次任务已终止"),
    }));
    const body = createMergeRequestNote.mock.calls[0]?.[0].body;
    expect(body).toContain("/api/auth/gitlab/start?returnTo=");
    expect(body).not.toContain("任务已挂起");
  });

  it("keeps the bot compatibility path when a write task has no attributable actor", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({ trigger: "SLASH_FIX" }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async () => 0),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const authenticateUserId = vi.fn();
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      workspaceProvider,
      userAuth: { authenticateUserId, hasWriteScope: () => true },
    });

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    expect(authenticateUserId).not.toHaveBeenCalled();
    const options = vi.mocked(runner.executePromptInContainer).mock.calls[0]?.[0] as { env?: Record<string, string> };
    expect(options.env?.GITLAB_TOKEN).toBe("token");
  });

  it("prepares an issue workspace and refreshes skills before running the agent", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const skill = createSkill(task.id);
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
      skillResolver: { resolve: vi.fn(async () => ({ packages: [], snapshots: [skill], warnings: [] })) },
    });

    await worker.processTask(task.id);

    expect(workspaceProvider.prepareIssue).toHaveBeenCalledWith(task.project, task.issue, task.id);
    const completed = await store.getTask(task.id);
    expect(completed?.workspacePath).toBe("/tmp/ci-agent/123-issue-7");
    expect(completed?.headSha).toBe("issue-sha");
    expect(await store.getSkills(task.id)).toEqual([skill]);
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.checkAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceHostPath: "/tmp/ci-agent/123-issue-7",
        workspaceContainerPath: "/work-123-issue-7",
      }),
      expect.any(Object),
    );
    expect(runner.executePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceHostPath: "/tmp/ci-agent/123-issue-7",
        workspaceContainerPath: "/work-123-issue-7",
      }),
      expect.any(Object),
    );
    const runOptions = vi.mocked(runner.executePrompt).mock.calls[0]?.[0] as
      | { env?: Record<string, string> }
      | undefined;
    expect(runOptions?.env).toEqual({
      GITLAB_FE_PR_TOKEN: "token",
      GITLAB_FE_PR_TOKEN_NAME: "labmate",
      GITLAB_TOKEN: "token",
      GITLAB_URL: "https://gitlab.example",
      GITLAB_HOST: "gitlab.example",
      GL_HOST: "gitlab.example",
      GLAB_NO_PROMPT: "true",
      GIT_AUTHOR_NAME: "dev-agent-bot",
      GIT_AUTHOR_EMAIL: "dev-agent@users.noreply.github.com",
      GIT_COMMITTER_NAME: "dev-agent-bot",
      GIT_COMMITTER_EMAIL: "dev-agent@users.noreply.github.com",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: ".git/ci-agent-hooks",
      // Enforce exposes only the resolved codex credential's directory.
      CODEX_HOME: "/run/secrets/codex-home",
      CODEGRAPH_TELEMETRY: "0",
      CODEGRAPH_INSTALL_ENABLED: "1",
      CODEGRAPH_INIT_ENABLED: "1",
    });
    expect(workspaceProvider.isWorkspaceDirty).not.toHaveBeenCalled();
    expect(workspaceProvider.discardIssueWorkspace).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7");
  });

  it("fetches and persists issue context before running an issue plan task", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const snapshot = createIssueSnapshot(task.id);
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const contextProvider = {
      getIssueContext: vi.fn(async () => snapshot),
      hasNewerRelevantIssueNote: vi.fn(async () => false),
    };
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
      contextProvider,
    });

    await worker.processTask(task.id);

    expect(contextProvider.getIssueContext).toHaveBeenCalledWith(expect.objectContaining({
      taskId: task.id,
      projectId: 123,
      issueIid: 7,
      trigger: "ISSUE_ASSIGNED_PLAN",
      selector: "issue-plan",
      botUsername: "labmate",
    }));
    await expect(store.getLatestGitLabContextSnapshotForTask(task.id)).resolves.toEqual(snapshot);
    const prompt = vi.mocked(runner.executePrompt).mock.calls[0]?.[0] as { prompt?: string } | undefined;
    expect(prompt?.prompt).toContain("Context snapshot: ctx-worker");
    expect(prompt?.prompt).toContain("Maintainer clarified scope");
  });

  /**
   * The context snapshot is persisted whole as one JSON blob and carries note
   * bodies and the issue description verbatim. A token pasted into a comment —
   * by a human, or echoed by a bot — would otherwise sit in the database for
   * as long as the task is retained, and be replayed into every prompt built
   * from that snapshot.
   *
   * No key-name rule finds it: it arrives as prose, not as `KEY=value`.
   */
  it("scrubs the bot token out of GitLab context before that context is stored", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput({ dedupeSuffix: "redacted-context" }));
    // A realistic PAT, not the harness's 5-character "token": the redactor
    // deliberately ignores values too short to be a real secret, since a
    // 5-character needle would shred ordinary prose.
    const token = "glpat-AbCdEf1234567890xyz";
    const config = { ...createConfig(), gitlabToken: token };
    const snapshot = createIssueSnapshot(task.id);
    const leaky: IssueContextSnapshot = {
      ...snapshot,
      issue: { ...snapshot.issue, description: `Run it with ${token} please.` },
      notes: snapshot.notes.map((note) => ({
        ...note,
        body: `clone https://oauth2:${token}@gitlab.example/g/p.git`,
      })),
    };
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/123-issue-7", headSha: "issue-sha" })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, config, runner, undefined, {
      workspaceProvider,
      contextProvider: {
        getIssueContext: vi.fn(async () => leaky),
        hasNewerRelevantIssueNote: vi.fn(async () => false),
      },
    });

    await worker.processTask(task.id);

    const stored = await store.getLatestGitLabContextSnapshotForTask(task.id) as IssueContextSnapshot;
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(stored.issue.description).toBe("Run it with [REDACTED] please.");
    expect(stored.notes[0]?.body).toBe("clone https://oauth2:[REDACTED]@gitlab.example/g/p.git");
    // The surrounding text must survive — this is context the agent needs.
    expect(stored.notes[0]?.body).toContain("gitlab.example/g/p.git");

    // And the prompt built from it must not carry the token either.
    const prompt = vi.mocked(runner.executePrompt).mock.calls[0]?.[0] as { prompt?: string } | undefined;
    expect(prompt?.prompt).not.toContain(token);
  });

  it("injects previous runner context and falls back when native Codex resume is unavailable", async () => {
    const store = new InMemoryStore();
    const previousTask = await store.createTask(createIssueInput({
      trigger: "ISSUE_ASSIGNED_PLAN",
      dedupeSuffix: "previous-context",
    }));
    await store.updateTask(previousTask.id, {
      status: "FAILED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "previous runner failed",
    });
    await store.addLog(previousTask.id, "system", "previous task log");
    const previousSnapshot = createIssueSnapshot(previousTask.id);
    await store.saveGitLabContextSnapshot(previousSnapshot);
    const task = await store.createTask(createIssueInput({
      trigger: "ISSUE_PLAN_REVISED",
      command: { kind: "plan", action: "revise", feedback: "继续修订" },
      payload: {
        runnerContextReuse: {
          inheritContext: true,
          target: "issue_plan",
          previous: {
            source: "task",
            taskId: previousTask.id,
            taskTrigger: previousTask.trigger,
            taskStatus: "FAILED",
            taskErrorMessage: "previous runner failed",
            contextSnapshotId: previousSnapshot.contextSnapshotId,
            contextFetchedAt: previousSnapshot.contextFetchedAt,
          },
        },
      },
      dedupeSuffix: "revision-context",
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(task.id);

    const prompt = vi.mocked(runner.executePrompt).mock.calls[0]?.[0] as { prompt?: string } | undefined;
    expect(prompt?.prompt).toContain("Runner/agent context reuse:");
    expect(prompt?.prompt).toContain("previous runner failed");
    expect(prompt?.prompt).toContain("Previous GitLab context snapshot:");
    expect(prompt?.prompt).toContain("previous task log");
    expect(prompt?.prompt).toContain("Native resume status:");
    expect(prompt?.prompt).toContain("Fallback: ordinary prompt execution was used.");
    const completed = await store.getTask(task.id);
    expect(completed?.status).toBe("COMPLETED");
    expect(isRecord(completed?.payload) && isRecord(completed.payload["runnerContextReuse"])
      ? completed.payload["runnerContextReuse"]["nativeResume"]
      : undefined).toMatchObject({
        attempted: true,
        succeeded: false,
        fallbackUsed: true,
      });
    expect((await store.getLogs(task.id)).map((log) => log.message).join("\n")).toContain(
      "Native resume failed; fallback used",
    );
  });

  it("executes Codex native resume and rebinds the session for the next revision", async () => {
    // Under enforce the session history lives in the resolved credential's directory.
    const credentialsRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-native-resume-"));
    const codexHome = path.join(credentialsRoot, enforceCredentialId("codex"));
    const store = new InMemoryStore();
    const previousTask = await store.createTask(createIssueInput({
      trigger: "ISSUE_ASSIGNED_PLAN",
      dedupeSuffix: "previous-native-resume",
    }));
    await store.updateTask(previousTask.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
    });
    await writeCodexSession(codexHome, {
      cwd: "/work-123-issue-7",
      sessionId: "session-issue",
      binding: {
        taskId: previousTask.id,
        trigger: previousTask.trigger,
        target: "issue_plan",
        projectId: 123,
        issueIid: 7,
      },
    });
    const task = await store.createTask(createIssueInput({
      trigger: "ISSUE_PLAN_REVISED",
      command: { kind: "plan", action: "revise", feedback: "继续修订" },
      payload: {
        runnerContextReuse: {
          inheritContext: true,
          target: "issue_plan",
          previous: {
            source: "task",
            taskId: previousTask.id,
            taskTrigger: previousTask.trigger,
            taskStatus: "COMPLETED",
          },
        },
      },
      dedupeSuffix: "native-resume",
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, { ...createConfig(), codexHome, credentialsRoot }, runner, reporter, {
      workspaceProvider,
    });

    try {
      await worker.processTask(task.id);

      const runOptions = vi.mocked(runner.executePrompt).mock.calls[0]?.[0] as
        | { continuation?: { kind: "resume" | "fork"; id: string }; prompt?: string }
        | undefined;
      expect(runOptions?.continuation).toEqual({ kind: "resume", id: "session-issue" });
      expect(runOptions?.prompt).not.toContain("Native resume status:");
      const completed = await store.getTask(task.id);
      expect(isRecord(completed?.payload) && isRecord(completed.payload["runnerContextReuse"])
        ? completed.payload["runnerContextReuse"]["nativeResume"]
        : undefined).toMatchObject({
          attempted: true,
          succeeded: true,
          sessionId: "session-issue",
          fallbackUsed: false,
        });
      const logText = (await store.getLogs(task.id)).map((log) => log.message).join("\n");
      expect(logText).toContain("Native Codex resume succeeded: session-issue");
      // The resumed rollout is already codex-tui/cli, so promotion skips it;
      // the model must still be read from the file this run appended to.
      expect(logText).toContain('"type":"session.model"');
      expect(logText).toContain('"model":"gpt-6-astra"');
      const sessionPath = path.join(codexHome, "sessions", "2026", "06", "18", "session-issue.jsonl");
      const [reboundFirstLine] = (await readFile(sessionPath, "utf8")).split("\n");
      expect(JSON.parse(reboundFirstLine ?? "")).toMatchObject({
        payload: {
          ciAgent: {
            sessionId: "session-issue",
            taskId: task.id,
            trigger: "ISSUE_PLAN_REVISED",
            target: "issue_plan",
            projectId: 123,
            issueIid: 7,
          },
        },
      });

      const nextTask = await store.createTask(createIssueInput({
        trigger: "ISSUE_PLAN_REVISED",
        command: { kind: "plan", action: "revise", feedback: "继续第二次修订" },
        payload: {
          runnerContextReuse: {
            inheritContext: true,
            target: "issue_plan",
            previous: {
              source: "task",
              taskId: task.id,
              taskTrigger: task.trigger,
              taskStatus: "COMPLETED",
            },
          },
        },
        dedupeSuffix: "native-resume-second-revision",
      }));

      await worker.processTask(nextTask.id);

      const secondRun = vi.mocked(runner.executePrompt).mock.calls[1]?.[0] as
        | { continuation?: { kind: "resume" | "fork"; id: string }; prompt?: string }
        | undefined;
      expect(secondRun?.continuation).toEqual({ kind: "resume", id: "session-issue" });
      expect(secondRun?.prompt).not.toContain("Fallback: ordinary prompt execution was used.");
      const [reboundSecondLine] = (await readFile(sessionPath, "utf8")).split("\n");
      expect(JSON.parse(reboundSecondLine ?? "")).toMatchObject({
        payload: {
          ciAgent: {
            sessionId: "session-issue",
            taskId: nextTask.id,
            trigger: "ISSUE_PLAN_REVISED",
            target: "issue_plan",
          },
        },
      });
    } finally {
      await rm(credentialsRoot, { recursive: true, force: true });
    }
  });

  /**
   * 换绑凭证（A → B）必须以 fresh exec 重启上下文，且日志要说清楚是凭证维度失效——
   * 否则排障时分不清「换了凭证」与「上下文本来就不存在」。判据不能从本任务的 payload
   * 读：`providerResolved` 的盖印发生在本阶段之后，那样 current 恒空，分支恒不触发。
   */
  it("falls back to a fresh exec with a credential reason after the project is rebound", async () => {
    const credentialsRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-credentials-"));
    const codexHome = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-rebind-"));
    const store = new InMemoryStore();
    for (const id of ["cred-a", "cred-b"]) {
      await store.createCredential({
        id,
        agent: "codex",
        method: "oauth",
        label: id,
        ownerGitlabUserId: 1,
        ownerUsername: "alice",
        storageDir: id,
      });
    }
    const previousTask = await store.createTask(createIssueInput({
      trigger: "ISSUE_ASSIGNED_PLAN",
      dedupeSuffix: "previous-credential-rebind",
    }));
    await store.updateTask(previousTask.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      // 上一次跑完已盖印：失效判定读的就是这里。
      payload: { object_kind: "issue", providerResolved: { actual: "default", credentialId: "cred-a" } },
    });
    await writeCodexSession(path.join(credentialsRoot, "cred-b"), {
      cwd: "/work-123-issue-7",
      sessionId: "session-issue",
      binding: {
        taskId: previousTask.id,
        trigger: previousTask.trigger,
        target: "issue_plan",
        projectId: 123,
        issueIid: 7,
        credentialId: "cred-a",
      },
    });
    const task = await store.createTask(createIssueInput({
      trigger: "ISSUE_PLAN_REVISED",
      command: { kind: "plan", action: "revise", feedback: "换绑后继续" },
      payload: {
        runnerContextReuse: {
          inheritContext: true,
          target: "issue_plan",
          previous: {
            source: "task",
            taskId: previousTask.id,
            taskTrigger: previousTask.trigger,
            taskStatus: "COMPLETED",
          },
        },
      },
      dedupeSuffix: "credential-rebind",
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const config = ownCredentialSetup({
      ...createConfig(),
      codexHome,
      credentialsRoot,
      credentialsRootHost: credentialsRoot,
    }) as AppConfig;
    const worker = await createEnforceWorker(store, config, runner, reporter, {
      workspaceProvider,
      // 项目现在绑的是 B，上一次跑的是 A。
      resolveCredentialAttribution: vi.fn(async () => ({
        credentialId: "cred-b",
        ownerUsername: "alice",
        label: "cred-b",
        source: "project" as const,
      })),
    });

    try {
      await worker.processTask(task.id);

      const runOptions = vi.mocked(runner.executePrompt).mock.calls[0]?.[0] as
        | { continuation?: { kind: "resume" | "fork"; id: string } }
        | undefined;
      expect(runOptions?.continuation).toBeUndefined();
      const logText = (await store.getLogs(task.id)).map((log) => log.message).join("\n");
      const credentialMount = { source: path.join(credentialsRoot, "cred-b"), destination: codexHome };
      expect(runner.checkAuth).toHaveBeenCalledWith(expect.objectContaining({
        env: expect.objectContaining({ RTK_INIT_ENABLED: "0", CODEGRAPH_INSTALL_ENABLED: "0" }),
        volumeMounts: expect.arrayContaining([{ ...credentialMount, readOnly: true }]),
      }), expect.anything());
      expect(runner.executePrompt).toHaveBeenCalledWith(expect.objectContaining({
        volumeMounts: expect.arrayContaining([{ ...credentialMount, readOnly: false }]),
      }), expect.anything());
      expect(logText).toContain("Previous context was produced with a different credential");
    } finally {
      await rm(credentialsRoot, { recursive: true, force: true });
      await rm(codexHome, { recursive: true, force: true });
    }
  });

  it("continues MR native resume across head changes within the same lifecycle generation", async () => {
    // Under enforce the session history lives in the resolved credential's directory.
    const credentialsRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-mr-native-resume-"));
    const codexHome = path.join(credentialsRoot, enforceCredentialId("codex"));
    const store = new InMemoryStore();
    const previousTask = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN",
      headSha: "previous-head",
      generation: 1,
      dedupeSuffix: "previous-mr-native-resume",
    }));
    await store.updateTask(previousTask.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
    });
    await writeCodexSession(codexHome, {
      cwd: "/work-123-mr-45",
      sessionId: "session-mr",
      binding: {
        taskId: previousTask.id,
        trigger: previousTask.trigger,
        target: "mr_fix_plan",
        headSha: "previous-head",
        generation: 1,
        projectId: 123,
        mergeRequestIid: 45,
      },
    });
    const task = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN_REVISED",
      command: { kind: "plan", action: "revise", feedback: "继续修订" },
      headSha: "current-head",
      generation: 1,
      payload: {
        runnerContextReuse: {
          inheritContext: true,
          target: "mr_fix_plan",
          previous: {
            source: "task",
            taskId: previousTask.id,
            taskTrigger: previousTask.trigger,
            taskStatus: "COMPLETED",
            headSha: "previous-head",
            generation: 1,
            projectId: 123,
            mergeRequestIid: 45,
          },
        },
      },
      dedupeSuffix: "mr-native-resume-head-change",
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "current-head",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, { ...createConfig(), codexHome, credentialsRoot }, runner, reporter, {
      workspaceProvider,
    });

    try {
      await worker.processTask(task.id);

      const runOptions = vi.mocked(runner.executePromptInContainer).mock.calls[0]?.[0] as
        | { continuation?: { kind: "resume" | "fork"; id: string }; prompt?: string }
        | undefined;
      expect(runOptions?.continuation).toEqual({ kind: "resume", id: "session-mr" });
      expect(runOptions?.prompt).toContain("Current HEAD has changed since the previous context");
      expect(runOptions?.prompt).toContain("inspect the updated code in the current HEAD yourself");
      const completed = await store.getTask(task.id);
      expect(isRecord(completed?.payload) && isRecord(completed.payload["runnerContextReuse"])
        ? completed.payload["runnerContextReuse"]["nativeResume"]
        : undefined).toMatchObject({
          attempted: true,
          succeeded: true,
          sessionId: "session-mr",
          fallbackUsed: false,
        });
      const sessionPath = path.join(codexHome, "sessions", "2026", "06", "18", "session-mr.jsonl");
      const [reboundFirstLine] = (await readFile(sessionPath, "utf8")).split("\n");
      expect(JSON.parse(reboundFirstLine ?? "")).toMatchObject({
        payload: {
          ciAgent: {
            sessionId: "session-mr",
            taskId: task.id,
            trigger: "MR_FIX_PLAN_REVISED",
            target: "mr_fix_plan",
            headSha: "current-head",
            generation: 1,
            projectId: 123,
            mergeRequestIid: 45,
          },
        },
      });
    } finally {
      await rm(credentialsRoot, { recursive: true, force: true });
    }
  });

  it("falls back when the latest Codex session shares cwd but not the previous task binding", async () => {
    const codexHome = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-native-resume-mismatch-"));
    const store = new InMemoryStore();
    const previousTask = await store.createTask(createIssueInput({
      trigger: "ISSUE_ASSIGNED_PLAN",
      dedupeSuffix: "previous-native-resume-mismatch",
    }));
    await writeCodexSession(codexHome, {
      cwd: "/work-123-issue-7",
      sessionId: "session-wrong-task",
      binding: {
        taskId: "other-task",
        trigger: previousTask.trigger,
        target: "issue_plan",
        projectId: 123,
        issueIid: 7,
      },
    });
    const task = await store.createTask(createIssueInput({
      trigger: "ISSUE_PLAN_REVISED",
      command: { kind: "plan", action: "revise", feedback: "继续修订" },
      payload: {
        runnerContextReuse: {
          inheritContext: true,
          target: "issue_plan",
          previous: {
            source: "task",
            taskId: previousTask.id,
            taskTrigger: previousTask.trigger,
          },
        },
      },
      dedupeSuffix: "native-resume-mismatch",
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, { ...createConfig(), codexHome }, runner, reporter, {
      workspaceProvider,
    });

    try {
      await worker.processTask(task.id);

      const runOptions = vi.mocked(runner.executePrompt).mock.calls[0]?.[0] as
        | { continuation?: { kind: "resume" | "fork"; id: string }; prompt?: string }
        | undefined;
      expect(runOptions?.continuation).toBeUndefined();
      expect(runOptions?.prompt).toContain("Fallback: ordinary prompt execution was used.");
      const completed = await store.getTask(task.id);
      expect(isRecord(completed?.payload) && isRecord(completed.payload["runnerContextReuse"])
        ? completed.payload["runnerContextReuse"]["nativeResume"]
        : undefined).toMatchObject({
          attempted: true,
          succeeded: false,
          fallbackUsed: true,
        });
    } finally {
      await rm(codexHome, { recursive: true, force: true });
    }
  });

  it("falls back to ordinary exec when Codex native resume execution fails", async () => {
    // Under enforce the session history lives in the resolved credential's directory.
    const credentialsRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-native-resume-fails-"));
    const codexHome = path.join(credentialsRoot, enforceCredentialId("codex"));
    const store = new InMemoryStore();
    const previousTask = await store.createTask(createIssueInput({
      trigger: "ISSUE_ASSIGNED_PLAN",
      dedupeSuffix: "previous-native-resume-fails",
    }));
    await writeCodexSession(codexHome, {
      cwd: "/work-123-issue-7",
      sessionId: "session-fails",
      binding: {
        taskId: previousTask.id,
        trigger: previousTask.trigger,
        target: "issue_plan",
        projectId: 123,
        issueIid: 7,
      },
    });
    const task = await store.createTask(createIssueInput({
      trigger: "ISSUE_PLAN_REVISED",
      command: { kind: "plan", action: "revise", feedback: "继续修订" },
      payload: {
        runnerContextReuse: {
          inheritContext: true,
          target: "issue_plan",
          previous: {
            source: "task",
            taskId: previousTask.id,
            taskTrigger: previousTask.trigger,
          },
        },
      },
      dedupeSuffix: "native-resume-fails",
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (options: unknown, _events: RunnerEvents) =>
        (options as { continuation?: { kind: "resume" | "fork"; id: string } }).continuation?.kind === "resume" ? 7 : 0
      ),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, { ...createConfig(), codexHome, credentialsRoot }, runner, reporter, {
      workspaceProvider,
    });

    try {
      await worker.processTask(task.id);

      expect(runner.executePrompt).toHaveBeenCalledTimes(2);
      const firstRun = vi.mocked(runner.executePrompt).mock.calls[0]?.[0] as { continuation?: { kind: "resume" | "fork"; id: string } };
      const secondRun = vi.mocked(runner.executePrompt).mock.calls[1]?.[0] as
        | { continuation?: { kind: "resume" | "fork"; id: string }; prompt?: string }
        | undefined;
      expect(firstRun.continuation).toEqual({ kind: "resume", id: "session-fails" });
      expect(secondRun?.continuation).toBeUndefined();
      expect(secondRun?.prompt).toContain("codex exec resume session-fails exited with code 7");
      const completed = await store.getTask(task.id);
      expect(isRecord(completed?.payload) && isRecord(completed.payload["runnerContextReuse"])
        ? completed.payload["runnerContextReuse"]["nativeResume"]
        : undefined).toMatchObject({
          attempted: true,
          succeeded: false,
          sessionId: "session-fails",
          failedReason: "codex exec resume session-fails exited with code 7",
          fallbackUsed: true,
        });
      // The persisted composition must reflect the fallback prompt that was
      // actually executed (including the "Native resume status" block), not
      // the first, never-executed native-resume prompt.
      const expectedFallbackHash = createHash("sha256").update(secondRun?.prompt ?? "").digest("hex");
      expect(completed?.promptComposition?.promptHash).toBe(expectedFallbackHash);
    } finally {
      await rm(credentialsRoot, { recursive: true, force: true });
    }
  });

  it("does not fail the task when persisting fallback prompt composition fails", async () => {
    // Under enforce the session history lives in the resolved credential's directory.
    const credentialsRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-native-resume-persist-fails-"));
    const codexHome = path.join(credentialsRoot, enforceCredentialId("codex"));
    const store = new InMemoryStore();
    const previousTask = await store.createTask(createIssueInput({
      trigger: "ISSUE_ASSIGNED_PLAN",
      dedupeSuffix: "previous-native-resume-persist-fails",
    }));
    await writeCodexSession(codexHome, {
      cwd: "/work-123-issue-7",
      sessionId: "session-persist-fails",
      binding: {
        taskId: previousTask.id,
        trigger: previousTask.trigger,
        target: "issue_plan",
        projectId: 123,
        issueIid: 7,
      },
    });
    const task = await store.createTask(createIssueInput({
      trigger: "ISSUE_PLAN_REVISED",
      command: { kind: "plan", action: "revise", feedback: "继续修订" },
      payload: {
        runnerContextReuse: {
          inheritContext: true,
          target: "issue_plan",
          previous: {
            source: "task",
            taskId: previousTask.id,
            taskTrigger: previousTask.trigger,
          },
        },
      },
      dedupeSuffix: "native-resume-persist-fails",
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (options: unknown, _events: RunnerEvents) =>
        (options as { continuation?: { kind: "resume" | "fork"; id: string } }).continuation?.kind === "resume" ? 7 : 0
      ),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    let updateTaskCalls = 0;
    const originalUpdateTask = store.updateTask.bind(store);
    store.updateTask = (async (id: string, patch: Parameters<typeof store.updateTask>[1]) => {
      if (isRecord(patch) && "promptComposition" in patch) {
        updateTaskCalls += 1;
        if (updateTaskCalls === 2) {
          throw new Error("simulated promptComposition write failure");
        }
      }
      return originalUpdateTask(id, patch);
    }) as typeof store.updateTask;
    const worker = await createEnforceWorker(store, { ...createConfig(), codexHome, credentialsRoot }, runner, reporter, {
      workspaceProvider,
    });

    try {
      await expect(worker.processTask(task.id)).resolves.toBeUndefined();

      expect(runner.executePrompt).toHaveBeenCalledTimes(2);
      const completed = await store.getTask(task.id);
      expect(completed?.status).toBe("COMPLETED");
      // The promptComposition write failed, so the field should remain
      // whatever it was set to on the first (successful) persist attempt,
      // and the task must still complete rather than fail.
      expect(completed?.promptComposition).toBeDefined();
    } finally {
      await rm(credentialsRoot, { recursive: true, force: true });
    }
  });

  it("fetches and injects MR review context before running an automatic review task", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const snapshot = createMergeRequestSnapshot(task.id);
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const contextProvider = {
      getMergeRequestContext: vi.fn(async () => snapshot),
    };
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
      contextProvider,
    });

    await worker.processTask(task.id);

    expect(contextProvider.getMergeRequestContext).toHaveBeenCalledWith(expect.objectContaining({
      taskId: task.id,
      projectId: 123,
      mergeRequestIid: 45,
      trigger: "MR_ASSIGNED_REVIEW",
      selector: "mr-review",
      botUsername: "labmate",
    }));
    await expect(store.getLatestGitLabContextSnapshotForTask(task.id)).resolves.toEqual(snapshot);
    const prompt = vi.mocked(runner.executePromptInContainer).mock.calls[0]?.[0] as { prompt?: string } | undefined;
    expect(prompt?.prompt).toContain("Context snapshot: ctx-mr-review");
    expect(prompt?.prompt).toContain("Discussion discussion-1 src/app.ts:12 [resolved]");
    expect(prompt?.prompt).toContain("这个问题先不修复");
    expect(prompt?.prompt).toContain("Do not submit a new comment for the same finding");
  });

  it("fails an issue plan task before runner execution when context fetch fails", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
      contextProvider: {
        getIssueContext: vi.fn(async () => {
          throw new Error("GitLab issue context fetch failed");
        }),
        hasNewerRelevantIssueNote: vi.fn(async () => false),
      },
    });

    await worker.processTask(task.id);

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect((await store.getTask(task.id))?.status).toBe("FAILED");
    expect((await store.getTask(task.id))?.errorMessage).toContain("GitLab issue context fetch failed");
    expect(reporter.reportFailure).toHaveBeenCalled();
  });

  it("records stale issue context before reporting an issue plan result", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const snapshot = createIssueSnapshot(task.id);
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
      contextProvider: {
        getIssueContext: vi.fn(async () => snapshot),
        hasNewerRelevantIssueNote: vi.fn(async () => true),
      },
    });

    await worker.processTask(task.id);

    const logs = await store.getLogs(task.id);
    expect(logs.map((log) => log.message)).toContain(
      "Issue context snapshot is stale: newer relevant issue note exists before report",
    );
    expect(reporter.reportSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        errorMessage: expect.stringContaining("Issue context snapshot is stale"),
      }),
      expect.any(Array),
    );
  });

  it("does not publish a plan artifact when issue context is stale", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const snapshot = createIssueSnapshot(task.id);
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, {
      ...createConfig(),
      publicBaseUrl: "https://ci-agent.example",
      plannotatorExecutable: "missing-plannotator",
    }, runner, reporter, {
      workspaceProvider,
      contextProvider: {
        getIssueContext: vi.fn(async () => snapshot),
        hasNewerRelevantIssueNote: vi.fn(async () => true),
      },
    });

    await worker.processTask(task.id);

    const completed = await store.getTask(task.id);
    expect(completed?.status).toBe("COMPLETED");
    expect(completed?.errorMessage).toContain("Issue context snapshot is stale");
    await expect(store.getLatestIssuePlanArtifact(123, 7)).resolves.toBeUndefined();
    expect(reporter.reportSuccess).toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
  });

  it("publishes a plan artifact with Plannotator after clean issue plan tasks", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plannotator-"));
    const plannotatorPath = path.join(tempDir, "plannotator");
    await writeFile(
      plannotatorPath,
      "#!/bin/sh\nprintf '%s\\n' '{\"url\":\"https://plannotator.example/a/clean-plan\"}'\n",
      "utf8",
    );
    await chmod(plannotatorPath, 0o755);

    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, runnerEvents: RunnerEvents) => {
        runnerEvents.onStdout("Use a small rollout and add rollback notes.");
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, {
      ...createConfig(),
      publicBaseUrl: "https://ci-agent.example",
      plannotatorExecutable: plannotatorPath,
      plannotatorArtifactDir: tempDir,
    }, runner, reporter, {
      workspaceProvider,
    });

    try {
      await worker.processTask(task.id);

      const artifact = await store.getLatestIssuePlanArtifact(123, 7);
      expect(artifact).toMatchObject({
        taskId: task.id,
        projectId: 123,
        issueIid: 7,
        approvalStatus: "PENDING",
        plannotatorUrl: "https://plannotator.example/a/clean-plan",
        plannotatorJson: { url: "https://plannotator.example/a/clean-plan" },
      });
      expect(artifact?.planHash).toHaveLength(64);
      expect(artifact?.sourceTokenHash).toHaveLength(64);
      expect(artifact?.publicSourceUrl).toContain("https://ci-agent.example/web/plans/");
      expect(artifact?.sourcePath).toContain(tempDir);
      expect(workspaceProvider.discardIssueWorkspace).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7");
      expect(reporter.reportSuccess).toHaveBeenCalled();
      expect(reporter.reportFailure).not.toHaveBeenCalled();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("publishes a plan artifact when stale unfinished subagent status appears before the final plan", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plannotator-stale-subagent-"));
    const plannotatorPath = path.join(tempDir, "plannotator");
    await writeFile(
      plannotatorPath,
      "#!/bin/sh\nprintf '%s\\n' '{\"url\":\"https://plannotator.example/a/stale-subagent-plan\"}'\n",
      "utf8",
    );
    await chmod(plannotatorPath, 0o755);

    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, runnerEvents: RunnerEvents) => {
        runnerEvents.onStdout(JSON.stringify({
          type: "item.completed",
          item: {
            type: "collab_tool_call",
            tool: "spawn_agent",
            receiver_thread_ids: ["thread-child"],
            status: "completed",
            agents_states: {
              "thread-child": {
                status: "running",
                message: "Collecting references",
              },
            },
          },
        }));
        runnerEvents.onStdout(JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "## Issue Plan: Rollout\n\n### Atomic Tasks\n- PLAN-1: Update rollout.",
          },
        }));
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, {
      ...createConfig(),
      publicBaseUrl: "https://ci-agent.example",
      plannotatorExecutable: plannotatorPath,
      plannotatorArtifactDir: tempDir,
    }, runner, reporter, {
      workspaceProvider,
    });

    try {
      await worker.processTask(task.id);

      const artifact = await store.getLatestIssuePlanArtifact(123, 7);
      expect(artifact).toMatchObject({
        taskId: task.id,
        projectId: 123,
        issueIid: 7,
        approvalStatus: "PENDING",
        plannotatorUrl: "https://plannotator.example/a/stale-subagent-plan",
      });
      const completedTask = await store.getTask(task.id);
      expect(completedTask).toMatchObject({ status: "COMPLETED" });
      expect(completedTask?.errorMessage).toBeUndefined();
      const logs = await store.getLogs(task.id);
      expect(logs.map((log) => log.message).join("\n")).toContain(
        "Plan artifact publication continuing with unfinished subagent warning",
      );
      expect(workspaceProvider.discardIssueWorkspace).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7");
      expect(reporter.reportSuccess).toHaveBeenCalled();
      expect(reporter.reportFailure).not.toHaveBeenCalled();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("publishes issue plan artifacts with a warning when subagents are still unfinished after the final plan", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plannotator-active-subagent-"));
    const plannotatorPath = path.join(tempDir, "plannotator");
    await writeFile(
      plannotatorPath,
      "#!/bin/sh\nprintf '%s\\n' '{\"url\":\"https://plannotator.example/a/active-subagent-plan\"}'\n",
      "utf8",
    );
    await chmod(plannotatorPath, 0o755);

    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, runnerEvents: RunnerEvents) => {
        runnerEvents.onStdout(JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "## Issue Plan: Rollout\n\n### Atomic Tasks\n- PLAN-1: Update rollout.",
          },
        }));
        runnerEvents.onStdout(JSON.stringify({
          type: "item.started",
          item: {
            type: "collab_tool_call",
            tool: "spawn_agent",
            receiver_thread_ids: ["thread-child"],
          },
        }));
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, {
      ...createConfig(),
      publicBaseUrl: "https://ci-agent.example",
      plannotatorExecutable: plannotatorPath,
      plannotatorArtifactDir: tempDir,
    }, runner, reporter, {
      workspaceProvider,
    });

    try {
      await worker.processTask(task.id);

      await expect(store.getLatestIssuePlanArtifact(123, 7)).resolves.toMatchObject({
        taskId: task.id,
        projectId: 123,
        issueIid: 7,
        approvalStatus: "PENDING",
        plannotatorUrl: "https://plannotator.example/a/active-subagent-plan",
      });
      await expect(store.getTask(task.id)).resolves.toMatchObject({
        status: "COMPLETED",
      });
      const logs = await store.getLogs(task.id);
      expect(logs.map((log) => log.message).join("\n")).toContain(
        "Plan artifact publication continuing with unfinished subagent warning",
      );
      expect(workspaceProvider.discardIssueWorkspace).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7");
      expect(reporter.reportSuccess).toHaveBeenCalled();
      expect(reporter.reportFailure).not.toHaveBeenCalled();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("publishes a proxied local Plannotator artifact when local mode is enabled", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plannotator-local-"));
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, runnerEvents: RunnerEvents) => {
        runnerEvents.onStdout("Use a small rollout and add rollback notes.");
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const plannotatorProxy = {
      startAnnotation: vi.fn(async (input: { artifactId: string; sourcePath: string; publicBaseUrl: string }) => ({
        url: `${input.publicBaseUrl}/web/plannotator/${input.artifactId}/`,
        json: {
          url: `${input.publicBaseUrl}/web/plannotator/${input.artifactId}/`,
          mode: "local-proxy",
        },
      })),
    };
    const worker = await createEnforceWorker(store, {
      ...createConfig(),
      publicBaseUrl: "https://ci-agent.example",
      plannotatorExecutable: "plannotator",
      plannotatorArtifactDir: tempDir,
      plannotatorMode: "local",
    }, runner, reporter, {
      workspaceProvider,
      plannotatorProxy: plannotatorProxy as unknown as WorkerPreparationDependencies["plannotatorProxy"],
    });

    try {
      await worker.processTask(task.id);

      const artifact = await store.getLatestIssuePlanArtifact(123, 7);
      expect(artifact?.plannotatorUrl).toMatch(/^https:\/\/ci-agent\.example\/web\/plannotator\/.+\/$/);
      expect(artifact?.plannotatorJson).toMatchObject({ mode: "local-proxy" });
      expect(plannotatorProxy.startAnnotation).toHaveBeenCalledWith(expect.objectContaining({
        executable: "plannotator",
        publicBaseUrl: "https://ci-agent.example",
        sourcePath: expect.stringContaining(tempDir),
      }));
      expect(reporter.reportSuccess).toHaveBeenCalled();
      expect(reporter.reportFailure).not.toHaveBeenCalled();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps issue plan artifacts approvable when Plannotator annotation fails", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plannotator-fallback-"));
    const plannotatorPath = path.join(tempDir, "plannotator");
    await writeFile(
      plannotatorPath,
      "#!/bin/sh\nprintf '%s\\n' 'plannotator failed hard' >&2\nexit 2\n",
      "utf8",
    );
    await chmod(plannotatorPath, 0o755);

    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, runnerEvents: RunnerEvents) => {
        runnerEvents.onStdout("Use a small rollout and add rollback notes.");
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, {
      ...createConfig(),
      publicBaseUrl: "https://ci-agent.example",
      plannotatorExecutable: plannotatorPath,
      plannotatorArtifactDir: tempDir,
    }, runner, reporter, {
      workspaceProvider,
    });

    try {
      await worker.processTask(task.id);

      const artifact = await store.getLatestIssuePlanArtifact(123, 7);
      expect(artifact).toMatchObject({
        taskId: task.id,
        projectId: 123,
        issueIid: 7,
        approvalStatus: "PENDING",
        plannotatorJson: {
          fallback: true,
          reason: "plannotator_annotation_failed",
        },
      });
      expect(artifact?.plannotatorUrl).toBe(artifact?.publicSourceUrl);
      expect(JSON.stringify(artifact?.plannotatorJson)).not.toContain("token=");
      const completed = await store.getTask(task.id);
      expect(completed?.status).toBe("COMPLETED");
      expect(reporter.reportSuccess).toHaveBeenCalled();
      expect(reporter.reportFailure).not.toHaveBeenCalled();
      const logs = (await store.getLogs(task.id)).map((log) => log.message);
      expect(logs.some((message) => message.includes("annotation fallback to source URL"))).toBe(false);
      expect(logs.some((message) =>
        message.includes(`annotation: https://ci-agent.example/web/plannotator/${artifact?.id}/; reason: Plannotator annotate failed`)
      )).toBe(true);
      expect(logs.join("\n")).not.toContain("token=");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("publishes a plan artifact when the freshness check fails", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plannotator-unknown-freshness-"));
    const plannotatorPath = path.join(tempDir, "plannotator");
    await writeFile(
      plannotatorPath,
      "#!/bin/sh\nprintf '%s\\n' '{\"url\":\"https://plannotator.example/a/unknown-freshness-plan\"}'\n",
      "utf8",
    );
    await chmod(plannotatorPath, 0o755);

    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const snapshot = createIssueSnapshot(task.id);
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, {
      ...createConfig(),
      publicBaseUrl: "https://ci-agent.example",
      plannotatorExecutable: plannotatorPath,
      plannotatorArtifactDir: tempDir,
    }, runner, reporter, {
      workspaceProvider,
      contextProvider: {
        getIssueContext: vi.fn(async () => snapshot),
        hasNewerRelevantIssueNote: vi.fn(async () => {
          throw new Error("GitLab request failed 503");
        }),
      },
    });

    try {
      await worker.processTask(task.id);

      const logs = await store.getLogs(task.id);
      expect(logs.map((log) => log.message)).toContain(
        "Issue context freshness is unknown: failed to check for newer relevant issue notes before report: GitLab request failed 503",
      );
      const artifact = await store.getLatestIssuePlanArtifact(123, 7);
      expect(artifact).toMatchObject({
        taskId: task.id,
        projectId: 123,
        issueIid: 7,
        approvalStatus: "PENDING",
        plannotatorUrl: "https://plannotator.example/a/unknown-freshness-plan",
        plannotatorJson: { url: "https://plannotator.example/a/unknown-freshness-plan" },
      });
      expect(artifact?.publicSourceUrl).toContain("https://ci-agent.example/web/plans/");
      expect(reporter.reportSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          errorMessage: expect.stringContaining("Issue context freshness is unknown"),
        }),
        expect.any(Array),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("records stale issue context before retrying an issue plan report", async () => {
    const now = new Date("2026-06-01T01:00:00.000Z");
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const snapshot = createIssueSnapshot(task.id);
    await store.saveGitLabContextSnapshot(snapshot);
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: "2026-06-01T00:30:00.000Z",
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: now.toISOString(),
      lastReportError: "GitLab request failed 503",
    });
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), {} as DockerAgentRunner, reporter, {
      enqueueReportRetry,
      contextProvider: {
        getIssueContext: vi.fn(async () => snapshot),
        hasNewerRelevantIssueNote: vi.fn(async () => true),
      },
    });

    await worker.processReportRetry(task.id, now);

    const logs = await store.getLogs(task.id);
    expect(logs.map((log) => log.message)).toContain(
      "Issue context snapshot is stale: newer relevant issue note exists before report",
    );
    expect(reporter.reportSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        errorMessage: expect.stringContaining("Issue context snapshot is stale"),
      }),
      expect.any(Array),
    );
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("REPORTED");
    expect(updated?.errorMessage).toContain("Issue context snapshot is stale");
  });

  it("completes issue plan tasks and reports workspace changes when the workspace is dirty after execution", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const events: string[] = [];
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => {
        events.push("dirty-check");
        return true;
      }),
      getWorkspaceChanges: vi.fn(async () => {
        events.push("changes-check");
        return createWorkspaceChanges(["?? .codegraph/"]);
      }),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, runnerEvents: RunnerEvents) => {
        events.push("runner");
        runnerEvents.onStdout("issue plan mutated workspace");
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(task.id);

    const completed = await store.getTask(task.id);
    expect(events).toEqual(["runner", "changes-check"]);
    expect(completed?.status).toBe("COMPLETED");
    expect(workspaceProvider.isWorkspaceDirty).not.toHaveBeenCalled();
    expect(workspaceProvider.getWorkspaceChanges).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7", "issue-sha");
    expect(workspaceProvider.discardIssueWorkspace).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7");
    expect(reporter.reportSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ status: "COMPLETED" }),
      expect.arrayContaining([
        expect.objectContaining({ message: "issue plan mutated workspace" }),
        expect.objectContaining({ message: expect.stringContaining("?? .codegraph/") }),
      ]),
    );
  });

  it("completes issue plan tasks and reports workspace changes when the workspace head changes after execution", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async (_workspacePath: string, preparedHeadSha: string) => preparedHeadSha === "issue-sha"),
      getWorkspaceChanges: vi.fn(async () => createWorkspaceChanges([], {
        preparedHeadSha: "issue-sha",
        currentHeadSha: "changed-sha",
      })),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, runnerEvents: RunnerEvents) => {
        runnerEvents.onStdout("issue plan committed workspace mutation");
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(task.id);

    const completed = await store.getTask(task.id);
    expect(workspaceProvider.isWorkspaceDirty).not.toHaveBeenCalled();
    expect(workspaceProvider.getWorkspaceChanges).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7", "issue-sha");
    expect(completed?.status).toBe("COMPLETED");
    expect(workspaceProvider.discardIssueWorkspace).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7");
    expect(reporter.reportSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ status: "COMPLETED" }),
      expect.arrayContaining([
        expect.objectContaining({ message: "issue plan committed workspace mutation" }),
        expect.objectContaining({ message: expect.stringContaining("changed-sha") }),
      ]),
    );
  });

  it("does not require credential scan hooks for issue workspaces", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const events: string[] = [];
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => {
        events.push("dirty-check");
        return false;
      }),
      discardIssueWorkspace: vi.fn(async () => {
        events.push("discard");
      }),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
        events.push("runner");
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        events.push("report");
        return undefined;
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => {
        events.push("failure-report");
      }),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(task.id);

    const completed = await store.getTask(task.id);
    expect(events).toEqual(["runner", "discard", "report"]);
    expect(workspaceProvider.isWorkspaceDirty).not.toHaveBeenCalled();
    expect(completed?.status).toBe("COMPLETED");
    expect(workspaceProvider.discardIssueWorkspace).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7");
    expect(reporter.reportSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ status: "COMPLETED" }),
      expect.any(Array),
    );
    expect(reporter.reportFailure).not.toHaveBeenCalled();
  });

  it("finalizes approved issue implementation with branch push and Draft MR", async () => {
    const store = new InMemoryStore();
    const sourceTask = await store.createTask(createIssueInput());
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-hash",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const task = await store.createTask({
      ...createIssueInput(),
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      command: { kind: "plan", action: "approve" },
      payload: {
        approvedPlan: {
          artifactId: artifact.id,
          planHash: "plan-hash",
          plannotatorUrl: "https://plannotator.example/a/plan",
          publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
          approvalNoteId: "456",
        },
      },
      rerunReason: "plan_approved",
    });
    await store.approveIssuePlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "456",
      approvedByUsername: "alice",
      implementationTaskId: task.id,
    });
    const events: string[] = [];
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      commitAndPushIssueBranch: vi.fn(async (input: {
        branchName: string;
        workspacePath: string;
        message: string;
        body?: string;
      }) => {
        events.push(`push:${input.branchName}:${input.workspacePath}`);
        return {
          branchName: input.branchName,
          headSha: "pushed-sha",
        };
      }),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async (workspacePath: string) => {
        events.push(`discard:${workspacePath}`);
      }),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
        events.push("runner");
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        events.push("report");
        return undefined;
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => {
        events.push("failure-report");
      }),
    } as unknown as GitLabReporter;
    const gitlabClient = {
      createDraftMergeRequest: vi.fn(async () => ({
        iid: 88,
        webUrl: "https://gitlab.example/group/project/-/merge_requests/88",
      })),
    };
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
      gitlabClient,
    });

    await worker.processTask(task.id);

    const branchName = `ci-agent/issue-7-task-${task.id.slice(0, 8)}`;
    expect(events).toEqual([
      "runner",
      `push:${branchName}:/tmp/ci-agent/123-issue-7`,
      "discard:/tmp/ci-agent/123-issue-7",
      "report",
    ]);
    expect(workspaceProvider.isWorkspaceDirty).not.toHaveBeenCalled();
    expect(workspaceProvider.commitAndPushIssueBranch).toHaveBeenCalledWith(expect.objectContaining({
      branchName,
      message: "fix: Plan rollout",
      body: [
        "Refs: #7",
        "Approved plan: plan-hash",
      ].join("\n"),
      workspacePath: "/tmp/ci-agent/123-issue-7",
    }));
    expect(gitlabClient.createDraftMergeRequest).toHaveBeenCalledWith({
      projectId: 123,
      sourceBranch: branchName,
      targetBranch: "main",
      title: "Draft: Plan rollout",
      description: expect.stringContaining("Approved plan: `plan-hash`"),
      removeSourceBranch: true,
    });
    const completedArtifact = await store.getIssuePlanArtifact(artifact.id);
    expect(completedArtifact).toMatchObject({
      approvalStatus: "APPROVED",
      implementationTaskId: task.id,
      draftMergeRequestIid: 88,
      draftMergeRequestWebUrl: "https://gitlab.example/group/project/-/merge_requests/88",
    });
    await expect(store.getTask(task.id)).resolves.toMatchObject({
      status: "COMPLETED",
      reportStatus: "REPORTED",
    });
    expect(reporter.reportFailure).not.toHaveBeenCalled();
  });

  describe("ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED", () => {
    async function runPlannedImplementation(input: {
      config: Partial<AppConfig>;
      getCurrentUser?: () => Promise<{ id?: number; username?: string }>;
      tasks?: number;
    }) {
      const store = new InMemoryStore();
      const workspaceProvider = {
        prepareMergeRequest: vi.fn(),
        prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/123-issue-7", headSha: "issue-sha" })),
        commitAndPushIssueBranch: vi.fn(async (request: { branchName: string }) => ({ branchName: request.branchName, headSha: "pushed-sha" })),
        isWorkspaceDirty: vi.fn(async () => false),
        discardIssueWorkspace: vi.fn(async () => undefined),
      };
      const runner = {
        ensurePersistentContainer: vi.fn(),
        executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
        executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      } as unknown as DockerAgentRunner;
      const reporter = {
        reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
        reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
      } as unknown as GitLabReporter;
      const createDraftMergeRequest = vi.fn(async (_request: { reviewerIds?: number[]; removeSourceBranch?: boolean }) => ({ iid: 89, webUrl: "https://gitlab.example/group/project/-/merge_requests/89" }));
      const gitlabClient = { createDraftMergeRequest, ...(input.getCurrentUser ? { getCurrentUser: vi.fn(input.getCurrentUser) } : {}) };
      const worker = await createEnforceWorker(store, { ...createConfig(), ...input.config },
        runner, reporter, { workspaceProvider, gitlabClient });
      const taskIds: string[] = [];
      for (let index = 0; index < (input.tasks ?? 1); index++) {
        const task = await store.createTask({
          ...createIssueInput(),
          trigger: "ISSUE_PLANNED_IMPLEMENTATION",
          payload: { issueAutomation: { intent: "implementation", labels: ["copilot/planned"], actorUsername: "alice" } },
          rerunReason: "label_planned_implementation",
        });
        await worker.processTask(task.id);
        taskIds.push(task.id);
      }
      const logs = (await Promise.all(taskIds.map((id) => store.getLogs(id)))).flat().map((log) => log.message);
      const statuses = await Promise.all(taskIds.map(async (id) => (await store.getTask(id))?.status));
      return { createDraftMergeRequest, gitlabClient, logs, statuses };
    }

    it("opens the Draft MR with the bot as reviewer, resolving the bot's id once per process", async () => {
      const run = await runPlannedImplementation({ config: { issueImplementationBotReviewerEnabled: true },
        getCurrentUser: async () => ({ id: 42, username: "labmate" }), tasks: 2 });
      expect(run.statuses).toEqual(["COMPLETED", "COMPLETED"]);
      expect(run.createDraftMergeRequest).toHaveBeenCalledTimes(2);
      for (const [request] of run.createDraftMergeRequest.mock.calls) expect(request).toMatchObject({ reviewerIds: [42], removeSourceBranch: true });
      expect((run.gitlabClient as { getCurrentUser?: ReturnType<typeof vi.fn> }).getCurrentUser).toHaveBeenCalledOnce();
    });

    it("keeps the Draft MR request unchanged when the switch is off", async () => {
      const run = await runPlannedImplementation({ config: {}, getCurrentUser: async () => ({ id: 42, username: "labmate" }) });
      expect(run.statuses).toEqual(["COMPLETED"]);
      expect(run.createDraftMergeRequest.mock.calls[0]?.[0]).not.toHaveProperty("reviewerIds");
      expect((run.gitlabClient as { getCurrentUser?: ReturnType<typeof vi.fn> }).getCurrentUser).not.toHaveBeenCalled();
    });

    it.each([
      ["the lookup fails", async () => { throw new Error("synthetic 503"); }, "Draft MR bot reviewer lookup failed: synthetic 503"],
      ["the token is not the bot", async () => ({ id: 7, username: "someone-else" }), "Draft MR will be created without the bot as reviewer"],
      ["no lookup is available", undefined, "Draft MR will be created without the bot as reviewer"],
    ] as const)("still opens the Draft MR, without a reviewer and with a system log, when %s", async (_name, getCurrentUser, log) => {
      const run = await runPlannedImplementation({ config: { issueImplementationBotReviewerEnabled: true }, ...(getCurrentUser ? { getCurrentUser } : {}) });
      expect(run.statuses).toEqual(["COMPLETED"]);
      expect(run.createDraftMergeRequest).toHaveBeenCalledOnce();
      expect(run.createDraftMergeRequest.mock.calls[0]?.[0]).not.toHaveProperty("reviewerIds");
      expect(run.logs.some((message) => message.includes(log))).toBe(true);
    });

    it("does not assign the bot when MR_REVIEW_TRIGGER is assignee, since a reviewer would not start a review", async () => {
      const run = await runPlannedImplementation({ config: { issueImplementationBotReviewerEnabled: true, mergeRequestReviewTrigger: "assignee" },
        getCurrentUser: async () => ({ id: 42, username: "labmate" }) });
      expect(run.statuses).toEqual(["COMPLETED"]);
      expect(run.createDraftMergeRequest.mock.calls[0]?.[0]).not.toHaveProperty("reviewerIds");
      expect((run.gitlabClient as { getCurrentUser?: ReturnType<typeof vi.fn> }).getCurrentUser).not.toHaveBeenCalled();
      expect(run.logs.some((message) => message.includes("MR_REVIEW_TRIGGER is not reviewer"))).toBe(true);
    });
  });

  it("finalizes planned issue implementation without a plan artifact", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createIssueInput(),
      trigger: "ISSUE_PLANNED_IMPLEMENTATION",
      payload: {
        issueAutomation: {
          intent: "implementation",
          labels: ["kind/bug", "copilot/planned"],
          actorUsername: "alice",
        },
      },
      rerunReason: "label_planned_implementation",
    });
    const events: string[] = [];
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      commitAndPushIssueBranch: vi.fn(async (input: {
        branchName: string;
        workspacePath: string;
        message: string;
        body?: string;
      }) => {
        events.push(`push:${input.branchName}:${input.workspacePath}`);
        return {
          branchName: input.branchName,
          headSha: "pushed-sha",
        };
      }),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async (workspacePath: string) => {
        events.push(`discard:${workspacePath}`);
      }),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
        events.push("runner");
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        events.push("report");
        return undefined;
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => {
        events.push("failure-report");
      }),
    } as unknown as GitLabReporter;
    const createDraftMergeRequest = vi.fn(async (_request: { description?: string }) => ({
      iid: 89,
      webUrl: "https://gitlab.example/group/project/-/merge_requests/89",
    }));
    const gitlabClient = {
      createDraftMergeRequest,
    };
    const worker = await createEnforceWorker(store, {
      ...createConfig(),
    }, runner, reporter, {
      workspaceProvider,
      gitlabClient,
    });

    await worker.processTask(task.id);

    const branchName = `ci-agent/issue-7-task-${task.id.slice(0, 8)}`;
    expect(events).toEqual([
      "runner",
      `push:${branchName}:/tmp/ci-agent/123-issue-7`,
      "discard:/tmp/ci-agent/123-issue-7",
      "report",
    ]);
    expect(workspaceProvider.isWorkspaceDirty).not.toHaveBeenCalled();
    expect(workspaceProvider.commitAndPushIssueBranch).toHaveBeenCalledWith(expect.objectContaining({
      branchName,
      message: "fix: Plan rollout",
      body: [
        "Refs: #7",
        "Trigger: copilot/planned label",
      ].join("\n"),
    }));
    const draftRequest = createDraftMergeRequest.mock.calls[0]?.[0];
    expect(gitlabClient.createDraftMergeRequest).toHaveBeenCalledWith({
      projectId: 123,
      sourceBranch: branchName,
      targetBranch: "main",
      title: "Draft: Plan rollout",
      description: expect.stringContaining("Trigger: `copilot/planned` label"),
      removeSourceBranch: true,
    });
    expect(draftRequest?.description).not.toContain("kind/bug");
    await expect(store.getTask(task.id)).resolves.toMatchObject({
      status: "COMPLETED",
      reportStatus: "REPORTED",
    });
    expect(reporter.reportFailure).not.toHaveBeenCalled();
  });

  it.each([
    { name: "continues without rerunning the Agent when retry succeeds", retrySucceeds: true },
    { name: "preserves the workspace when retry is exhausted", retrySucceeds: false },
  ])("$name at the issue write boundary", async ({ retrySucceeds }) => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createIssueInput(),
      trigger: "ISSUE_PLANNED_IMPLEMENTATION",
      triggerActor: { gitlabUserId: 42, username: "alice", email: "alice@example.test" },
    });
    const commitAndPushIssueBranch = vi.fn(async () => ({
      branchName: `ci-agent/issue-7-task-${task.id.slice(0, 8)}`,
      headSha: "pushed-sha",
    }));
    const discardIssueWorkspace = vi.fn(async () => undefined);
    const getWorkspaceChanges = vi.fn(async () => createWorkspaceChanges([" M src/result.ts"]));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      commitAndPushIssueBranch,
      getWorkspaceChanges,
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace,
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const authorized = {
      id: 42,
      username: "alice",
      scopes: ["api", "write_repository"],
      accessToken: "actor-token",
    };
    const finalResult = retrySucceeds
      ? authorized
      : new GitLabUserAuthUnavailableError("temporarily unavailable after retry");
    const authResults = [
      authorized,
      authorized,
      new GitLabUserAuthUnavailableError("temporarily unavailable"),
      finalResult,
    ];
    const authenticateUserId = vi.fn(async () => {
      const result = authResults.shift();
      if (result instanceof Error) throw result;
      return result;
    });
    const createDraftMergeRequest = vi.fn(async () => ({
      iid: 89,
      webUrl: "https://gitlab.example/group/project/-/merge_requests/89",
    }));
    const createIssueNote = vi.fn(async () => undefined);
    const actorFetch = vi.fn(async () => new Response(JSON.stringify({
      iid: 89,
      web_url: "https://gitlab.example/group/project/-/merge_requests/89",
    }), {
      status: 201,
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", actorFetch);
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      workspaceProvider,
      gitlabClient: { createDraftMergeRequest, createIssueNote },
      userAuth: {
        authenticateUserId,
        hasWriteScope: (user) => user.scopes.includes("api") && user.scopes.includes("write_repository"),
      },
    });

    try {
      const processing = worker.processTask(task.id);
      await vi.waitFor(() => expect(authenticateUserId).toHaveBeenCalledTimes(3));
      await vi.advanceTimersByTimeAsync(30_000);
      await processing;

      expect(runner.executePrompt).toHaveBeenCalledTimes(1);
      expect(authenticateUserId).toHaveBeenCalledTimes(4);
      if (retrySucceeds) {
        expect(commitAndPushIssueBranch).toHaveBeenCalledTimes(1);
        // OAuth Git-over-HTTPS must use the literal "oauth2" username; the
        // actor's GitLab username fails on 2FA-enabled accounts (issue #53).
        expect(commitAndPushIssueBranch).toHaveBeenCalledWith(expect.objectContaining({
          auth: { token: "actor-token", username: "oauth2" },
        }));
        expect(actorFetch).toHaveBeenCalledTimes(1);
        expect(discardIssueWorkspace).toHaveBeenCalledTimes(1);
        expect(getWorkspaceChanges).not.toHaveBeenCalled();
        await expect(store.getTask(task.id)).resolves.toMatchObject({ status: "COMPLETED" });
      } else {
        expect(commitAndPushIssueBranch).not.toHaveBeenCalled();
        expect(createDraftMergeRequest).not.toHaveBeenCalled();
        expect(actorFetch).not.toHaveBeenCalled();
        expect(discardIssueWorkspace).not.toHaveBeenCalled();
        expect(getWorkspaceChanges).toHaveBeenCalledTimes(1);
        expect(createIssueNote).toHaveBeenCalledWith(expect.objectContaining({
          body: expect.stringContaining("/tmp/ci-agent/123-issue-7"),
        }));
        await expect(store.getTask(task.id)).resolves.toMatchObject({ status: "FAILED" });
        expect((await store.getLogs(task.id)).map((log) => log.message)).toContain(
          "Issue implementation workspace preserved for manual recovery: /tmp/ci-agent/123-issue-7",
        );
      }
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("does not push when the task is cancelled during the final authorization retry wait", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createIssueInput(),
      trigger: "ISSUE_PLANNED_IMPLEMENTATION",
      triggerActor: { gitlabUserId: 42, username: "alice", email: "alice@example.test" },
    });
    const commitAndPushIssueBranch = vi.fn();
    const discardIssueWorkspace = vi.fn(async () => undefined);
    const getWorkspaceChanges = vi.fn(async () => createWorkspaceChanges([" M src/result.ts"]));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      commitAndPushIssueBranch,
      getWorkspaceChanges,
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace,
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const authorized = {
      id: 42,
      username: "alice",
      scopes: ["api", "write_repository"],
      accessToken: "actor-token",
    };
    const authResults: (typeof authorized | Error)[] = [
      authorized,
      authorized,
      new GitLabUserAuthUnavailableError("temporarily unavailable"),
      authorized,
    ];
    const authenticateUserId = vi.fn(async () => {
      const result = authResults.shift();
      if (result instanceof Error) throw result;
      return result;
    });
    const createDraftMergeRequest = vi.fn();
    const createIssueNote = vi.fn(async () => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      workspaceProvider,
      gitlabClient: { createDraftMergeRequest, createIssueNote },
      userAuth: {
        authenticateUserId,
        hasWriteScope: (user) => user.scopes.includes("api") && user.scopes.includes("write_repository"),
      },
    });

    try {
      const processing = worker.processTask(task.id);
      // Wait until the first write-boundary auth attempt failed and the 30s retry is pending.
      await vi.waitFor(() => expect(authenticateUserId).toHaveBeenCalledTimes(3));
      // The user cancels the task while the retry wait is in progress.
      await store.updateTask(task.id, {
        status: "CANCELLED",
        completedAt: new Date().toISOString(),
        runOwner: undefined,
        runClaimUntil: undefined,
        workerPhase: undefined,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await processing;

      // The retry succeeded, but the cancelled task must not write anything.
      expect(commitAndPushIssueBranch).not.toHaveBeenCalled();
      expect(createDraftMergeRequest).not.toHaveBeenCalled();
      await expect(store.getTask(task.id)).resolves.toMatchObject({ status: "CANCELLED" });
      expect((await store.getLogs(task.id)).map((log) => log.message)).toContain(
        "Issue implementation workspace preserved for manual recovery: /tmp/ci-agent/123-issue-7",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not push or create an issue MR with bot credentials when final actor authorization expires", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createIssueInput(),
      trigger: "ISSUE_PLANNED_IMPLEMENTATION",
      triggerActor: { gitlabUserId: 42, username: "alice", email: "alice@example.test" },
    });
    const commitAndPushIssueBranch = vi.fn();
    const discardIssueWorkspace = vi.fn(async () => undefined);
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      commitAndPushIssueBranch,
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace,
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const authorized = {
      id: 42,
      username: "alice",
      scopes: ["api", "write_repository"],
      accessToken: "actor-token",
    };
    const authenticateUserId = vi.fn()
      .mockResolvedValueOnce(authorized)
      .mockResolvedValueOnce(authorized)
      .mockResolvedValueOnce(undefined);
    const createDraftMergeRequest = vi.fn();
    const createIssueNote = vi.fn(async () => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      workspaceProvider,
      gitlabClient: { createDraftMergeRequest, createIssueNote },
      userAuth: {
        authenticateUserId,
        hasWriteScope: (user) => user.scopes.includes("api") && user.scopes.includes("write_repository"),
      },
    });

    await worker.processTask(task.id);

    await expect(store.getTask(task.id)).resolves.toMatchObject({
      status: "FAILED",
      errorMessage: "Actor OAuth authorization unavailable before write (unauthorized)",
    });
    expect(runner.executePrompt).toHaveBeenCalled();
    expect(commitAndPushIssueBranch).not.toHaveBeenCalled();
    expect(createDraftMergeRequest).not.toHaveBeenCalled();
    expect(createIssueNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("本次任务已终止"),
    }));
    expect(discardIssueWorkspace).not.toHaveBeenCalled();
    expect(createIssueNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("/tmp/ci-agent/123-issue-7"),
    }));
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain(
      "Issue implementation workspace preserved for manual recovery: /tmp/ci-agent/123-issue-7",
    );
  });

  it("fails issue plan tasks closed when discard policy hooks are missing", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider: workspaceProvider as unknown as WorkerPreparationDependencies["workspaceProvider"],
    });

    await worker.processTask(task.id);

    const failed = await store.getTask(task.id);
    expect(workspaceProvider.prepareIssue).toHaveBeenCalledWith(task.project, task.issue, task.id);
    expect(failed?.status).toBe("FAILED_POLICY");
    expect(failed?.errorMessage).toContain("issue workspace policy hooks are required");
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({ status: "FAILED_POLICY" }),
      expect.stringContaining("issue workspace policy hooks are required"),
    );
  });

  it("discards issue workspaces when runner execution fails", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 1),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(task.id);

    const failed = await store.getTask(task.id);
    expect(failed?.status).toBe("FAILED");
    expect(failed?.errorMessage).toContain("Runner exited with code 1");
    expect(workspaceProvider.discardIssueWorkspace).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7");
    expect(reporter.reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({ status: "FAILED" }),
      expect.stringContaining("Runner exited with code 1"),
    );
  });

  it("names the upstream failure even when its JSON frame straddles two stdout chunks", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const frame = '{"type":"result","is_error":true,"result":"API Error: 400 The requested model is not available; token glpat-secret-token-value"}';
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, events: RunnerEvents) => {
        // Reads land on arbitrary byte boundaries; the frame is split mid-string
        // and the trailing newline never arrives before exit.
        events.onStdout(`{"type":"system","subtype":"init"}\n${frame.slice(0, 40)}`);
        events.onStdout(frame.slice(40));
        return 1;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, { ...createConfig(), gitlabToken: "glpat-secret-token-value" }, runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(task.id);

    const failed = await store.getTask(task.id);
    expect(failed?.errorMessage).toContain("Runner exited with code 1: API Error: 400 The requested model is not available");
    expect(failed?.errorMessage).not.toContain("glpat-secret-token-value");
  });

  it("discards failed issue workspaces before scheduling retry when failure reporting is retryable", async () => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const events: string[] = [];
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => {
        events.push("discard");
      }),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
        events.push("runner");
        return 1;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => {
        events.push("report");
        throw new Error("GitLab request failed 503: unavailable");
      }),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
      enqueueReportRetry,
    });

    try {
      await worker.processTask(task.id);

      const failed = await store.getTask(task.id);
      expect(events).toEqual(["runner", "discard", "report"]);
      expect(workspaceProvider.discardIssueWorkspace).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7");
      expect(failed?.status).toBe("FAILED");
      expect(failed?.reportStatus).toBe("RETRY_SCHEDULED");
      expect(failed?.reportAttempts).toBe(0);
      expect(failed?.nextReportAt).toBe(new Date(now.getTime() + 60_000).toISOString());
      expect(failed?.lastReportError).toContain("GitLab request failed 503");
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: "clean completion",
      changes: createWorkspaceChanges([]),
      runnerExitCode: 0,
      expectedStatus: "COMPLETED",
    },
    {
      name: "completion with workspace changes",
      changes: createWorkspaceChanges(["?? .codegraph/"]),
      runnerExitCode: 0,
      expectedStatus: "COMPLETED",
    },
  ] as const)("discards issue workspaces before scheduling retry when $name reporting is retryable", async (retryCase) => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const events: string[] = [];
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => {
        events.push("dirty-check");
        return false;
      }),
      getWorkspaceChanges: vi.fn(async () => {
        events.push("changes-check");
        return retryCase.changes;
      }),
      discardIssueWorkspace: vi.fn(async () => {
        events.push("discard");
      }),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
        events.push("runner");
        return retryCase.runnerExitCode;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        events.push("report");
        throw new Error("GitLab request failed 503: unavailable");
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => {
        events.push("report");
        throw new Error("GitLab request failed 503: unavailable");
      }),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
      enqueueReportRetry,
    });

    try {
      await worker.processTask(task.id);

      const updated = await store.getTask(task.id);
      expect(events).toContain("discard");
      expect(events).toContain("report");
      expect(events.indexOf("discard")).toBeLessThan(events.indexOf("report"));
      expect(events).toContain("runner");
      expect(events).toContain("changes-check");
      expect(events).not.toContain("dirty-check");
      expect(reporter.reportSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ status: retryCase.expectedStatus }),
        expect.any(Array),
      );
      expect(reporter.reportFailure).not.toHaveBeenCalled();
      expect(updated?.status).toBe(retryCase.expectedStatus);
      expect(updated?.reportStatus).toBe("RETRY_SCHEDULED");
      expect(updated?.reportAttempts).toBe(0);
      expect(updated?.nextReportAt).toBe(new Date(now.getTime() + 60_000).toISOString());
      expect(updated?.lastReportError).toContain("GitLab request failed 503");
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not strand issue plan workspace change reports when delayed retry enqueue fails", async () => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new InMemoryStore();
    const task = await store.createTask(createIssueInput());
    const events: string[] = [];
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-issue-7",
        headSha: "issue-sha",
      })),
      isWorkspaceDirty: vi.fn(async () => {
        events.push("dirty-check");
        return true;
      }),
      getWorkspaceChanges: vi.fn(async () => {
        events.push("changes-check");
        return createWorkspaceChanges(["?? .codegraph/"]);
      }),
      discardIssueWorkspace: vi.fn(async () => {
        events.push("discard");
      }),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
        events.push("runner");
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        events.push("report");
        throw new Error("GitLab request failed 503: unavailable");
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => {
      throw new Error("queue unavailable");
    });
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
      enqueueReportRetry,
    });

    try {
      await worker.processTask(task.id);

      const failed = await store.getTask(task.id);
      expect(events).toEqual(["runner", "changes-check", "discard", "report"]);
      expect(runner.executePrompt).toHaveBeenCalled();
      expect(workspaceProvider.isWorkspaceDirty).not.toHaveBeenCalled();
      expect(workspaceProvider.getWorkspaceChanges).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7", "issue-sha");
      expect(workspaceProvider.discardIssueWorkspace).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7");
      expect(failed?.status).toBe("COMPLETED");
      expect(failed?.reportStatus).toBe("FAILED_FINAL");
      expect(failed?.reportAttempts).toBe(0);
      expect(failed?.nextReportAt).toBeUndefined();
      expect(failed?.lastReportError).toContain("queue unavailable");
      expect(reporter.reportSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ status: "COMPLETED" }),
        expect.any(Array),
      );
      expect(reporter.reportFailure).not.toHaveBeenCalled();
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails loudly when MR or issue preparation dependencies are missing", async () => {
    const store = new InMemoryStore();
    const reviewTask = await store.createTask(createReviewInput());
    const issueTask = await store.createTask(createIssueInput());
    const runner = {
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const resolve = vi.fn(async () => ({ packages: [], snapshots: [], warnings: [] }));
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      skillResolver: { resolve },
    });

    await worker.processTask(reviewTask.id);
    await worker.processTask(issueTask.id);

    expect((await store.getTask(reviewTask.id))?.status).toBe("FAILED");
    expect((await store.getTask(reviewTask.id))?.errorMessage).toContain("WorkspaceProvider is required");
    expect((await store.getTask(issueTask.id))?.status).toBe("FAILED");
    expect((await store.getTask(issueTask.id))?.errorMessage).toContain("WorkspaceProvider is required");
    expect(resolve).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it("does not prepare a superseded no-head MR task after a known-head reservation", async () => {
    const store = new InMemoryStore();
    const legacyTask = await store.createTask(createReviewInput({ headSha: undefined }));
    await store.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-known" }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-known",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { workspaceProvider });

    await worker.processTask(legacyTask.id);

    expect((await store.getTask(legacyTask.id))?.status).toBe("SUPERSEDED");
    expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
  });

  it("does not prepare a queued legacy MR task while another legacy review is running", async () => {
    const store = new InMemoryStore();
    const runningTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    await store.updateTask(runningTask.id, {
      status: "RUNNING",
      startedAt: new Date(0).toISOString(),
    });
    const pendingTask = await store.createTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      headSha: "sha-b",
      rerunReason: "head_sha_changed",
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-b",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { workspaceProvider });

    await worker.processTask(pendingTask.id);

    expect((await store.getTask(pendingTask.id))?.status).toBe("SUPERSEDED");
    expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.activeTaskId).toBe(runningTask.id);
    expect(lifecycle?.activeHeadSha).toBe("sha-a");
    expect(lifecycle?.pendingTaskId).not.toBe(pendingTask.id);
    expect(lifecycle?.pendingHeadSha).toBe("sha-b");
  });

  it("hands a queued automatic review's slot to the newer pending head before it runs", async () => {
    const store = new InMemoryStore();
    // A lifecycle recorded before a head change superseded queued reviews at
    // reservation time: a queued sha-a review with sha-b waiting behind it.
    const activeTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    const pendingTask = await store.createTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      headSha: "sha-b",
      rerunReason: "head_sha_changed",
    }));
    await store.upsertMergeRequestLifecycle({
      projectId: activeTask.project.id,
      mergeRequestIid: activeTask.mergeRequest!.iid,
      containerId: "",
      workspacePath: "",
      headSha: "sha-b",
      activeTaskId: activeTask.id,
      activeHeadSha: "sha-a",
      pendingTaskId: pendingTask.id,
      pendingHeadSha: "sha-b",
      status: "OPEN",
    });
    const activeTaskId = activeTask.id;
    const pendingTaskId = pendingTask.id;
    const { worker, workspaceProvider, runner, enqueueTask, reporter } = await createWorkerHarness(store, {
      preparedHeadSha: "sha-a",
    });
    await store.updateTask(activeTaskId, { statusNoteId: "654", statusNoteState: "CREATED" });

    await worker.processTask(activeTaskId);

    // Back-to-back pushes: the queued review on sha-a would only produce a
    // result discarded the moment it finished, so it never starts.
    expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect((await store.getTask(activeTaskId))?.status).toBe("SUPERSEDED");
    expect(enqueueTask).toHaveBeenCalledWith(pendingTaskId);
    await vi.waitFor(() =>
      expect(reporter.reportQueued).toHaveBeenCalledWith(expect.objectContaining({ id: pendingTaskId }))
    );
    await vi.waitFor(async () => {
      expect(await store.getTask(pendingTaskId)).toMatchObject({
        statusNoteId: "765",
        statusNoteState: "CREATED",
      });
    });
    expect((await store.getTask(pendingTaskId))?.status).toBe("PENDING");
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.activeTaskId).toBe(pendingTaskId);
    expect(lifecycle?.pendingTaskId).toBeUndefined();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(reporter.reportSuppressedStatus).toHaveBeenCalledWith(
        expect.objectContaining({ id: activeTaskId, status: "SUPERSEDED", statusNoteId: "654" }),
        expect.objectContaining({ status: "SUPERSEDED", title: "CI Agent 任务已被取代" }),
      )
    );
  });

  it("supersedes a queued no-head MR task behind a pending review", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    const legacyTask = await store.createTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      headSha: undefined,
    }));
    const { worker, workspaceProvider, runner, reporter } = await createWorkerHarness(store);

    await worker.processTask(legacyTask.id);

    expect((await store.getTask(activeTask.id))?.status).toBe("PENDING");
    expect((await store.getTask(legacyTask.id))?.status).toBe("SUPERSEDED");
    expect((await store.getTask(legacyTask.id))?.errorMessage).toBe("Superseded by active merge request review");
    expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
  });

  it("supersedes a queued no-head MR task behind a running review", async () => {
    const store = new InMemoryStore();
    const runningTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    await store.updateTask(runningTask.id, {
      status: "RUNNING",
      startedAt: new Date(0).toISOString(),
    });
    const legacyTask = await store.createTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      headSha: undefined,
    }));
    const { worker, workspaceProvider, runner, reporter } = await createWorkerHarness(store);

    await worker.processTask(legacyTask.id);

    expect((await store.getTask(runningTask.id))?.status).toBe("RUNNING");
    expect((await store.getTask(legacyTask.id))?.status).toBe("SUPERSEDED");
    expect((await store.getTask(legacyTask.id))?.errorMessage).toBe("Superseded by active merge request review");
    expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
  });

  it("cancels an MR task when the prepared head was already reviewed", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      lastReviewedSha: "sha-1",
      status: "OPEN",
    });
    const task = await store.createTask(createReviewInput({ headSha: undefined }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
    expect((await store.getTask(task.id))?.errorMessage).toBe("Head SHA already reviewed");
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
  });

  it("allows a manual UI review rerun for an already reviewed head", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      lastReviewedSha: "sha-1",
      status: "OPEN",
    });
    const task = await store.createTask(createReviewInput({
      trigger: "SLASH_REVIEW",
      command: { kind: "review", scope: "diff" },
      rerunReason: MANUAL_REVIEW_RERUN_REASON,
      headSha: undefined,
      containerId: undefined,
    }));
    const { worker, workspaceProvider, runner, reporter } = await createWorkerHarness(store);

    await worker.processTask(task.id);

    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("COMPLETED");
    expect(updated?.headSha).toBe("sha-1");
    expect(updated?.errorMessage).toBeUndefined();
    expect(workspaceProvider.prepareMergeRequest).toHaveBeenCalledWith(task.project, task.mergeRequest);
    expect(runner.ensurePersistentContainer).toHaveBeenCalled();
    expect(runner.executePromptInContainer).toHaveBeenCalled();
    expect(reporter.reportSuccess).toHaveBeenCalled();
  });

  it("allows a review follow-up task to handle suggestions on an already reviewed head", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      lastReviewedSha: "sha-1",
      status: "OPEN",
    });
    const task = await store.createTask(createReviewInput({
      trigger: "MR_REVIEW_FOLLOWUP",
      payload: {
        reviewFollowup: {
          discussionId: "discussion-1",
          noteId: "987",
          noteBody: "请处理这个边界情况。",
          authorUsername: "alice",
        },
      },
      headSha: "sha-1",
      containerId: undefined,
    }));
    const { worker, workspaceProvider, runner, reporter } = await createWorkerHarness(store);

    await worker.processTask(task.id);

    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("COMPLETED");
    expect(updated?.headSha).toBe("sha-1");
    expect(updated?.errorMessage).toBeUndefined();
    expect(workspaceProvider.prepareMergeRequest).toHaveBeenCalledWith(task.project, task.mergeRequest);
    expect(runner.ensurePersistentContainer).toHaveBeenCalled();
    expect(runner.executePromptInContainer).toHaveBeenCalled();
    expect(reporter.reportSuccess).toHaveBeenCalled();
  });

  it("allows a slash fix task to handle an already reviewed head", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      lastReviewedSha: "sha-1",
      status: "OPEN",
    });
    const task = await store.createTask(createReviewInput({
      trigger: "SLASH_FIX",
      command: { kind: "fix", instruction: "Implement the requested change." },
      headSha: undefined,
      containerId: undefined,
    }));
    const { worker, workspaceProvider, runner, reporter } = await createWorkerHarness(store);

    await worker.processTask(task.id);

    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("COMPLETED");
    expect(updated?.headSha).toBe("sha-1");
    expect(updated?.errorMessage).toBeUndefined();
    expect(workspaceProvider.prepareMergeRequest).toHaveBeenCalledWith(task.project, task.mergeRequest);
    expect(runner.ensurePersistentContainer).toHaveBeenCalled();
    expect(runner.executePromptInContainer).toHaveBeenCalled();
    expect(reporter.reportSuccess).toHaveBeenCalled();
  });

  /**
   * Stage 4: the worker records the resolver's package snapshots, and the
   * prompt routes to the slot-bound skill through them. The resolver itself
   * (bindings, pinning, dependency closure) is covered by skill-resolver tests.
   */
  function followupTaskInput(): CreateTaskInput {
    return createReviewInput({
      trigger: "MR_REVIEW_FOLLOWUP",
      payload: {
        reviewFollowup: {
          discussionId: "discussion-1",
          noteId: "987",
          noteBody: "请处理这个边界情况。",
          authorUsername: "alice",
        },
      },
      containerId: undefined,
    });
  }

  function followupHarness(skillResolver?: WorkerPreparationDependencies["skillResolver"]) {
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/123-mr-45", headSha: "sha-1" })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    return { workspaceProvider, runner, reporter, skillResolver };
  }

  it("records the resolver's package skills and routes the prompt to the slot-bound skill", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(followupTaskInput());
    const packageSkill: SkillSnapshot = {
      id: "pkg-skill-1",
      taskId: task.id,
      name: "tools:fixer",
      source: "package",
      role: "fix",
      packageName: "tools",
      packageSha: "a".repeat(40),
      filePath: `/run/ci-agent/skill-store/tools/${"a".repeat(40)}/skills/fixer/SKILL.md`,
      contentHash: "h",
      content: "---\nname: fixer\nci-agent-capabilities: [fix-result-contract]\n---\n# Fixer",
      createdAt: new Date(0).toISOString(),
    };
    const resolve = vi.fn(async () => ({
      packages: [{ name: "tools", sha: "a".repeat(40), hostPath: "/store/tools/a", containerPath: "/run/ci-agent/skill-store/tools/a" }],
      snapshots: [packageSkill],
      roleSkill: undefined,
      warnings: ["按需技能 x:y：技能包不存在或已删除"],
    }));
    const { workspaceProvider, runner, reporter } = followupHarness();
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { workspaceProvider, skillResolver: { resolve } });

    await worker.processTask(task.id);

    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({
      taskId: task.id,
      trigger: "MR_REVIEW_FOLLOWUP",
      projectId: task.project.id,
      projectPath: task.project.pathWithNamespace,
    }));
    expect(await store.getSkills(task.id)).toEqual([packageSkill]);
    const prompt = (vi.mocked(runner.executePromptInContainer).mock.calls[0]?.[0] as { prompt: string }).prompt;
    expect(prompt).toContain("Routed skill: use `/fixer`");
    expect(prompt).toContain(packageSkill.filePath!);
    expect(prompt).not.toContain("Fix methodology:");
    const completed = await store.getTask(task.id);
    expect(completed?.promptComposition?.routedSkill).toMatchObject({ role: "fix", skill: "tools:fixer", outcome: "used" });
    expect(completed?.feSkillsProbe).toBeUndefined();
    const logs = (await store.getLogs(task.id)).map((log) => log.message);
    expect(logs).toContain("Skill packages: tools@aaaaaaaaaaaa");
    expect(logs).toContain("Skill warning: 按需技能 x:y：技能包不存在或已删除");
    expect(reporter.reportSuccess).toHaveBeenCalled();
  });

  it("routes the prompt to a slot text methodology the resolver found (D17)", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(followupTaskInput());
    const text = "Fix the root cause, not the symptom.\n- Keep the diff minimal.";
    const resolve = vi.fn(async () => ({
      packages: [],
      snapshots: [],
      roleText: { role: "fix", text, scopeKind: "group" as const, scopeRef: "fe" },
      warnings: [],
    }));
    const { workspaceProvider, runner, reporter } = followupHarness();
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { workspaceProvider, skillResolver: { resolve } });

    await worker.processTask(task.id);

    const prompt = (vi.mocked(runner.executePromptInContainer).mock.calls[0]?.[0] as { prompt: string }).prompt;
    expect(prompt).toContain(`by the maintainers of group \`fe\`. Follow it in place of the generic methodology;`);
    expect(prompt).toContain(text);
    expect(prompt).not.toContain("Fix methodology:");
    expect(prompt).not.toContain("Routed skill:");
    const completed = await store.getTask(task.id);
    expect(completed?.promptComposition?.routedSkill).toEqual({ role: "fix", kind: "text", skill: "text:group:fe", outcome: "used" });
    const logs = (await store.getLogs(task.id)).map((log) => log.message);
    expect(logs).toContain("Skill packages: none; fix slot → text methodology (group)");
  });

  it("runs with the generic methodology when skill resolution fails", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(followupTaskInput());
    const { workspaceProvider, runner, reporter } = followupHarness();
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
      skillResolver: { resolve: vi.fn(async () => { throw new Error("store down"); }) },
    });

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    expect(await store.getSkills(task.id)).toEqual([]);
    const prompt = (vi.mocked(runner.executePromptInContainer).mock.calls[0]?.[0] as { prompt: string }).prompt;
    expect(prompt).toContain("Fix methodology:");
    expect((await store.getLogs(task.id)).map((log) => log.message))
      .toContain("Skill resolution failed; continuing without skills: store down");
  });

  it("mounts the whole skill store read-only into the runner", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(followupTaskInput());
    const { workspaceProvider, runner, reporter } = followupHarness();
    const worker = await createEnforceWorker(store, { ...createConfig(), skillStoreRoot: "/opt/fe-agent/skill-store" }, runner, reporter, { workspaceProvider });

    await worker.processTask(task.id);

    const call = vi.mocked(runner.ensurePersistentContainer).mock.calls[0]?.[0] as {
      volumeMounts: Array<{ source: string; destination: string }>;
      managedMountDestinations: string[];
    };
    expect(call.volumeMounts).toContainEqual({ source: "/opt/fe-agent/skill-store", destination: "/run/ci-agent/skill-store" });
    expect(call.managedMountDestinations).toContain("/run/ci-agent/skill-store");
  });

  it("runs a review follow-up fix task without a skill registry", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({
      trigger: "MR_REVIEW_FOLLOWUP",
      payload: {
        reviewFollowup: {
          discussionId: "discussion-1",
          noteId: "987",
          noteBody: "请处理这个边界情况。",
          authorUsername: "alice",
        },
      },
      containerId: undefined,
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { workspaceProvider });

    await worker.processTask(task.id);

    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("COMPLETED");
    expect(updated?.errorMessage).toBeUndefined();
    expect(await store.getSkills(task.id)).toEqual([]);
    expect(runner.ensurePersistentContainer).toHaveBeenCalled();
    expect(runner.executePromptInContainer).toHaveBeenCalled();
    expect(reporter.reportSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, trigger: "MR_REVIEW_FOLLOWUP" }),
      expect.any(Array),
    );
    expect(reporter.reportFailure).not.toHaveBeenCalled();
  });

  it("completes and reports a review follow-up without owning the latest-head review lifecycle", async () => {
    const store = new InMemoryStore();
    const activeReview = await store.createTask(createReviewInput({ headSha: "sha-1" }));
    await store.updateTask(activeReview.id, {
      status: "RUNNING",
      startedAt: new Date(10_000).toISOString(),
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      lastReviewedSha: "sha-1",
      activeTaskId: activeReview.id,
      activeHeadSha: "sha-1",
      status: "OPEN",
    });
    const followup = await store.createTask(createReviewInput({
      trigger: "MR_REVIEW_FOLLOWUP",
      payload: {
        reviewFollowup: {
          discussionId: "discussion-1",
          noteId: "987",
          noteBody: "请处理这个边界情况。",
          authorUsername: "alice",
        },
      },
      headSha: "sha-1",
      containerId: undefined,
    }));
    const { worker, runner, reporter } = await createWorkerHarness(store);

    await worker.processTask(followup.id);

    const updated = await store.getTask(followup.id);
    expect(updated?.status).toBe("COMPLETED");
    expect(updated?.reportStatus).toBe("REPORTED");
    expect((await store.getMergeRequestLifecycle(123, 45))?.activeTaskId).toBe(activeReview.id);
    expect(runner.executePromptInContainer).toHaveBeenCalled();
    expect(reporter.reportSuccess).toHaveBeenCalled();
  });

  it("reports a review follow-up after the task advances the MR head", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-before-followup",
      lastReviewedSha: "sha-before-followup",
      status: "OPEN",
    });
    const followup = await store.createTask(createReviewInput({
      trigger: "MR_REVIEW_FOLLOWUP",
      payload: {
        reviewFollowup: {
          discussionId: "discussion-1",
          noteId: "987",
          noteBody: "请处理这个边界情况。",
          authorUsername: "alice",
        },
      },
      headSha: undefined,
      containerId: undefined,
    }));
    const { worker, runner, reporter } = await createWorkerHarness(store, { preparedHeadSha: "sha-before-followup" });
    runner.executePromptInContainer.mockImplementationOnce(async () => {
      await store.upsertMergeRequestLifecycle({
        projectId: 123,
        mergeRequestIid: 45,
        containerId: "ci-agent-mr-123-45",
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-after-followup",
        lastReviewedSha: "sha-before-followup",
        status: "OPEN",
      });
      return 0;
    });

    await worker.processTask(followup.id);

    const updated = await store.getTask(followup.id);
    expect(updated?.status).toBe("COMPLETED");
    expect(updated?.reportStatus).toBe("REPORTED");
    expect((await store.getMergeRequestLifecycle(123, 45))?.headSha).toBe("sha-after-followup");
    expect(reporter.reportSuccess).toHaveBeenCalled();
  });

  it("does not rerun an expired recovered MR claim from an older lifecycle generation", async () => {
    const store = new InMemoryStore();
    const first = await store.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reassign",
      lifecycleEventTime: new Date(10_000).toISOString(),
    }));
    await store.claimProcessTask({
      taskId: first.task?.id ?? "",
      runOwner: "worker-old",
      claimUntil: new Date(30_000).toISOString(),
      workerPhase: "EXECUTING",
      now: new Date(20_000).toISOString(),
    });
    await store.closeMergeRequestLifecycle(123, 45, { eventTime: new Date(40_000).toISOString() });
    const second = await store.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reassign",
      lifecycleEventTime: new Date(50_000).toISOString(),
    }));
    const browserRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-recovered-browser-"));
    const videoDir = path.join(browserRoot, ".videos");
    const sessionDir = path.join(browserRoot, first.task?.id ?? "", "sessions", "session-1");
    await mkdir(path.join(sessionDir, "videos"), { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
    }));
    await writeFile(path.join(sessionDir, "videos", "session.mp4"), "video");
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const { worker, workspaceProvider, runner, reporter } = await createWorkerHarness(store, {
      config: {
        browserArtifactRoot: browserRoot,
        seleniumRemoteUrl: "http://selenium:4444/wd/hub",
        seleniumVideoDir: videoDir,
      },
    });

    try {
      await worker.processTask(first.task?.id ?? "");

      expect((await store.getTask(first.task?.id ?? ""))?.status).toBe("SUPERSEDED");
      expect((await store.getTask(first.task?.id ?? ""))?.errorMessage).toBe(
        "Superseded by newer merge request lifecycle generation",
      );
      expect((await store.getTask(second.task?.id ?? ""))?.status).toBe("PENDING");
      expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
      expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
      expect(runner.executePromptInContainer).not.toHaveBeenCalled();
      expect(reporter.reportSuccess).not.toHaveBeenCalled();
      expect(reporter.reportFailure).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
      await expect(readFile(path.join(sessionDir, "session.json"), "utf8")).resolves.toBe("");
    } finally {
      vi.unstubAllGlobals();
      await rm(browserRoot, { recursive: true, force: true });
    }
  });

  it("does not promote a pending head over an unconfirmed retained Docker execution", async () => {
    const store = new InMemoryStore();
    const workspacePath = "/tmp/retained-fixture";
    const active = await store.createTask(createReviewInput({ generation: 1, headSha: "sha-a", workspacePath }));
    const pending = await store.createTask(createReviewInput({ generation: 1, trigger: "MR_UPDATED_REVIEW", headSha: "sha-b" }));
    await store.upsertMergeRequestLifecycle({
      projectId: active.project.id, mergeRequestIid: active.mergeRequest!.iid, generation: 1,
      containerId: active.containerId!, workspacePath, headSha: "sha-b", status: "OPEN",
      activeTaskId: active.id, activeHeadSha: "sha-a", pendingTaskId: pending.id, pendingHeadSha: "sha-b",
    });
    await store.updateTask(active.id, {
      status: "RUNNING", runOwner: "expired", runClaimUntil: new Date(0).toISOString(), workerPhase: "EXECUTING",
    });
    const { worker, workspaceProvider, runner, enqueueTask } = await createWorkerHarness(store);

    await worker.processTask(active.id);

    expect(await store.getTask(active.id)).toMatchObject({ status: "RUNNING", workerPhase: "EXECUTING", workspacePath });
    expect(await store.getMergeRequestLifecycle(active.project.id, active.mergeRequest!.iid))
      .toMatchObject({ activeTaskId: active.id, pendingTaskId: pending.id });
    expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(enqueueTask).not.toHaveBeenCalled();
  });

  it("resumes an expired recovered null-generation MR claim from the current lifecycle generation", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({
      generation: undefined,
      headSha: "sha-current",
      containerId: undefined,
      workspacePath: undefined,
    }));
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      generationStartedAt: new Date(Date.now() - 1_000).toISOString(),
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/123-mr-45-g2",
      headSha: "sha-current",
      activeTaskId: task.id,
      activeHeadSha: "sha-current",
      status: "OPEN",
    });
    await store.updateTask(task.id, {
      status: "RUNNING",
      startedAt: new Date(10_000).toISOString(),
      runOwner: "worker-old",
      runClaimUntil: new Date(20_000).toISOString(),
      workerPhase: "EXECUTING",
    });
    const { worker, workspaceProvider, runner } = await createWorkerHarness(store, { preparedHeadSha: "sha-current" });

    await worker.processTask(task.id);

    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("COMPLETED");
    expect(updated?.generation).toBe(2);
    expect(workspaceProvider.prepareMergeRequest).toHaveBeenCalledWith(task.project, task.mergeRequest, 2);
    expect(runner.executePromptInContainer).toHaveBeenCalled();
  });

  it("supersedes a legacy null-generation automatic MR task before reservation can rewrite a reopened lifecycle", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      generation: undefined,
      headSha: "sha-old",
      containerId: undefined,
      workspacePath: undefined,
    }));
    await store.updateTask(task.id, { statusNoteId: "321", statusNoteState: "CREATED" });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      generationStartedAt: new Date(Date.now() + 1_000).toISOString(),
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/123-mr-45-g2",
      headSha: "sha-new",
      status: "OPEN",
    });
    const { worker, workspaceProvider, runner, reporter, enqueueTask } = await createWorkerHarness(store, { preparedHeadSha: "sha-old" });

    await worker.processTask(task.id);

    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("SUPERSEDED");
    expect(updated?.generation).toBe(1);
    expect(updated?.errorMessage).toBe("Superseded by newer merge request lifecycle generation");
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.generation).toBe(2);
    expect(lifecycle?.headSha).toBe("sha-new");
    expect(lifecycle?.activeTaskId).toBeUndefined();
    expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(reporter.reportSuppressedStatus).toHaveBeenCalledWith(
        expect.objectContaining({ id: task.id, status: "SUPERSEDED", statusNoteId: "321" }),
        expect.objectContaining({ status: "SUPERSEDED", title: "CI Agent 任务已被取代" }),
      )
    );
    expect(enqueueTask).not.toHaveBeenCalled();
  });

  it("passes the observed lifecycle generation into latest-head reservation to fence concurrent reopen races", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      generation: undefined,
      headSha: "sha-old",
      containerId: undefined,
      workspacePath: undefined,
    }));
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 1,
      generationStartedAt: new Date(Date.now() - 1_000).toISOString(),
      containerId: "ci-agent-mr-123-45-g1",
      workspacePath: "/tmp/ci-agent/123-mr-45-g1",
      headSha: "sha-old",
      status: "OPEN",
    });
    const reserveMergeRequestReviewTask = store.reserveMergeRequestReviewTask.bind(store);
    const reserveSpy = vi.spyOn(store, "reserveMergeRequestReviewTask").mockImplementation(async (input) => {
      await store.upsertMergeRequestLifecycle({
        projectId: 123,
        mergeRequestIid: 45,
        generation: 2,
        generationStartedAt: new Date(Date.now() + 1_000).toISOString(),
        containerId: "ci-agent-mr-123-45-g2",
        workspacePath: "/tmp/ci-agent/123-mr-45-g2",
        headSha: "sha-new",
        status: "OPEN",
      });
      return reserveMergeRequestReviewTask(input);
    });
    const { worker, workspaceProvider, runner, enqueueTask } = await createWorkerHarness(store, { preparedHeadSha: "sha-old" });

    await worker.processTask(task.id);

    expect(reserveSpy).toHaveBeenCalledWith(expect.objectContaining({ generation: 1 }));
    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("SUPERSEDED");
    expect(updated?.generation).toBe(1);
    expect(updated?.errorMessage).toBe("Superseded by newer merge request lifecycle generation");
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.generation).toBe(2);
    expect(lifecycle?.headSha).toBe("sha-new");
    expect(lifecycle?.activeTaskId).toBeUndefined();
    expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(enqueueTask).not.toHaveBeenCalled();
  });

  it("cancels a stale manual MR task from an older lifecycle generation before preparation", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({
      trigger: "SLASH_REVIEW",
      command: { kind: "review", scope: "full" },
      generation: 1,
      headSha: "sha-old",
      containerId: undefined,
    }));
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      generationStartedAt: new Date(30_000).toISOString(),
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/123-mr-45-g2",
      headSha: "sha-g2",
      status: "OPEN",
    });
    const { worker, workspaceProvider, runner, reporter } = await createWorkerHarness(store);

    await worker.processTask(task.id);

    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("CANCELLED");
    expect(updated?.errorMessage).toBe("Merge request lifecycle generation changed");
    expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.generation).toBe(2);
    expect(lifecycle?.containerId).toBe("ci-agent-mr-123-45-g2");
    expect(lifecycle?.workspacePath).toBe("/tmp/ci-agent/123-mr-45-g2");
  });

  it("does not let an expired MR worker finalize or report after another owner reclaims it", async () => {
    const store = new InMemoryStore();
    const reservation = await store.reserveMergeRequestReviewTask(createReviewInput({
      lifecycleEventTime: new Date(10_000).toISOString(),
    }));
    const taskId = reservation.enqueueTaskId ?? "";
    let releaseRunner: ((exitCode: number) => void) | undefined;
    let markRunnerStarted: (() => void) | undefined;
    const runnerStarted = new Promise<void>((resolve) => {
      markRunnerStarted = resolve;
    });
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
        markRunnerStarted?.();
        return new Promise<number>((resolve) => {
          releaseRunner = resolve;
        });
      }),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    const processing = worker.processTask(taskId);
    await runnerStarted;
    const oldOwner = (await store.getTask(taskId))?.runOwner;
    expect(oldOwner).toBeDefined();
    await store.updateTask(taskId, { runClaimUntil: new Date(20_000).toISOString() });
    const reclaimed = await store.claimProcessTask({
      taskId,
      runOwner: "worker-b",
      claimUntil: new Date(220_000).toISOString(),
      workerPhase: "EXECUTING",
      now: new Date(100_000).toISOString(),
    });

    expect(reclaimed?.runOwner).toBe("worker-b");
    releaseRunner?.(0);
    await processing;

    const updated = await store.getTask(taskId);
    expect(updated?.status).toBe("RUNNING");
    expect(updated?.runOwner).toBe("worker-b");
    expect(updated?.completedAt).toBeUndefined();
    expect(updated?.reportStatus).toBeUndefined();
    expect(updated?.reportableGeneration).toBeUndefined();
    expect(updated?.reportDecisionAt).toBeUndefined();
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.activeTaskId).toBe(taskId);
    expect(lifecycle?.activeHeadSha).toBe("sha-1");
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
  });

  it("uses generation-scoped workspace and container names after reassignment", async () => {
    const store = new InMemoryStore();
    const first = await store.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reassign",
      lifecycleEventTime: new Date(10_000).toISOString(),
    }));
    await store.updateTask(first.task?.id ?? "", {
      status: "RUNNING",
      startedAt: new Date(20_000).toISOString(),
    });
    await store.finalizeMergeRequestReviewTask({
      taskId: first.task?.id ?? "",
      status: "COMPLETED",
      completedAt: new Date(30_000).toISOString(),
    });
    await store.closeMergeRequestLifecycle(123, 45, { eventTime: new Date(40_000).toISOString() });
    const second = await store.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reassign",
      lifecycleEventTime: new Date(50_000).toISOString(),
    }));
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45-g2",
        headSha: "sha-reassign",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45-g2"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(second.task?.id ?? "");

    expect(workspaceProvider.prepareMergeRequest).toHaveBeenCalledWith(
      expect.objectContaining({ id: 123 }),
      expect.objectContaining({ iid: 45 }),
      2,
    );
    expect(runner.ensurePersistentContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: "ci-agent-mr-123-45-g2",
        workspaceHostPath: "/tmp/ci-agent/123-mr-45-g2",
        labels: expect.objectContaining({
          "ci-agent.lifecycle-generation": "2",
          "ci-agent.workspace-path": "/tmp/ci-agent/123-mr-45-g2",
        }),
      }),
    );
    const completed = await store.getTask(second.task?.id ?? "");
    expect(completed?.containerId).toBe("ci-agent-mr-123-45-g2");
    expect(completed?.workspacePath).toBe("/tmp/ci-agent/123-mr-45-g2");
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.generation).toBe(2);
    expect(lifecycle?.containerId).toBe("ci-agent-mr-123-45-g2");
    expect(lifecycle?.workspacePath).toBe("/tmp/ci-agent/123-mr-45-g2");
  });

  it("does not prepare an MR workspace when the lifecycle is already closed", async () => {
    const store = new InMemoryStore();
    await store.closeMergeRequestLifecycle(123, 45);
    const task = await store.createTask(createReviewInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
    expect((await store.getTask(task.id))?.errorMessage).toBe("Merge request lifecycle is closed");
    expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
  });

  it("does not reopen or run an MR lifecycle that closes during container setup", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => {
        await store.closeMergeRequestLifecycle(123, 45);
        return "ci-agent-mr-123-45";
      }),
      stopPersistentContainer: vi.fn(async () => undefined),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
    expect((await store.getTask(task.id))?.errorMessage).toBe("Merge request lifecycle is closed");
    expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("CLOSED");
    expect(runner.stopPersistentContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
  });

  it("cancels instead of failing when an MR lifecycle closes during runner execution", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      stopPersistentContainer: vi.fn(async () => undefined),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
        await store.closeMergeRequestLifecycle(123, 45);
        return 1;
      }),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
    expect((await store.getTask(task.id))?.errorMessage).toBe("Merge request lifecycle is closed");
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
  });

  it.each([true, false])("settles the Docker workspace fence after agent cancellation when stop confirmed = %s", async (confirmed) => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const release = vi.fn(async () => undefined);
    const close = vi.fn(async () => { if (!confirmed) throw new Error("Exact retained Docker shutdown is unconfirmed"); });
    const startRetainedCredentialContainer = vi.fn(async () => close);
    const executePromptInContainer = vi.fn(async ({ abortSignal }: ExecutePromptOptions) => {
      if (!abortSignal) throw new Error("Expected a cancellable Docker run");
      const abort = once(abortSignal, "abort", { signal: AbortSignal.timeout(3_000) });
      expect(await store.updateTaskIfStatus(task.id, "RUNNING", { status: "CANCELLED" })).toBeDefined();
      await abort;
      return 143;
    });
    const runner = { startRetainedCredentialContainer, executePromptInContainer } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      ownDockerMrWorkspace: async () => release,
      ownDockerDisposableCredential: async () => { throw new Error("The runner fixture owns retained credential teardown"); },
      workspaceProvider: {
        prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/123-mr-45", headSha: "sha-1" })),
        prepareIssue: vi.fn(), ...createNoopIssuePolicyHooks(),
      },
    });

    await worker.processTask(task.id);

    expect(executePromptInContainer).toHaveBeenCalledOnce();
    expect(startRetainedCredentialContainer).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
  });

  it.each(["lost stream", "still running", "confirmed exit"] as const)(
    "releases an ordinary retained Docker workspace only after exact Engine exit (%s)", async scenario => {
      const containerId = "a".repeat(64);
      const imageId = `sha256:${"b".repeat(64)}`;
      const execId = "c".repeat(64);
      let command: readonly string[] = [];
      let dispatched = false;
      const runAttachedOutput = vi.fn(async () => {
        dispatched = true;
        if (scenario === "lost stream") throw new Error("Fixture Engine output disconnected");
      });
      const inspectExec = vi.fn(async () => ({ ID: execId, ContainerID: containerId,
        ProcessConfig: { entrypoint: command[0]!, arguments: command.slice(1) },
        Running: dispatched && scenario !== "confirmed exit", ExitCode: 23 }));
      const publishReceipt = vi.fn();
      const runner = new DockerAgentRunner(undefined, {
        async inspectContainer() { return { Id: containerId, Image: imageId, State: { Running: true } }; },
        async createAttachedExec(_id, argv) { command = argv; return execId; },
        inspectExec, runAttachedOutput,
      }, publishReceipt);
      vi.spyOn(runner, "containerLaunch").mockResolvedValue({ image: "runner:latest", imageId, containerId, running: true });
      vi.spyOn(runner, "ensurePersistentContainer").mockResolvedValue("ci-agent-mr-123-45");
      vi.spyOn(runner, "checkAuth").mockResolvedValue(0);
      const store = new InMemoryStore();
      const record = vi.spyOn(store, "recordDockerRetainedExecution");
      const task = await store.createTask(createReviewInput({ agent: "claude" }));
      const release = vi.fn(async () => undefined);
      const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
        ownDockerMrWorkspace: async () => release,
        workspaceProvider: {
          prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/123-mr-45", headSha: "sha-1" })),
          prepareIssue: vi.fn(), ...createNoopIssuePolicyHooks(),
        },
      });

      await worker.processTask(task.id);

      expect(runAttachedOutput).toHaveBeenCalledOnce();
      expect(inspectExec).toHaveBeenCalledTimes(scenario === "lost stream" ? 1 : 2);
      expect(record).toHaveBeenCalledOnce();
      expect(record.mock.calls[0]?.[0]).not.toHaveProperty("execId");
      expect(publishReceipt).not.toHaveBeenCalled();
      expect((await store.getTask(task.id))?.status).toBe("FAILED");
      expect(release).toHaveBeenCalledTimes(scenario === "confirmed exit" ? 1 : 0);
    },
  );

  it("does not write failure when an MR lifecycle closes at the guarded failure transition", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const finalize = store.finalizeMergeRequestReviewTask.bind(store);
    vi.spyOn(store, "finalizeMergeRequestReviewTask").mockImplementation(async (...args) => {
      await store.closeMergeRequestLifecycle(123, 45);
      return finalize(...args);
    });
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-1",
      })),
      prepareIssue: vi.fn(),
      ...createNoopIssuePolicyHooks(),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      stopPersistentContainer: vi.fn(async () => undefined),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 1),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider,
    });

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
    expect((await store.getTask(task.id))?.errorMessage).toBe("Merge request lifecycle is closed");
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
  });
});

function createReviewInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "MR_ASSIGNED_REVIEW",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    mergeRequest: {
      iid: 45,
      title: "Add feature",
      sourceBranch: "feature",
      targetBranch: "main",
      webUrl: "https://gitlab.example/group/project/-/merge_requests/45",
    },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha: "sha-1",
    containerId: "ci-agent-mr-123-45",
    ...patch,
  };
}

function createIssueInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "ISSUE_ASSIGNED_PLAN",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    issue: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
      webUrl: "https://gitlab.example/group/project/-/issues/7",
    },
    agent: "codex",
    payload: { object_kind: "issue" },
    ...patch,
  };
}

function createSkill(taskId: string): SkillSnapshot {
  return {
    id: "skill-1",
    taskId,
    name: "stage-style",
    source: "global",
    contentHash: "hash",
    content: "Use concise findings.",
    createdAt: new Date(0).toISOString(),
  };
}

function createIssueSnapshot(taskId: string): IssueContextSnapshot {
  return {
    contextSnapshotId: "ctx-worker",
    taskId,
    trigger: "ISSUE_ASSIGNED_PLAN",
    selector: "issue-plan",
    contextFetchedAt: "2026-06-01T00:05:00.000Z",
    maxItems: 5,
    maxBytes: 1_000,
    includedBytes: 24,
    truncated: false,
    omittedItemCount: 0,
    latestIncludedNoteId: 4,
    latestQueriedNoteId: 4,
    redaction: { applied: false, rules: [] },
    issue: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
      webUrl: "https://gitlab.example/group/project/-/issues/7",
      updatedAt: "2026-06-01T00:00:00.000Z",
    },
    notes: [
      {
        id: 4,
        orderKey: "2026-06-01T00:04:00.000Z:4",
        authorUsername: "maintainer",
        authorIsBot: false,
        system: false,
        createdAt: "2026-06-01T00:04:00.000Z",
        updatedAt: "2026-06-01T00:04:00.000Z",
        body: "Maintainer clarified scope",
        redactedBodyHash: "b".repeat(64),
        redacted: false,
      },
    ],
  };
}

function createMergeRequestSnapshot(taskId: string): MergeRequestContextSnapshot {
  return {
    contextSnapshotId: "ctx-mr-review",
    taskId,
    trigger: "MR_ASSIGNED_REVIEW",
    selector: "mr-review",
    contextFetchedAt: "2026-06-01T00:05:00.000Z",
    maxItems: 5,
    maxBytes: 1_000,
    includedBytes: 64,
    truncated: false,
    omittedItemCount: 0,
    latestIncludedNoteId: 11,
    latestIncludedDiscussionId: "discussion-1",
    latestQueriedNoteId: 11,
    latestQueriedDiscussionId: "discussion-1",
    redaction: { applied: false, rules: [] },
    mergeRequest: {
      iid: 45,
      title: "Add feature",
      state: "opened",
      webUrl: "https://gitlab.example/group/project/-/merge_requests/45",
      sourceBranch: "feature",
      targetBranch: "main",
      headSha: "sha-1",
    },
    discussions: [
      {
        id: "discussion-1",
        filePath: "src/app.ts",
        line: 12,
        resolved: true,
        notes: [
          {
            id: 10,
            orderKey: "2026-06-01T00:04:00.000Z:10",
            authorUsername: "labmate",
            authorIsBot: true,
            system: false,
            createdAt: "2026-06-01T00:04:00.000Z",
            updatedAt: "2026-06-01T00:04:00.000Z",
            body: "这里需要补充空值判断。",
            redactedBodyHash: "2".repeat(64),
            redacted: false,
          },
          {
            id: 11,
            orderKey: "2026-06-01T00:04:30.000Z:11",
            authorUsername: "maintainer",
            authorIsBot: false,
            system: false,
            createdAt: "2026-06-01T00:04:30.000Z",
            updatedAt: "2026-06-01T00:04:30.000Z",
            body: "这个问题先不修复，按现状接受风险。",
            redactedBodyHash: "3".repeat(64),
            redacted: false,
          },
        ],
      },
    ],
  };
}

async function createWorkerHarness(
  store: InMemoryStore,
  options: { preparedHeadSha?: string; config?: Partial<AppConfig> } = {},
): Promise<{
  worker: Worker;
  workspaceProvider: {
    prepareMergeRequest: ReturnType<typeof vi.fn>;
    prepareIssue: ReturnType<typeof vi.fn>;
    isWorkspaceDirty: ReturnType<typeof vi.fn>;
    discardIssueWorkspace: ReturnType<typeof vi.fn>;
  };
  runner: {
    ensurePersistentContainer: ReturnType<typeof vi.fn>;
    executePromptInContainer: ReturnType<typeof vi.fn>;
    executePrompt: ReturnType<typeof vi.fn>;
  };
  reporter: {
    reportSuccess: ReturnType<typeof vi.fn>;
    reportFailure: ReturnType<typeof vi.fn>;
    reportQueued: ReturnType<typeof vi.fn>;
    reportSuppressedStatus: ReturnType<typeof vi.fn>;
  };
  enqueueTask: ReturnType<typeof vi.fn>;
}> {
  const workspaceProvider = {
    prepareMergeRequest: vi.fn(async () => ({
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: options.preparedHeadSha ?? "sha-1",
    })),
    prepareIssue: vi.fn(),
    ...createNoopIssuePolicyHooks(),
  };
  const runner = {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
  };
  const reporter = {
    reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
    reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    reportQueued: vi.fn<GitLabReporter["reportQueued"]>(async () => "765"),
    reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => undefined),
  };
  const enqueueTask = vi.fn(async (_taskId: string) => undefined);
  return {
    worker: await createEnforceWorker(store, { ...createConfig(), ...options.config }, runner as unknown as DockerAgentRunner, reporter as unknown as GitLabReporter, {
      workspaceProvider,
      enqueueTask,
    }),
    workspaceProvider,
    runner,
    reporter,
    enqueueTask,
  };
}

function createNoopIssuePolicyHooks() {
  return {
    isWorkspaceDirty: vi.fn(async (_workspacePath: string, _preparedHeadSha: string) => false),
    discardIssueWorkspace: vi.fn(async (_workspacePath: string) => undefined),
  };
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}

async function writeCodexSession(
  codexHome: string,
  input: {
    cwd: string;
    sessionId: string;
    binding: Record<string, unknown>;
  },
): Promise<void> {
  const sessionDir = path.join(codexHome, "sessions", "2026", "06", "18");
  await mkdir(sessionDir, { recursive: true });
  await writeFile(
    path.join(sessionDir, `${input.sessionId}.jsonl`),
    `${JSON.stringify({
      timestamp: "2026-06-18T00:00:00.000Z",
      type: "session_meta",
      payload: {
        id: input.sessionId,
        timestamp: "2026-06-18T00:00:00.000Z",
        cwd: input.cwd,
        originator: "codex-tui",
        source: "cli",
        thread_source: "user",
        ciAgent: {
          sessionId: input.sessionId,
          ...input.binding,
        },
      },
    })}\n${JSON.stringify({ type: "turn_context", payload: { cwd: input.cwd, model: "gpt-6-astra" } })}\n`,
    "utf8",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("worker preparation dependencies: review context (1.2 M4b)", () => {
  const queue: TaskQueueAdapter = { enqueue: async () => undefined, enqueueReportRetry: async () => undefined, start: () => undefined, close: async () => undefined };

  it("passes the review context's code impact through to the worker, and leaves it out when not given", () => {
    const codeImpact: CodeImpactProvider = { snapshot: async () => ({ ok: false, missing: "head" }) };
    expect(createWorkerPreparationDependencies({ queue, reviewContext: { codeImpact } }).reviewContext?.codeImpact).toBe(codeImpact);
    const interfaceChangeImpact: InterfaceChangeImpactProvider = { impactFor: async () => undefined };
    expect(createWorkerPreparationDependencies({ queue, reviewContext: { interfaceChangeImpact } }).reviewContext?.interfaceChangeImpact).toBe(interfaceChangeImpact);
    expect(createWorkerPreparationDependencies({ queue })).not.toHaveProperty("reviewContext");
  });
});
