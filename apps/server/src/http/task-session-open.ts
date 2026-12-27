import type { Task } from "@ci-agent/shared";
import type { ServerAppDependencies } from "../app.ts";
import { isDockerSessionSource, matchesDockerSessionWorkspace, SessionActionError } from "../store.ts";
import type { AuthenticatedGitLabUser } from "./gitlab-user-auth.ts";

interface SessionOpenDeps {
  store: Pick<ServerAppDependencies["store"], "getMergeRequestLifecycle" | "getSession">;
  sessions: Pick<NonNullable<ServerAppDependencies["sessions"]>, "open"> & Partial<Pick<NonNullable<ServerAppDependencies["sessions"]>, "acceptsSubstrateSession">>;
  gitlabUserClientFactory: NonNullable<ServerAppDependencies["gitlabUserClientFactory"]>;
}

export async function readSessionMergeRequest(
  gitlabUserClientFactory: SessionOpenDeps["gitlabUserClientFactory"],
  user: AuthenticatedGitLabUser,
  projectId: number,
  mergeRequestIid: number,
) {
  try {
    const client = gitlabUserClientFactory(user.accessToken);
    if (!client.getMergeRequest) throw new Error("Unavailable caller MR client");
    return await client.getMergeRequest(projectId, mergeRequestIid);
  } catch {
    throw new SessionActionError("gitlab_unavailable", 503, "Could not verify the current merge request");
  }
}

/** Task detail and open share the local check. Only open reads the live MR from GitLab. */
export async function matchesTaskSessionLifecycle(store: SessionOpenDeps["store"], task: Task, docker: boolean) {
  if (!task.mergeRequest) return true;
  const lifecycle = await store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
  if (docker) return matchesDockerSessionWorkspace(task, lifecycle);
  if (task.agent === "addon-agy" && lifecycle?.headSha !== task.headSha) return false;
  return !lifecycle || (lifecycle.status === "OPEN" && lifecycle.generation === (task.generation ?? 1) &&
    (lifecycle.headSha === undefined || lifecycle.headSha === task.headSha));
}

/** The caller authenticates the GitLab user and verifies Developer access to the task's project. */
export async function openOwnedTaskSession(
  { store, sessions, gitlabUserClientFactory }: SessionOpenDeps,
  task: Task,
  user: AuthenticatedGitLabUser,
  source?: "gitlab",
  beforeOpen?: () => Promise<void>,
) {
  const docker = !source && isDockerSessionSource(task);
  if (!docker && !sessions.acceptsSubstrateSession?.(task)) {
    throw new SessionActionError("session_unavailable", 503, "OAuth Sessions are unavailable for this task");
  }
  if (task.mergeRequest) {
    const mergeRequest = await readSessionMergeRequest(gitlabUserClientFactory, user, task.project.id, task.mergeRequest.iid);
    if (mergeRequest.state !== "opened" || mergeRequest.iid !== task.mergeRequest.iid || String(mergeRequest.project_id) !== String(task.project.id) ||
        (!docker && task.agent === "addon-agy" &&
          (mergeRequest.source_project_id !== task.project.id || mergeRequest.target_project_id !== task.project.id)) ||
        mergeRequest.source_branch !== task.mergeRequest.sourceBranch || mergeRequest.target_branch !== task.mergeRequest.targetBranch ||
        (mergeRequest.sha ?? mergeRequest.diff_refs?.head_sha) !== task.headSha ||
        (mergeRequest.diff_refs?.head_sha !== undefined && mergeRequest.diff_refs.head_sha !== task.headSha)) {
      throw new SessionActionError("merge_request_changed", 409, "Merge request closed or head changed; refresh the task");
    }
    if (!await matchesTaskSessionLifecycle(store, task, docker)) {
      throw new SessionActionError("merge_request_changed", 409, "Merge request lifecycle changed; refresh the task");
    }
  }
  await beforeOpen?.();
  const { webUrl } = source ? await sessions.open(task, user, source) : await sessions.open(task, user);
  const current = await store.getSession(task.id);
  if (!current || current.status !== "OPEN" || current.gitlabUserId !== user.id) throw new SessionActionError("session_changed", 409, "Session changed; refresh the task");
  return { current, webUrl };
}
