import { PROFILE_SYSTEM_TRIGGERS, type ConnectedProject, type TriggerType } from "@ci-agent/shared";

export const CATALOG_INTERNAL_TRIGGERS: readonly TriggerType[] = [
  ...PROFILE_SYSTEM_TRIGGERS,
  "SESSION_OPEN", "SESSION_CLOSE", "SESSION_ASK",
  "MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE", "MR_REVIEW_VIEW_HOVER",
];

export const CONNECTED_RECEIPT_PATTERN = "^ok member=[^ ]+ hook=(created|updated|skipped)( |$)";
export const DISCONNECTED_RECEIPT_PATTERN = "^(ok|partial) member=[^ ]+ hook=(removed|not_found)( |$)";

type CatalogTask = NonNullable<ConnectedProject["lastTask"]> & { path: string };
type CatalogReceipt = { connected: boolean; path?: string; createdAt: string };

export function connectedProject(projectId: number, task?: CatalogTask, receipt?: CatalogReceipt): ConnectedProject | undefined {
  if (receipt?.connected === false || (!task && !receipt)) return undefined;
  const path = receipt?.path && (!task || receipt.createdAt >= task.createdAt) ? receipt.path : task?.path;
  return {
    projectId,
    ...(path ? { path } : {}),
    ...(task ? { lastTask: { status: task.status, createdAt: task.createdAt } } : {}),
  };
}
