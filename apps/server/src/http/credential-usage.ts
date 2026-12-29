import { PROFILE_EMBEDDING_TOKEN_PHASE, type CredentialUsageReport } from "@ci-agent/shared";
import type { FastifyRequest } from "fastify";

import { providerResolvedFromTask } from "../provider-config.ts";
import { PLAN_QUESTION_TOKEN_PHASE } from "../store.ts";
import type { CredentialRoutesDeps } from "./credentials.ts";
import { REPORTER_ACCESS } from "./route-access.ts";

export async function credentialUsage(
  { store, filterByProjectAccess }: Pick<CredentialRoutesDeps, "store" | "filterByProjectAccess">,
  request: FastifyRequest,
  credentialId: string,
  { from, to, start, end }: { from: string; to: string; start: Date; end: Date },
): Promise<CredentialUsageReport> {
  const events = await store.listTokenUsageEvents(start.toISOString(), end.toISOString(), { credentialId });
  const visible = await filterByProjectAccess(
    request, events.filter(event => event.projectId !== undefined &&
      (event.credentialId || event.phase !== PROFILE_EMBEDDING_TOKEN_PHASE)), event => event.projectId!, REPORTER_ACCESS,
  );
  const legacyProjects = new Map(visible.filter(event => !event.credentialId).map(event => [event.taskId, event.projectId]));
  const [retained, history] = await Promise.all([
    store.listTasksByIds([...new Set(visible.map(event => event.taskId))]),
    legacyProjects.size ? store.listAuditEvents({ taskIds: [...legacyProjects.keys()], actions: ["credential_used"] }) : [],
  ]);
  const tasks = new Map(retained.map(task => [task.id, task]));
  // An old task can span dates and use several credentials. Check its entire launch history once.
  const legacy = new Map<string, { mixed: boolean; actors: Set<number> }>();
  for (const entry of history) {
    if (!entry.taskId || legacyProjects.get(entry.taskId) !== entry.projectId) continue;
    const use = legacy.get(entry.taskId) ?? { mixed: false, actors: new Set<number>() };
    if (entry.credentialId !== credentialId) use.mixed = true;
    if (entry.actor?.gitlabUserId) use.actors.add(entry.actor.gitlabUserId);
    legacy.set(entry.taskId, use);
  }
  const actorIds = new Set(visible.flatMap(event => event.usageActorGitlabUserId ? [event.usageActorGitlabUserId] : []));
  for (const [id, use] of legacy) {
    const task = tasks.get(id);
    const stamped = task && providerResolvedFromTask(task)?.credentialId;
    if (stamped && stamped !== credentialId) use.mixed = true;
    const fallback = (task?.approvalActor ?? task?.triggerActor)?.gitlabUserId;
    if (!use.actors.size && fallback) use.actors.add(fallback);
    if (use.actors.size === 1) actorIds.add([...use.actors][0]);
  }
  const names = await store.listUsageActorNames([...actorIds]);
  type UsageRow = CredentialUsageReport["tasks"][number];
  const rows = new Map<string, UsageRow>();
  const unallocated = new Set<string>();
  let totalTokens = 0;
  for (const event of visible) {
    const task = tasks.get(event.taskId);
    if (task && (task.privateReviewQuestion || task.project.id !== event.projectId)) continue;
    let actorId = event.usageActorGitlabUserId;
    if (!event.credentialId) {
      const use = legacy.get(event.taskId);
      if (!use || use.mixed) {
        unallocated.add(event.taskId);
        continue;
      }
      if (use.actors.size === 1) actorId = [...use.actors][0];
    }
    const actorUsername = actorId === undefined ? null : names.get(actorId) ?? null;
    const key = `${event.taskId}\0${actorId ?? ""}`;
    const row: UsageRow = rows.get(key) ?? {
      taskId: event.taskId, projectPath: event.projectPath, retained: Boolean(task),
      reference: task?.mergeRequest ? `!${task.mergeRequest.iid}` : task?.issue ? `#${task.issue.iid}` : undefined,
      title: task?.mergeRequest?.title ?? task?.issue?.title,
      actorUsername, actorGitlabUserId: actorId, lastUsedAt: event.timestamp, totalTokens: 0,
    };
    row.totalTokens += event.totalTokens;
    if (event.phase === PLAN_QUESTION_TOKEN_PHASE) {
      row.planQuestionTokens = (row.planQuestionTokens ?? 0) + event.totalTokens;
    }
    totalTokens += event.totalTokens;
    if (event.timestamp > row.lastUsedAt) row.lastUsedAt = event.timestamp;
    rows.set(key, row);
  }
  return {
    from, to, totalTokens, unallocatedTaskCount: unallocated.size,
    tasks: [...rows.values()].sort((a, b) => b.totalTokens - a.totalTokens ||
      b.lastUsedAt.localeCompare(a.lastUsedAt) || a.taskId.localeCompare(b.taskId)),
  };
}
