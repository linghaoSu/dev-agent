import { isDeepStrictEqual } from "node:util";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { CODEX_EVIDENCE_MODEL } from "@ci-agent/runner/src/agents/codex.ts";
import { createTaskRedactor } from "@ci-agent/shared";
import { substrateActorVerifier } from "../../runtime/substrate/review-intake.ts";
import { isManagerPublicKey, verifyPrivateQuestionProof } from "../../runtime/substrate/review-manager-proof.ts";
import { substrateRunId } from "../../runtime/substrate/review-receipt.ts";
import type { createLiveAnswerBridge } from "../../runtime/substrate/live-answer-bridge.ts";
import type { QuestionFailureReason } from "./ask-store.ts";
import type { createSubstrateQuestionAccess } from "./substrate-question-access.ts";
import type { postgresSubstrateQuestions } from "./substrate-question-postgres.ts";

import { PRIVATE_QUESTION_AUDIENCE } from "../../runtime/substrate/private-question-template.ts";
export { PRIVATE_QUESTION_AUDIENCE };
const prefix = "/internal/substrate/private-question";
const key = z.object({ publicKey: z.string().refine(isManagerPublicKey) }).strict();
const inputSha256 = z.string().regex(/^[a-f0-9]{64}$/);
const sequence = z.number().int().min(1).max(4);
const direction = z.discriminatedUnion("op", [
  z.object({ op: z.literal("poll"), inputSha256, sequence }).strict(),
  z.object({ op: z.literal("take"), inputSha256, sequence, ticket: z.string().uuid() }).strict(),
  z.object({ op: z.literal("model"), inputSha256, sequence, ticket: z.string().uuid() }).strict(),
  z.object({ op: z.literal("confirm"), inputSha256, sequence, ticket: z.string().uuid() }).strict(),
]);
const result = z.discriminatedUnion("status", [
  z.object({ inputSha256, status: z.literal("completed"), applied: sequence.optional(), answer: z.string().max(24_000).trim().min(1) }).strict(),
  z.object({ inputSha256, status: z.literal("failed") }).strict(),
]);

type Dependencies = {
  issuer: string;
  directions?: Pick<ReturnType<typeof postgresSubstrateQuestions>, "directionTicket" | "takeDirection" | "confirmDirection" | "consumeDirection">;
  turns?: ReturnType<typeof createLiveAnswerBridge>;
  store: Pick<ReturnType<typeof postgresSubstrateQuestions>, "read" | "bind" | "consume" | "stage" | "recordModelFailure">;
  access: Pick<ReturnType<typeof createSubstrateQuestionAccess>, "prompt" | "responses"> &
    Partial<Pick<ReturnType<typeof createSubstrateQuestionAccess>, "directedResponses">>;
};

function decode(raw: Buffer): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
  catch { return; }
}

export function registerPrivateQuestionIntake(app: FastifyInstance, { issuer, store, access, turns, directions }: Dependencies,
  getKey?: Parameters<typeof substrateActorVerifier>[1]) {
  const verify = substrateActorVerifier(issuer, getKey, PRIVATE_QUESTION_AUDIENCE);
  const closing = new AbortController();
  void app.register(async route => {
    route.addHook("preClose", async () => { closing.abort(); });
    route.removeContentTypeParser("application/json");
    route.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    route.setErrorHandler((error, _request, reply) => {
      reply.header("cache-control", "no-store").code(error.statusCode === 413 ? 413 : 503).send();
    });

    async function authorize(request: FastifyRequest, reply: FastifyReply, kind: "input" | "responses" | "result" | "direction") {
      const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
      if (!token) return;
      const actor = await verify(token, reply.raw);
      if (!actor || !Buffer.isBuffer(request.body)) return;
      const runId = kind === "input" ? undefined : substrateRunId.safeParse((request.params as { runId: string }).runId).data;
      if (kind !== "input" && !runId) return;
      const read = async (id?: string) => await turns?.read(actor, id) ?? await store.read(actor, id);
      const binding = await read(runId);
      if (!binding) return;
      if (kind !== "input") {
        const signature = request.headers["x-ci-agent-signature"];
        if (!binding.publicKey || !binding.inputSha256 || typeof signature !== "string" ||
            !verifyPrivateQuestionProof(binding.publicKey, binding.runId, actor.uid, { rawBody: request.body, signature }, kind)) return;
      }
      const disconnected = new AbortController();
      reply.raw.once("close", () => disconnected.abort());
      const remaining = Math.min(Date.parse(binding.deadline) - Date.now(), 120_000);
      if (!(remaining > 0) || reply.raw.destroyed) return;
      const signal = AbortSignal.any([closing.signal, disconnected.signal, AbortSignal.timeout(remaining),
        ...("kind" in binding ? [binding.signal] : [])]);
      const authenticated = async () => !signal.aborted && isDeepStrictEqual(actor, await verify(token, reply.raw));
      const current = async () => await authenticated() && isDeepStrictEqual(binding, await read(binding.runId)) && !signal.aborted;
      const record = "kind" in binding ? undefined : (reason: QuestionFailureReason) =>
        store.recordModelFailure(binding, reason).catch(() => false);
      return { token, binding, signal, current, authenticated, record, body: decode(request.body) };
    }

    route.post(prefix + "/input", { bodyLimit: 1024, logLevel: "silent" }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      const context = await authorize(request, reply, "input");
      if (!context) return reply.code(404).send();
      const { binding, current, signal, authenticated } = context;
      const payload = key.safeParse(context.body);
      if (!payload.success || binding.consumed || binding.staged ||
          (binding.publicKey && payload.data.publicKey !== binding.publicKey)) return reply.code(403).send();
      // Existing Actors send the exact same key body. Do not interpret an
      // advertised capability as permission to steer an API key or public turn.
      const control = directions && access.directedResponses && !("kind" in binding) && binding.method === "oauth" &&
        binding.model === CODEX_EVIDENCE_MODEL && request.headers["x-ci-agent-private-control"] === "steer-v1" ? "steer-v1" : undefined;
      const input = await access.prompt(binding, current, signal);
      if (!input || !("kind" in binding
        ? await turns?.bind(binding, payload.data.publicKey, input.inputSha256)
        : await store.bind(binding, payload.data.publicKey, input.inputSha256, control)) ||
          !await authenticated() || signal.aborted) return reply.code(403).send();
      const { actor, runId, method, model, deadline } = binding;
      return reply.send({ ...(control ? { control } : {}), runId, actorUid: actor.uid, method, model, deadline, prompt: input.prompt, inputSha256: input.inputSha256 });
    });

    route.post(prefix + "/:runId/responses", { bodyLimit: 1024 * 1024, logLevel: "silent" }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      const context = await authorize(request, reply, "responses");
      if (!context) return reply.code(404).send();
      const { binding, current, signal } = context;
      if (binding.staged || binding.consumed) return reply.code(409).send();
      const response = await access.responses(binding, context.body, current, async () => {
        if ("kind" in binding) return turns!.consume(binding);
        const consumed = await store.consume(binding);
        if (consumed) binding.consumed = true;
        return consumed;
      }, signal,
        reason => app.log.warn({ reason }, "Private evidence response unavailable"), context.record);
      return forward(reply, response, context);
    });

    async function forward(reply: FastifyReply, response: Awaited<ReturnType<typeof access.responses>>,
      { signal, record }: NonNullable<Awaited<ReturnType<typeof authorize>>>) {
      if (!response) return reply.code(403).send();
      reply.hijack();
      reply.raw.writeHead(200, { "Content-Type": response.contentType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      try {
        await pipeline(Readable.fromWeb(response.stream as NodeReadableStream<Uint8Array>), reply.raw, { signal });
      } catch {
        reply.raw.destroy();
        if (signal.aborted && signal.reason?.name === "TimeoutError") await record?.("timeout");
      }
    }

    if (directions) route.post(prefix + "/:runId/direction", { bodyLimit: 1024, logLevel: "silent" }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      const context = await authorize(request, reply, "direction");
      if (!context || "kind" in context.binding) return reply.code(404).send();
      const { binding, current, signal } = context;
      const parsed = direction.safeParse(context.body);
      if (!parsed.success || parsed.data.inputSha256 !== binding.inputSha256) return reply.code(400).send();
      if (!binding.consumed || binding.staged) return reply.code(409).send();
      const action = parsed.data;
      // Empty polls neither reveal content nor perform a GitLab read. The
      // ticket itself cannot claim text without a second, distinct signature.
      if (action.op === "poll") {
        const ticket = await directions.directionTicket(binding, action.sequence);
        if (!ticket) return reply.code(204).send();
        if (!await current()) return reply.code(403).send();
        return reply.send({ ticket });
      }
      if (action.op === "model") {
        const response = await access.directedResponses?.(binding, current,
          () => directions.consumeDirection(binding, action.sequence, action.ticket), signal,
          reason => app.log.warn({ reason }, "Private evidence response unavailable"), context.record);
        return forward(reply, response, context);
      }
      const input = await access.prompt(binding, current, signal);
      if (!input || input.inputSha256 !== action.inputSha256 || !await current()) return reply.code(403).send();
      if (action.op === "confirm") {
        const accepted = await directions.confirmDirection(binding, action.sequence, action.ticket);
        return reply.code(accepted ? 204 : 409).send();
      }
      const command = await directions.takeDirection(binding, action.sequence, action.ticket);
      if (!command) return reply.code(409).send();
      if (!await current()) return reply.code(403).send();
      return reply.send(command);
    });

    route.put(prefix + "/:runId/result", { bodyLimit: 160 * 1024, logLevel: "silent" }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      const context = await authorize(request, reply, "result");
      if (!context) return reply.code(404).send();
      const { binding, current, signal } = context;
      const payload = result.safeParse(context.body);
      if (!payload.success || payload.data.inputSha256 !== binding.inputSha256) return reply.code(400).send();
      const applied = payload.data.status === "completed" ? payload.data.applied : undefined;
      if (applied && (!directions || "kind" in binding)) return reply.code(400).send();
      if (payload.data.status === "completed" && !binding.consumed) return reply.code(409).send();
      // A turn cannot issue input again after consumption. The exchange checks
      // the live note, grant, credential and claim in stage() before accepting.
      const evidence = "kind" in binding ? await current() : await access.prompt(binding, current, signal);
      if (!evidence || signal.aborted) return reply.code(403).send();
      const outcome = payload.data.status === "failed" ? { status: "failed" as const }
        : { status: "completed" as const, answer: createTaskRedactor({ secrets: [context.token] }).redact(payload.data.answer) };
      const accepted = "kind" in binding
        ? await turns?.stage(binding, outcome.status === "failed" ? null : outcome.answer)
        : await store.stage(binding, outcome, applied);
      return reply.code(accepted ? 204 : 409).send();
    });
  });
}
