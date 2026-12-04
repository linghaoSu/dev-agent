import type { Task } from "@ci-agent/shared";

import type { ProjectPlatformInputFile } from "./ports/project-platform-input.ts";

export const DEFAULT_WORKSPACE_CONTAINER_PATH = "/work";

export function dockerProjectPlatformInputPath(file: ProjectPlatformInputFile): string {
  return `${DEFAULT_WORKSPACE_CONTAINER_PATH}/${file}`;
}

export function workspaceContainerPathForTask(
  task: Pick<Task, "project" | "mergeRequest" | "issue">,
): string {
  if (task.mergeRequest) {
    return workspaceContainerPathForMergeRequest(task.project.id, task.mergeRequest.iid);
  }
  if (task.issue) {
    return workspaceContainerPathForIssue(task.project.id, task.issue.iid);
  }
  return DEFAULT_WORKSPACE_CONTAINER_PATH;
}

export function workspaceContainerPathForMergeRequest(projectId: number, mergeRequestIid: number): string {
  return `/work-${projectId}-mr-${mergeRequestIid}`;
}

export function workspaceContainerPathForIssue(projectId: number, issueIid: number): string {
  return `/work-${projectId}-issue-${issueIid}`;
}
