import type { FastifyInstance } from "fastify";

import type { Task } from "@ci-agent/shared";

import type { ActorWriteAuthUser } from "../actor-identity.ts";
import { GIT_CREDENTIAL_PATH, readGitCredentialGrant } from "../git-credential-grant.ts";
import { triggerTraits } from "../trigger-traits.ts";

export interface GitCredentialRouteInput {
  /** The GitLab OAuth encryption key; absent means grants were never issued, so the route stays unregistered. */
  key: Buffer | undefined;
  getTask(id: string): Promise<Task | undefined>;
  authenticateUserId(gitlabUserId: number): Promise<ActorWriteAuthUser | undefined>;
  hasWriteScope(user: Pick<ActorWriteAuthUser, "scopes">): boolean;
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
 * The grant only says "task X may act as user Y"; this route re-checks both
 * against the task row so a grant outlives neither its run nor a change of
 * actor. Every failure is a bare status with no detail: the caller is an
 * askpass script that falls back to the launch-time token either way.
 */
export function registerGitCredentialRoute(fastify: FastifyInstance, input: GitCredentialRouteInput): void {
  const key = input.key;
  if (!key) return;
  fastify.get(GIT_CREDENTIAL_PATH, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const header = request.headers.authorization;
    const candidate = typeof header === "string" && header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
    const grant = readGitCredentialGrant(candidate, key, input.now?.() ?? new Date());
    if (!grant) return reply.code(401).send({ error: "Invalid git credential grant" });
    const now = () => input.now?.() ?? new Date();
    // Re-checked after the GitLab round trip too: the run can end or be
    // reclaimed by another worker while authenticateUserId refreshes.
    const grantStillLive = async (): Promise<boolean> => {
      const task = await input.getTask(grant.taskId);
      const actor = task ? task.approvalActor ?? task.triggerActor : undefined;
      return Boolean(
        task &&
        task.status === "RUNNING" &&
        triggerTraits(task.trigger).pushesFromContainer &&
        actor?.gitlabUserId === grant.gitlabUserId &&
        task.runOwner === grant.runOwner &&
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
    if (!user || !input.hasWriteScope(user)) {
      return reply.code(403).send({ error: "Actor GitLab authorization is unavailable" });
    }
    if (!(await grantStillLive())) {
      return reply.code(403).send({ error: "Git credential grant is no longer valid" });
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
