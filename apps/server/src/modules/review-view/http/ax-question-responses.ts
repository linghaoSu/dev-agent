import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { FastifyInstance } from "fastify";

import type { ModelUpstream } from "../../../outbound-http.ts";
import { matchPrivateReviewQuestionPrompt } from "../../../review-question-prompt.ts";
import type { TaskStore } from "../../../store.ts";
import { createPrivateQuestionApiKeyAccess, type PrivateQuestionApiKeyDeps } from "../question-api-key.ts";
import { readAuthorizedPrivateQuestionEvidence, type PrivateQuestionEvidenceAccess } from "../question-evidence.ts";
import type { postgresAxPrivateQuestionGrants } from "../question-task-postgres.ts";

export const axPrivateQuestionResponsesPath = "/proxy/private-questions/:taskId/v1/responses";

function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function registerAxPrivateQuestionResponses(app: FastifyInstance, deps: PrivateQuestionApiKeyDeps & {
  projectAccess: PrivateQuestionEvidenceAccess["projectAccess"];
  store: Pick<TaskStore, "getTask">;
  grants: Pick<ReturnType<typeof postgresAxPrivateQuestionGrants>, "load" | "consume">;
  modelUpstream: Pick<ModelUpstream, "fetch">;
}) {
  const { authenticate, authorize } = createPrivateQuestionApiKeyAccess(deps);
  const access = { ...deps, userAuth: { authenticateUserId: authenticate } };
  app.post<{ Params: { taskId: string } }>(axPrivateQuestionResponsesPath, {
    bodyLimit: 256,
  }, async (request, reply) => {
    const { taskId } = request.params;
    const token = /^Bearer (aq1\.[A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
    reply.header("cache-control", "no-store");
    if (!token || request.body !== undefined) return reply.code(401).send();
    const disconnected = new AbortController();
    const onClose = () => disconnected.abort();
    reply.raw.once("close", onClose);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(120_000)]);
    try {
      const fingerprint = sha256(token);
      const binding = await deps.grants.load(taskId, fingerprint);
      const task = binding && await deps.store.getTask(taskId);
      if (!binding || !task?.privateReviewQuestion || task.project.id !== binding.selection.projectId) {
        return reply.code(401).send();
      }
      const evidence = await readAuthorizedPrivateQuestionEvidence(access, {
        task, gitlabUserId: binding.gitlabUserId, selection: binding.selection, signal,
        stillCurrent: async () => Boolean(await deps.grants.load(taskId, fingerprint)),
      });
      if (evidence === undefined) return reply.code(401).send();
      const prompt = matchPrivateReviewQuestionPrompt(binding, evidence, task.outputLocale, binding.grant.promptSha256);
      if (!prompt || Buffer.byteLength(prompt) > 128 * 1024) {
        return reply.code(401).send();
      }
      const authorization = await authorize({
        gitlabUserId: binding.gitlabUserId, projectId: task.project.id, credentialId: binding.credentialId,
      }, signal);
      if (!authorization || signal.aborted || !await deps.grants.consume(taskId, binding) || signal.aborted) {
        return reply.code(401).send();
      }
      const upstream = await deps.modelUpstream.fetch(new URL("https://api.openai.com/v1/responses"), {
        method: "POST", redirect: "error", signal, headers: {
          authorization, "content-type": "application/json", accept: "application/json",
        },
        body: JSON.stringify({ model: binding.model, input: prompt, store: false }),
      });
      if (!upstream.ok || !upstream.body || upstream.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
        await upstream.body?.cancel();
        return reply.code(502).send();
      }
      return reply.type("application/json").send(Readable.fromWeb(upstream.body as NodeReadableStream<Uint8Array>));
    } catch {
      return reply.code(502).send();
    }
  });
}
