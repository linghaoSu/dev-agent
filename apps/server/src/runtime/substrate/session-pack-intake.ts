import { createReadStream } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { FastifyInstance } from "fastify";
import type { GitLabClient } from "@ci-agent/gitlab";
import type { TaskStore } from "../../store.ts";
import type { WorkspaceProvider } from "../../workspace.ts";
import { withSessionCheckoutPack } from "./review-checkout-pack.ts";
import { substrateActorVerifier } from "./review-intake.ts";
import type { SubstrateActorIdentity } from "./review-receipt.ts";
import { SUBSTRATE_SESSION_AUDIENCE } from "./session-boot-intake.ts";
import type { SessionPackLease } from "./session-pack-lease.ts";

interface Dependencies {
  issuer: string;
  key?: Parameters<typeof substrateActorVerifier>[1];
  lease(actor: SubstrateActorIdentity): Promise<SessionPackLease | undefined>;
  authorizeOwner(lease: SessionPackLease): Promise<boolean>;
  store: Pick<TaskStore, "getTask">;
  workspace: Pick<WorkspaceProvider, "prepareVerifiedViewEvidence">;
  gitlab: Pick<GitLabClient, "getProject" | "getMergeRequest">;
}

// Only register when at least one Session template uses a bounded checkout.
// The caller cannot select the repository, review task, opening or revision.
export function registerSessionPackIntake(app: FastifyInstance, deps: Dependencies) {
  const verify = substrateActorVerifier(deps.issuer, deps.key, SUBSTRATE_SESSION_AUDIENCE);
  const active = new Set<string>();
  const cooldown = new Map<string, number>();
  app.get("/internal/substrate/session/checkout.pack", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (request.url.includes("?")) return reply.code(404).send();
    const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
    const actor = token && await verify(token, reply.raw);
    if (!token || !actor) return reply.code(401).send();
    const lease = await deps.lease(actor);
    if (!lease) return reply.code(404).send();
    const { sessionId, projectId } = lease;
    for (const [id, until] of cooldown) if (until <= performance.now()) cooldown.delete(id);
    if (active.size || cooldown.has(sessionId) || cooldown.size >= 128) {
      return reply.header("retry-after", "10").code(429).send();
    }
    active.add(sessionId);
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once("close", abort);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(130_000)]);
    try {
      const authorize = async (budget: AbortSignal) => {
        if (!await deps.authorizeOwner(lease)) return false;
        const [project, mr] = await Promise.all([
          deps.gitlab.getProject(projectId, budget), deps.gitlab.getMergeRequest(projectId, lease.mergeRequestIid, budget),
        ]);
        if (project.id !== projectId || project.archived || project.path_with_namespace !== lease.projectPath
          || mr.iid !== lease.mergeRequestIid || mr.state !== "opened" || mr.project_id !== projectId
          || mr.source_project_id !== projectId || mr.target_project_id !== projectId
          || mr.source_branch !== lease.sourceBranch || mr.target_branch !== lease.targetBranch
          || mr.diff_refs?.base_sha !== lease.baseSha || mr.diff_refs.head_sha !== lease.headSha
          || (mr.sha && mr.sha !== lease.headSha)) return false;
        const ok = isDeepStrictEqual(actor, await verify(token, reply.raw))
          && isDeepStrictEqual(lease, await deps.lease(actor));
        budget.throwIfAborted();
        return ok;
      };
      const task = await deps.store.getTask(lease.taskId);
      if (!task || !await authorize(signal)) return reply.code(404).send();
      await withSessionCheckoutPack(task, lease, deps.workspace, signal, async ({ path, size }, budget) => {
        if (!await authorize(budget)) {
          await reply.code(404).send();
          return;
        }
        await reply.type("application/octet-stream").header("content-length", size)
          .send(createReadStream(path, { signal: budget }));
      });
    } catch {
      if (!reply.sent && !reply.raw.headersSent && !reply.raw.destroyed) return reply.code(503).send();
      if (!reply.raw.writableEnded) reply.raw.destroy();
    } finally {
      reply.raw.off("close", abort);
      cooldown.set(sessionId, performance.now() + 10_000);
      active.delete(sessionId);
    }
  });
}
