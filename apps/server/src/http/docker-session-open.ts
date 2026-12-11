import { InteractiveExecutableUnavailableError } from "@ci-agent/runner";
import type { AgentName, Task } from "@ci-agent/shared";
import type { ServerAppDependencies } from "../app.ts";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { launchRouteConfig } from "../launch-runner-support.ts";
import { DOCKER_LIVE_QUESTION_EXECUTION_KEY, DOCKER_LIVE_QUESTION_KEY, DOCKER_LIVE_TURN_APPROVAL_KEY, DOCKER_SESSION_OPEN_HEAD_KEY } from "../review-question/public-task.ts";
import { decideRunnerRoute, savedRunnerRoute } from "../runner-route.ts";
import { SessionCredentialDeniedError } from "../session.ts";
import { SessionActionError, type MergeRequestLifecycle } from "../store.ts";
import { buildProviderRequest, deniedCommandNote, preflightLaunch } from "../task-launch-request.ts";
import { tryAcquireWorkspaceLease } from "../workspace-lease.ts";
import { formatNoResumableSessionOpenNote, formatSessionUrlNote, reuseDockerMergeRequestSession, sessionOpenContextFromLifecycle } from "./slash-commands.ts";
import { failTaskSetup, loadSkillsForTask, messageFromError } from "./task-enqueue.ts";
import { readSessionMergeRequest } from "./ax-session-open.ts";
import type { AuthenticatedGitLabUser } from "./gitlab-user-auth.ts";

type DockerSessionOpenDeps = Pick<ServerAppDependencies, "config" | "store" | "launchGate" | "skillResolver"> & {
  sessions: NonNullable<ServerAppDependencies["sessions"]>;
};

export function mergeRequestSessionRoute(config: ServerAppDependencies["config"], project: Task["project"], lifecycle?: MergeRequestLifecycle) {
  return decideRunnerRoute({ trigger: "SESSION_OPEN", project, payload: {}, containerId: lifecycle?.containerId },
    launchRouteConfig(config), { forTrigger: () => undefined }).route;
}

export function canOpenDockerSessionForTask(config: ServerAppDependencies["config"], task: Task, lifecycle?: MergeRequestLifecycle) {
  const pinned = (task.payload as Record<string, unknown> | undefined)?.[DOCKER_SESSION_OPEN_HEAD_KEY];
  return Boolean(task.mergeRequest && savedRunnerRoute(task) !== "ax" && lifecycle?.status === "OPEN" &&
    lifecycle.headSha && (task.headSha ?? pinned) === lifecycle.headSha && lifecycle.generation === (task.generation ?? 1) &&
    sessionOpenContextFromLifecycle(lifecycle).ok && mergeRequestSessionRoute(config, task.project, lifecycle) === "docker");
}

export async function openDockerSessionFromTask(
  deps: DockerSessionOpenDeps & { gitlabUserClientFactory: NonNullable<ServerAppDependencies["gitlabUserClientFactory"]> },
  task: Task,
  mergeRequest: NonNullable<Task["mergeRequest"]>,
  user: AuthenticatedGitLabUser,
  lifecycle: MergeRequestLifecycle | undefined,
) {
  const current = await readSessionMergeRequest(deps.gitlabUserClientFactory, user, task.project.id, mergeRequest.iid);
  const headSha = current.sha ?? current.diff_refs?.head_sha;
  const pinned = (task.payload as Record<string, unknown> | undefined)?.[DOCKER_SESSION_OPEN_HEAD_KEY];
  if (!headSha || current.state !== "opened" || current.iid !== mergeRequest.iid || String(current.project_id) !== String(task.project.id) ||
      current.source_branch !== mergeRequest.sourceBranch || current.target_branch !== mergeRequest.targetBranch ||
      (current.diff_refs?.head_sha !== undefined && current.diff_refs.head_sha !== headSha) ||
      (task.headSha ?? pinned) !== headSha || lifecycle?.status !== "OPEN" || lifecycle.headSha !== headSha ||
      lifecycle.generation !== (task.generation ?? 1)) {
    throw new SessionActionError("merge_request_changed", 409, "Merge request closed or head changed; refresh the task");
  }
  const result = await openDockerMergeRequestSession(deps, {
    project: task.project, mergeRequest, requestedAgent: task.agent, actor: actorIdentityFromOAuth(user, deps.config.gitlabUrl),
    delivery: { kind: "console", headSha, generation: lifecycle.generation },
  });
  if (result.status !== "session_opened") {
    const reason = "reason" in result && result.reason ? result.reason : "session_open_in_progress";
    const message = "message" in result && result.message ? result.message : "Could not open the Docker session";
    throw new SessionActionError(reason, result.status === "blocked" ? 403 : 409, message);
  }
  const opening = await deps.store.getSession(result.taskId);
  if (opening?.status !== "OPEN" || Date.parse(opening.expiresAt) <= Date.now()) {
    throw new SessionActionError("session_changed", 409, "Session changed; refresh the task");
  }
  if (opening.gitlabUserId !== undefined && opening.gitlabUserId !== user.id) {
    throw new SessionActionError("session_owned_by_other_user", 403, "Session belongs to another GitLab user");
  }
  return { taskId: result.taskId, current: opening };
}

/** The shared Docker opening path. Only the GitLab entry point supplies a comment writer. */
export async function openDockerMergeRequestSession(
  { config, store, launchGate, skillResolver, sessions }: DockerSessionOpenDeps,
  { project, mergeRequest, requestedAgent, actor, payload, delivery }: {
    project: Task["project"];
    mergeRequest: NonNullable<Task["mergeRequest"]>;
    requestedAgent?: AgentName;
    actor?: Task["triggerActor"];
    payload?: Record<string, unknown>;
    delivery: { kind: "gitlab"; client: ServerAppDependencies["gitlabClient"] } |
      { kind: "console"; headSha: string; generation: number };
  },
) {
  const gitlabClient = delivery.kind === "gitlab" ? delivery.client : undefined;
  const post = (body: string) => gitlabClient?.createMergeRequestNote?.({ projectId: project.id, mergeRequestIid: mergeRequest.iid, body });
  const reused = await reuseDockerMergeRequestSession({
    projectId: project.id, mergeRequestIid: mergeRequest.iid, store, gitlabClient, sessions, requestedAgent,
  });
  if (reused) return reused;
  const lifecycle = await store.getMergeRequestLifecycle(project.id, mergeRequest.iid);
  if (delivery.kind === "console" && (lifecycle?.status !== "OPEN" || lifecycle.headSha !== delivery.headSha ||
      lifecycle.generation !== delivery.generation || mergeRequestSessionRoute(config, project, lifecycle) !== "docker")) {
    return { status: "session_open_failed", reason: "merge_request_changed" } as const;
  }
  if (lifecycle?.status === "CLOSED") {
    return { status: "ignored", reason: "merge_request_lifecycle_closed", mergeRequestIid: mergeRequest.iid } as const;
  }
  const context = sessionOpenContextFromLifecycle(lifecycle);
  const agent = requestedAgent ?? config.defaultAgent;
  const explicit = requestedAgent ? { agent: requestedAgent } : {};
  const preflight = await preflightLaunch(launchGate, {
    project, mergeRequest, agent, trigger: "SESSION_OPEN", explicit, triggerActor: actor,
    ...(delivery.kind === "console" ? { consoleOnly: true } : {}),
  });
  if (!preflight.admit) {
    if (preflight.runnerUnsupported) {
      await post(deniedCommandNote(preflight));
      return { status: "blocked", reason: "runner_environment_unsupported", message: preflight.noteText } as const;
    }
    return { status: "blocked", reason: "credential_scope_denied",
      ...(preflight.blockedTaskId !== undefined ? { taskId: preflight.blockedTaskId } : {}) } as const;
  }
  const launchAgent = preflight.payload.providerPreResolved?.agent ?? agent;
  const taskPayload: Record<string, unknown> = { ...payload, ...buildProviderRequest(explicit), ...preflight.payload };
  delete taskPayload[DOCKER_LIVE_TURN_APPROVAL_KEY];
  delete taskPayload[DOCKER_LIVE_QUESTION_KEY];
  delete taskPayload[DOCKER_LIVE_QUESTION_EXECUTION_KEY];
  delete taskPayload[DOCKER_SESSION_OPEN_HEAD_KEY];
  if (context.ok && lifecycle?.headSha) taskPayload[DOCKER_SESSION_OPEN_HEAD_KEY] = lifecycle.headSha;
  const { task, created } = await store.tryCreateTask({
    trigger: "SESSION_OPEN", project, mergeRequest, agent: launchAgent, command: { kind: "session", action: "open", ...explicit },
    payload: taskPayload, triggerActor: actor,
    generation: lifecycle?.status === "OPEN" ? lifecycle.generation : undefined,
    containerId: context.ok ? context.containerId : undefined,
    workspacePath: context.ok ? context.workspacePath : undefined,
  });
  const starting = { status: "session_open_in_progress", taskId: task.id } as const;
  // Duplicates can recover a PENDING row after a failed write, but only the
  // current local claim may open a process or settle the shared task.
  if (!created && (sessions.hasActiveProcess(task.id) || sessions.hasPendingProcess(task.id) ||
      (await store.getTask(task.id))?.status !== "PENDING")) return starting;
  const release = tryAcquireWorkspaceLease(`session-open-claim:${task.id}`);
  if (!release) return starting;
  try {
    if (!context.ok) {
      const errorMessage = "No resumable Codex session context for this merge request";
      await store.addLog(task.id, "system", errorMessage);
      await store.updateTask(task.id, { status: "FAILED", completedAt: new Date().toISOString(), errorMessage });
      if (gitlabClient?.createMergeRequestNote) {
        const lastStarted = await store.getLatestStartedMergeRequestTask(project.id, mergeRequest.iid);
        await post(formatNoResumableSessionOpenNote({ previousRunOnAx: lastStarted !== undefined && savedRunnerRoute(lastStarted) === "ax" }));
      }
      return { status: "session_open_failed", reason: context.reason, taskId: task.id } as const;
    }
    try {
      await loadSkillsForTask(task, store, skillResolver);
    } catch (error) {
      await failTaskSetup(task.id, error, store);
      throw error;
    }
    let result;
    try {
      result = delivery.kind === "console" ? await sessions.open(task, undefined, "console") : await sessions.open(task);
    } catch (error) {
      const errorMessage = error instanceof SessionCredentialDeniedError ? error.userMessage : messageFromError(error);
      await store.addLog(task.id, "system", `Interactive session open failed: ${errorMessage}`).catch(() => undefined);
      // Let a failed write propagate: redelivery/retry must recover a PENDING task.
      await store.updateTask(task.id, { status: "FAILED", completedAt: new Date().toISOString(), errorMessage });
      await post(error instanceof SessionCredentialDeniedError ? error.comment :
        `CI Agent 无法开启交互会话：${errorMessage}。请稍后重新执行 /session open。`)?.catch(() => undefined);
      return { status: "session_open_failed", reason: error instanceof SessionCredentialDeniedError ? error.reason :
        error instanceof InteractiveExecutableUnavailableError ? "agent_executable_unavailable" : "busy_or_error", taskId: task.id } as const;
    }
    await store.addLog(task.id, "system", "Interactive session opened");
    await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
    await post(formatSessionUrlNote(result));
    return { status: "session_opened", taskId: task.id, webUrl: result.webUrl, cliCommand: result.cliCommand,
      ...(result.waitingForAttach ? { waitingForAttach: true } : {}) } as const;
  } finally {
    release();
  }
}
