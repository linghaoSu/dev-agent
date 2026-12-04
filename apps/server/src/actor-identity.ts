import type { ActorIdentity, GitLabUser, Task } from "@ci-agent/shared";
import type { GitLabUserDetails } from "@ci-agent/gitlab";

export type GitIdentitySource = "session" | "approval" | "trigger" | "bot";

export interface GitIdentity {
  name: string;
  email: string;
  source: GitIdentitySource;
  actor?: ActorIdentity;
}

export function actorIdentityFromGitLabUser(
  user: GitLabUser | undefined,
  gitlabUrl: string,
): ActorIdentity | undefined {
  const username = singleLine(user?.username);
  if (!username) return undefined;
  return {
    ...(typeof user?.id === "number" ? { gitlabUserId: user.id } : {}),
    username,
    ...(singleLine(user?.name) ? { name: singleLine(user?.name) } : {}),
    email: safeEmail(user?.email) ?? noreplyEmail(username, gitlabUrl),
    ...(singleLine(user?.avatar_url) ? { avatarUrl: singleLine(user?.avatar_url) } : {}),
    ...(singleLine(user?.web_url) ? { profileUrl: singleLine(user?.web_url) } : {}),
  };
}

export function actorIdentityFromTaskPayload(payload: unknown, gitlabUrl: string): ActorIdentity | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  const webhook = record["webhook"] && typeof record["webhook"] === "object" && !Array.isArray(record["webhook"])
    ? record["webhook"] as Record<string, unknown>
    : record;
  const user = webhook["user"];
  return user && typeof user === "object" && !Array.isArray(user)
    ? actorIdentityFromGitLabUser(user as GitLabUser, gitlabUrl)
    : undefined;
}

export async function resolveGitLabActor(
  user: GitLabUser | undefined,
  gitlabUrl: string,
  client?: { getUserByUsername?(username: string): Promise<GitLabUserDetails | undefined> },
): Promise<ActorIdentity | undefined> {
  const username = singleLine(user?.username);
  let details: GitLabUserDetails | undefined;
  try {
    details = username ? await client?.getUserByUsername?.(username) : undefined;
  } catch {
    // GitLab profile lookup is best effort; webhook/OAuth data and noreply remain valid fallbacks.
  }
  return actorIdentityFromGitLabUser({
    ...user,
    id: details?.id ?? user?.id,
    username: details?.username ?? username,
    name: details?.name ?? user?.name,
    email: details?.email ?? details?.public_email ?? user?.email,
    avatar_url: details?.avatar_url ?? user?.avatar_url,
    web_url: details?.web_url ?? user?.web_url,
  }, gitlabUrl);
}

export function resolveTaskGitIdentity(
  task: Pick<Task, "approvalActor" | "triggerActor">,
  bot: { name: string; email: string },
  sessionActor?: ActorIdentity,
): GitIdentity {
  const selected = sessionActor
    ? { actor: sessionActor, source: "session" as const }
    : task.approvalActor
      ? { actor: task.approvalActor, source: "approval" as const }
      : task.triggerActor
        ? { actor: task.triggerActor, source: "trigger" as const }
        : undefined;
  const name = singleLine(selected?.actor.name) ?? singleLine(selected?.actor.username);
  const email = safeEmail(selected?.actor.email);
  return selected && name && email
    ? { name, email, source: selected.source, actor: selected.actor }
    : { name: bot.name, email: bot.email, source: "bot" };
}

export function actorIdentityFromOAuth(user: {
  id: number;
  username: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
  profileUrl?: string;
}, gitlabUrl: string): ActorIdentity {
  return actorIdentityFromGitLabUser({
    id: user.id,
    username: user.username,
    name: user.name,
    email: user.email,
    avatar_url: user.avatarUrl,
    web_url: user.profileUrl,
  }, gitlabUrl)!;
}

function singleLine(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && !/[\r\n\0]/.test(trimmed) ? trimmed : undefined;
}

function safeEmail(value: string | undefined): string | undefined {
  const email = singleLine(value);
  return email && /^[^\s<>@]+@[^\s<>@]+$/.test(email) ? email : undefined;
}

function noreplyEmail(username: string, gitlabUrl: string): string {
  return `${username}@users.noreply.${new URL(gitlabUrl).hostname}`;
}

export interface ActorWriteAuthUser {
  id: number;
  username: string;
  name?: string;
  email?: string;
  scopes: string[];
  accessToken: string;
}

/** Minimal slice of GitLabUserAuth needed to resolve a per-user write token. */
export interface ActorWriteAuthResolver {
  authenticateUserId(gitlabUserId: number): Promise<ActorWriteAuthUser | undefined>;
}

export type ActorWriteAuthDenyReason = "no_actor" | "unauthorized" | "no_write_scope";

export type ActorWriteAuth =
  | { ok: true; token: string; name: string; email: string; actor: ActorIdentity }
  | { ok: false; reason: ActorWriteAuthDenyReason; actor?: ActorIdentity };

/**
 * Resolve the OAuth access token of the user a write task should be attributed
 * to. Picks the approval actor before the trigger actor, then exchanges their
 * gitlabUserId for a live, refreshed access token via the injected resolver.
 *
 * Returns ok:false (with a reason) when there is no attributable user, the user
 * has not completed OAuth, or their token lacks write_repository scope. Callers
 * decide whether to suspend the task or fall back to the bot.
 */
export async function resolveActorWriteAuth(
  task: Pick<Task, "approvalActor" | "triggerActor">,
  resolver: ActorWriteAuthResolver,
  hasWriteScope: (user: Pick<ActorWriteAuthUser, "scopes">) => boolean,
  gitlabUrl: string,
): Promise<ActorWriteAuth> {
  const actor = task.approvalActor ?? task.triggerActor;
  if (!actor || typeof actor.gitlabUserId !== "number") {
    return { ok: false, reason: "no_actor", ...(actor ? { actor } : {}) };
  }
  const user = await resolver.authenticateUserId(actor.gitlabUserId);
  if (!user) {
    return { ok: false, reason: "unauthorized", actor };
  }
  if (!hasWriteScope(user)) {
    return { ok: false, reason: "no_write_scope", actor };
  }
  const name = singleLine(user.name) ?? singleLine(user.username) ?? actor.username;
  const email = safeEmail(user.email) ?? safeEmail(actor.email) ?? noreplyEmail(user.username, gitlabUrl);
  return { ok: true, token: user.accessToken, name, email, actor };
}
