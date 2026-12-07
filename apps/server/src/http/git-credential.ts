import type { FastifyInstance } from "fastify";

import type { Task } from "@ci-agent/shared";

import type { ActorWriteAuthUser } from "../actor-identity.ts";
import { GIT_CREDENTIAL_PATH, readGitCredentialGrant, readSessionGitCredentialGrant, sessionGitRepositories,
  type SessionGitCredentialGrant } from "../git-credential-grant.ts";
import { triggerTraits } from "../trigger-traits.ts";

export interface GitCredentialRouteInput {
  /** The GitLab OAuth encryption key; absent means grants were never issued, so the route stays unregistered. */
  key: Buffer | undefined;
  getTask(id: string): Promise<Task | undefined>;
  authenticateUserId(gitlabUserId: number): Promise<ActorWriteAuthUser | undefined>;
  hasWriteScope(user: Pick<ActorWriteAuthUser, "scopes">): boolean;
  sessionGrantLive?(grant: SessionGitCredentialGrant): Promise<boolean>;
  recordSessionToken?(grant: SessionGitCredentialGrant, token: string): Promise<boolean>;
  hasDeveloperAccess?(user: ActorWriteAuthUser, projectId: number): Promise<boolean>;
  /** Called with every served token before the response is sent (see ActorTokenFeed). */
  onTokenServed?(gitlabUserId: number, token: string): void;
  now?: () => Date;
}

/**
 * Exchanges a running write task's git credential grant (see
 * `git-credential-grant.ts`) for its actor's current OAuth access token. The
 * runner's GIT_ASKPASS calls this every time git needs a password, so a token
 * refreshed after the container started is picked up instead of failing the
 * push. `authenticateUserId` refreshes near-expiry tokens behind the same
 * per-user lock every other caller uses.
 *
 * A Task grant is checked against its business run and actor. An interactive
 * grant follows the exact open AX Session, its current owner and its saved
 * GitLab repository paths. GitLab still enforces the returned OAuth scope.
 * The older Task helper has its existing launch-token fallback. The Session
 * helper requires a successful exchange.
 */
export function registerGitCredentialRoute(fastify: FastifyInstance, input: GitCredentialRouteInput): void {
  const key = input.key;
  if (!key) return;
  fastify.get(GIT_CREDENTIAL_PATH, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const header = request.headers.authorization;
    const candidate = typeof header === "string" && header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
    const now = () => input.now?.() ?? new Date();
    const sessionGrant = readSessionGitCredentialGrant(candidate, key, now());
    const taskGrant = sessionGrant ? undefined : readGitCredentialGrant(candidate, key, now());
    const grant = sessionGrant ?? taskGrant;
    if (!grant) return reply.code(401).send({ error: "Invalid git credential grant" });
    // Re-checked after the GitLab round trip too: the run can end or be
    // reclaimed by another worker while authenticateUserId refreshes.
    const grantStillLive = async (): Promise<boolean> => {
      const task = await input.getTask(grant.taskId);
      if (sessionGrant) {
        const repo = request.headers["x-ci-agent-git-repository"];
        const current = task ? sessionGitRepositories(task) : [];
        return Boolean(task?.project.id === sessionGrant.projectId && typeof repo === "string" &&
          sessionGrant.repositories.includes(repo) && current.length === sessionGrant.repositories.length &&
          current.every(path => sessionGrant.repositories.includes(path)) && await input.sessionGrantLive?.(sessionGrant));
      }
      const actor = task ? task.approvalActor ?? task.triggerActor : undefined;
      return Boolean(
        task && taskGrant &&
        task.status === "RUNNING" &&
        triggerTraits(task.trigger).pushesFromContainer &&
        actor?.gitlabUserId === grant.gitlabUserId &&
        task.runOwner === taskGrant.runOwner &&
        (!task.runClaimUntil || new Date(task.runClaimUntil).getTime() > now().getTime()),
      );
    };
    if (!(await grantStillLive())) {
      return reply.code(403).send({ error: "Git credential grant is no longer valid" });
    }
    let user: ActorWriteAuthUser | undefined;
    try {
      user = await input.authenticateUserId(grant.gitlabUserId);
    } catch {
      return reply.code(503).send({ error: "GitLab authentication is temporarily unavailable" });
    }
    if (!user || (!input.hasWriteScope(user) && !(sessionGrant && user.scopes.includes("read_repository"))) || (sessionGrant &&
        (user.id !== sessionGrant.gitlabUserId || !await input.hasDeveloperAccess?.(user, sessionGrant.projectId)))) {
      return reply.code(403).send({ error: "Actor GitLab authorization is unavailable" });
    }
    if (!(await grantStillLive())) {
      return reply.code(403).send({ error: "Git credential grant is no longer valid" });
    }
    if (sessionGrant && !await input.recordSessionToken?.(sessionGrant, user.accessToken)) {
      return reply.code(503).send({ error: "Session credential redemption is unavailable" });
    }
    input.onTokenServed?.(grant.gitlabUserId, user.accessToken);
    if (request.method === "GET") {
      reply.raw.once("finish", () => {
        if (reply.raw.statusCode !== 200) return;
        try {
          request.log.info({ event: "git_credential_redeemed", taskId: grant.taskId }, "Git credential redeemed");
        } catch {
          // An unavailable log sink must not interfere with an authorized response.
        }
      });
    }
    return reply.type("text/plain; charset=utf-8").send(user.accessToken);
  });
}
