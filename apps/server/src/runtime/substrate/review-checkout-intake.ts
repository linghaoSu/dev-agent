import { createReadStream } from "node:fs";
import { PassThrough } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import type { FastifyInstance } from "fastify";
import type { GitLabClient } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import type { TaskStore } from "../../store.ts";
import type { WorkspaceProvider } from "../../workspace.ts";
import type { ScopedMrImplementation } from "./review-config.ts";
import { LargeReviewBusy, streamLargeReviewCheckoutPack, withReviewCheckoutPack } from "./review-checkout-pack.ts";
import type { substrateActorVerifier } from "./review-intake.ts";
import { substrateRunId, type AdditionalReviewProject, type SubstrateReviewReceipts } from "./review-receipt.ts";

interface CheckoutDependencies {
  verify: ReturnType<typeof substrateActorVerifier>;
  receipts: Pick<SubstrateReviewReceipts, "checkoutLease">;
  tasks: Pick<TaskStore, "getTask">;
  workspace: Pick<WorkspaceProvider, "prepareVerifiedViewEvidence">;
  gitlab: Pick<GitLabClient, "getProject" | "getMergeRequest">;
  gitlabOrigin: string;
  projects: readonly (AdditionalReviewProject & {
    largeReviewScratch?: string;
    scopedMrImplementation?: ScopedMrImplementation;
    matchesTemplate(task: Task, version: string, signal: AbortSignal): Promise<boolean>;
  })[];
}

// Register only for templates whose checkout uses the intake and has no GitLab egress.
export function registerReviewCheckoutIntake(app: FastifyInstance, deps: CheckoutDependencies) {
  if (!deps.projects.length) return;
  const active = new Set<string>();
  const cooldown = new Map<string, number>();
  app.get<{ Params: { runId: string } }>("/internal/substrate/runs/:runId/checkout.pack",
    { exposeHeadRoute: false }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
      const actor = token && await deps.verify(token, reply.raw);
      if (!token || !actor) return reply.code(401).send();
      const run = substrateRunId.safeParse(request.params.runId);
      if (!run.success || request.url.includes("?")) return reply.code(404).send();
      const runId = run.data;
      const busy = () => reply.header("retry-after", "10").code(429).send();
      const lease = await deps.receipts.checkoutLease(runId, actor);
      if (!lease) return reply.code(404).send();
      const project = deps.projects.find(p => p.id === lease.projectId && p.pathWithNamespace === lease.projectPath);
      if (!project || lease.repositoryUrl !== deps.gitlabOrigin + "/" + project.pathWithNamespace + ".git") {
        return reply.code(404).send();
      }
      if (request.headers["x-checkout-budget"] !== (project.largeReviewScratch ? "large" : undefined)) {
        return reply.code(404).send();
      }
      for (const [id, until] of cooldown) if (!active.has(id) && until <= performance.now()) cooldown.delete(id);
      if (active.size >= 2 || active.has(runId) || cooldown.size >= 128 || cooldown.has(runId)) return busy();
      active.add(runId);
      let revoked = false;
      const controller = new AbortController();
      const closed = () => controller.abort();
      reply.raw.once("close", closed);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(130_000)]);
      try {
        const task = await deps.tasks.getTask(runId);
        if (!task || task.runOwner !== lease.runOwner || task.mergeRequest?.targetBranch !== lease.targetBranch
          || (task.trigger === "MR_UPDATED_REVIEW" && !project.allowUpdatedReview)
          || !await project.matchesTemplate(task, lease.templateVersion, signal)) return reply.code(404).send();
        const scoped = project.scopedMrImplementation;
        const authorize = async (budget: AbortSignal) => {
          const [identity, mr] = await Promise.all([deps.gitlab.getProject(project.id, budget),
            deps.gitlab.getMergeRequest(project.id, lease.mergeRequestIid, budget)]);
          if (identity.id !== project.id || identity.archived || identity.path_with_namespace !== project.pathWithNamespace
            || mr.project_id !== project.id || mr.iid !== lease.mergeRequestIid || mr.state !== "opened"
            || mr.source_project_id !== project.id || mr.target_project_id !== project.id
            || (task.trigger === "MR_UPDATED_REVIEW" && mr.source_branch !== task.mergeRequest!.sourceBranch)
            || (scoped && (mr.draft !== true || mr.source_branch !== scoped.sourceBranch))
            || mr.target_branch !== lease.targetBranch
            || (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" ? lease.headSha : mr.diff_refs?.base_sha) !== lease.baseSha
            || mr.diff_refs?.head_sha !== lease.headSha || (mr.sha && mr.sha !== lease.headSha)) return;
          const current = await deps.verify(token, reply.raw);
          if (!isDeepStrictEqual(actor, current)
            || !isDeepStrictEqual(lease, await deps.receipts.checkoutLease(runId, actor))) return;
          budget.throwIfAborted();
          return { project: { id: project.id, pathWithNamespace: project.pathWithNamespace }, taskId: runId, runId, mergeRequestIid: lease.mergeRequestIid,
            sourceProjectId: mr.source_project_id, targetProjectId: mr.target_project_id,
            ...(scoped && { scopedMrImplementation: scoped }),
            headSha: lease.headSha, baseSha: lease.baseSha };
        };
        cooldown.set(runId, performance.now() + 10_000);
        const scope = await authorize(signal);
        if (!scope) return reply.code(404).send();
        if (project.largeReviewScratch) {
          let checked = false;
          let sent: Promise<unknown> | undefined;
          await streamLargeReviewCheckoutPack(task, scope, deps.workspace, signal, project.largeReviewScratch,
            async (bound, budget) => {
              // Reuse the just-completed authorization until the first await
              // in the producer. Re-read all live state before transmission.
              revoked = !isDeepStrictEqual(bound, checked ? await authorize(budget) : scope);
              checked = true;
              return !revoked;
            }, ({ size, sha256 }) => {
              const stream = new PassThrough({ highWaterMark: 64 * 1024 });
              sent = Promise.resolve(reply.type("application/octet-stream").header("content-length", size)
                .header("x-checkout-sha256", sha256).send(stream));
              void sent.catch(closed);
              return stream;
            });
          await sent;
          return;
        }
        await withReviewCheckoutPack(task, scope, deps.workspace, signal, async ({ path, size }, budget) => {
          if (!await authorize(budget)) {
            await reply.code(404).send();
            return;
          }
          await reply.type("application/octet-stream").header("content-length", size)
            .send(createReadStream(path, { signal: budget }));
        });
      } catch (error) {
        if (!reply.sent && !reply.raw.headersSent && !reply.raw.destroyed) {
          if (error instanceof LargeReviewBusy) return busy();
          return reply.code(revoked ? 404 : 503).send();
        }
        if (!reply.raw.writableEnded) reply.raw.destroy();
      } finally {
        reply.raw.off("close", closed);
        if (cooldown.has(runId)) cooldown.set(runId, performance.now() + 10_000);
        active.delete(runId);
      }
    });
}
