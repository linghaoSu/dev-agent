// Per-request access checks shared by the console routes. These were closures
// inside createServerApp (app.ts); createRouteAccess returns the same functions
// with the captured dependencies passed in, so route files moved out of app.ts
// (consolidation-plan-2026-11 §5 1.1) take only the checks they use.
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Task } from "@ci-agent/shared";
import type { AppConfig } from "../config.ts";
import { isPinnedSubstrateReview } from "../runner-route.ts";
import type { TaskStore } from "../store.ts";
import { hasWriteScope, oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { isUsernameInList } from "./credentials.ts";

/** GitLab Reporter access level: the read floor for task and project data. */
export const REPORTER_ACCESS = 20;
/** GitLab Developer access level: the floor for write commands and task actions. */
export const DEVELOPER_ACCESS = 30;

export async function developerOAuthExpiry(userAuth: Pick<GitLabUserAuth, "authenticateUserId" | "hasProjectAccess">,
  gitlabUserId: number, projectId: number): Promise<string | undefined> {
  const user = await userAuth.authenticateUserId(gitlabUserId);
  if (user?.id !== gitlabUserId || !(Date.parse(user.accessTokenExpiresAt) > Date.now())) return;
  if (await userAuth.hasProjectAccess(user, projectId, DEVELOPER_ACCESS) &&
      Date.parse(user.accessTokenExpiresAt) > Date.now()) return user.accessTokenExpiresAt;
}

export function authorizeAxSessionModel(store: Pick<TaskStore, "getTask" | "getMergeRequestLifecycle" | "hasAxSessionRuntime">,
  userAuth: Pick<GitLabUserAuth, "authenticateUserId" | "hasProjectAccess">) {
  return async ({ taskId, sessionId, gitlabUserId }: { taskId: string; sessionId: string; gitlabUserId: number }) => {
    const task = await store.getTask(taskId);
    if (!task || !await store.hasAxSessionRuntime(taskId, sessionId) ||
        !await developerOAuthExpiry(userAuth, gitlabUserId, task.project.id)) return false;
    if (!task.mergeRequest) return true;
    const lifecycle = await store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    return !lifecycle || (lifecycle.status === "OPEN" && (task.generation ?? 1) === lifecycle.generation);
  };
}

export function authorizeChatGptSessionModel(store: Pick<TaskStore, "getTask" | "getSession" | "getMergeRequestLifecycle">,
  userAuth: Pick<GitLabUserAuth, "authenticateUserId" | "hasProjectAccess">,
  lane: "existing" | "substrate" = "existing") {
  return async ({ taskId, sessionId, gitlabUserId }: { taskId: string; sessionId: string; gitlabUserId: number }) => {
    const [task, opening] = await Promise.all([store.getTask(taskId), store.getSession(taskId)]);
    if (task?.agent !== "codex" || !task.mergeRequest) return false;
    const matchingLane = lane === "substrate" ? isPinnedSubstrateReview(task)
      : (task.payload as { runnerControlledBackend?: unknown } | undefined)?.runnerControlledBackend === undefined;
    if (!matchingLane || opening?.id !== sessionId || opening.gitlabUserId !== gitlabUserId ||
        opening.status !== "OPEN" || !await developerOAuthExpiry(userAuth, gitlabUserId, task.project.id)) return false;
    const [lifecycle, session] = await Promise.all([
      store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid), store.getSession(taskId),
    ]);
    return lifecycle?.status === "OPEN" && lifecycle.generation === (task.generation ?? 1) &&
      session?.id === sessionId && session.createdAt === opening.createdAt && session.gitlabUserId === gitlabUserId &&
      session.status === "OPEN" && Date.parse(session.expiresAt) > Date.now();
  };
}

export interface RouteAccessDeps {
  userAuth: Pick<GitLabUserAuth, "enabled" | "hasProjectAccess">;
  store: Pick<TaskStore, "getTask">;
  config: Pick<AppConfig, "agentAuthManagerUsers">;
}

export interface RouteAccess {
  hasProjectAccess(request: FastifyRequest, projectId: number | string, minimumAccessLevel: number): Promise<boolean>;
  isSystemManager(request: FastifyRequest): boolean;
  taskForUser(request: FastifyRequest, reply: FastifyReply, taskId: string, minimumAccessLevel: number): Promise<Task | undefined>;
  filterByProjectAccess<T>(
    request: FastifyRequest,
    items: T[],
    projectId: (item: T) => number | string,
    minimumAccessLevel: number,
  ): Promise<T[]>;
}

export function createRouteAccess({ userAuth, store, config }: RouteAccessDeps): RouteAccess {
  const hasProjectAccess = (
    request: FastifyRequest,
    projectId: number | string,
    minimumAccessLevel: number,
  ): Promise<boolean> => {
    if (!userAuth.enabled) return Promise.resolve(true);
    const user = oauthUserFromRequest(request);
    return user
      ? userAuth.hasProjectAccess(user, projectId, minimumAccessLevel)
      : Promise.resolve(false);
  };
  const isSystemManager = (request: FastifyRequest): boolean => {
    const user = userAuth.enabled ? oauthUserFromRequest(request) : undefined;
    return Boolean(user && hasWriteScope(user) && isUsernameInList(user.username, config.agentAuthManagerUsers));
  };
  const taskForUser = async (
    request: FastifyRequest,
    reply: FastifyReply,
    taskId: string,
    minimumAccessLevel: number,
  ): Promise<Task | undefined> => {
    const task = await store.getTask(taskId);
    // A dependency scan is read-only system work a system manager sees in every batch (project-profile §2.7.7);
    // writes (minimum above Reporter) still need the project's own access.
    const managerReads = Boolean(task && task.trigger === "PROFILE_DEPENDENCY_SCAN" && minimumAccessLevel <= REPORTER_ACCESS && isSystemManager(request));
    if (!task || task.privateReviewQuestion || !(managerReads || await hasProjectAccess(request, task.project.id, minimumAccessLevel))) {
      reply.code(404).send({ error: "Task not found" });
      return undefined;
    }
    return task;
  };
  const filterByProjectAccess = async <T>(
    request: FastifyRequest,
    items: T[],
    projectId: (item: T) => number | string,
    minimumAccessLevel: number,
  ): Promise<T[]> => {
    if (!userAuth.enabled) return items;
    const allowed = new Map<number | string, boolean>();
    await Promise.all([...new Set(items.map(projectId))].map(async (id) => {
      allowed.set(id, await hasProjectAccess(request, id, minimumAccessLevel));
    }));
    return items.filter((item) => allowed.get(projectId(item)));
  };
  return { hasProjectAccess, isSystemManager, taskForUser, filterByProjectAccess };
}
