import { privateQuestionRequest, reviewResponse, type NextQuestionPrompt } from "./question-reads.ts";
import { questionModelFailure, type QuestionFailureReason } from "./ask-store.ts";
import type { ReviewQuestionImage } from "../../review-question-images.ts";
import type { NativeCodexModelAuthorization } from "../../agents/codex/native-oauth-gateway.ts";
import { normalizePrivateQuestionStream } from "./substrate-question-stream.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { addAbortListener } from "node:events";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { DockerPrivateEvidenceIdentity } from "@ci-agent/runner/src/docker-private-evidence.ts";

import type { createDockerQuestionResponsesGrants } from "./docker-question-responses.ts";
import type { DockerQuestionScope } from "./question-task-postgres.ts";

const maxPromptBytes = 128 * 1024;
// JSON can encode each prompt byte as a six-byte escape. Leave room for the
// bounded model envelope as well as the raw business input.
const maxRequestBytes = 1024 * 1024;
const maxRequestTimeMs = 120_000;

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function normalizeTextInput(input: unknown) {
  if (typeof input === "string") return Buffer.byteLength(input) <= maxPromptBytes ? input : undefined;
  if (!Array.isArray(input)) return;
  const planCalls = new Set<string>();
  const items: Array<Record<string, unknown>> = [];
  for (const item of input) {
    if (!record(item)) return;
    if ((item.type === undefined || item.type === "message") &&
        typeof item.role === "string" && ["system", "developer", "assistant", "user"].includes(item.role)) {
      const parts = typeof item.content === "string" ? [{ type: "input_text", text: item.content }] : item.content;
      if (!Array.isArray(parts)) return;
      const content = [];
      let promptBytes = 0;
      for (const part of parts) {
        if (!record(part)) return;
        if (part.type === "input_text" && typeof part.text === "string") {
          if (item.role === "user") {
            promptBytes += Buffer.byteLength(part.text);
            if (promptBytes > maxPromptBytes) return;
          }
          content.push({ type: "input_text", text: part.text });
        } else if (part.type === "output_text" && typeof part.text === "string") {
          content.push({ type: "output_text", text: part.text, annotations: [] });
        } else if (part.type === "refusal" && typeof part.refusal === "string") {
          content.push({ type: "refusal", refusal: part.refusal });
        } else return;
      }
      items.push({ type: "message", role: item.role, content });
    } else if (typeof item.call_id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(item.call_id)) {
      if (item.type === "function_call" && item.name === "update_plan" && typeof item.arguments === "string" &&
          !planCalls.has(item.call_id)) {
        planCalls.add(item.call_id);
        items.push({ type: item.type, name: item.name, call_id: item.call_id, arguments: item.arguments });
      } else if (item.type === "function_call_output" && typeof item.output === "string" && planCalls.delete(item.call_id)) {
        items.push({ type: item.type, call_id: item.call_id, output: item.output });
      } else return;
    } else return;
  }
  return items;
}

async function readPayload(request: IncomingMessage, stateless?: { model: string; inputSha256: string; images?: ReviewQuestionImage[]; oauth?: true }) {
  if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] ?? "")) return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const buffer of request.iterator({ destroyOnReturn: false })) {
    size += buffer.length;
    if (size > maxRequestBytes) return;
    chunks.push(buffer);
  }
  const body = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  if (stateless) {
    if (!record(body) || Object.keys(body).length !== 3 || body.model !== stateless.model ||
        body.store !== false || typeof body.input !== "string" || Buffer.byteLength(body.input) > maxPromptBytes ||
        createHash("sha256").update(body.input).digest("hex") !== stateless.inputSha256) return;
    // The container supplies only the authenticated prompt. Attach the pinned private bytes on the host.
    return JSON.stringify(privateQuestionRequest(stateless.model, body.input, stateless.images, Boolean(stateless.oauth)));
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || body.model !== "gpt-6.2-sol" ||
      body.previous_response_id != null || body.conversation != null || body.prompt != null || body.background === true ||
      (body.tools !== undefined && (!Array.isArray(body.tools) ||
       body.tools.some((tool: { type?: unknown; name?: unknown } | null) =>
         tool?.type !== "function" || tool.name !== "update_plan")))) return;
  const input = normalizeTextInput(body.input);
  if (input === undefined) return;
  // Do not request opaque continuation state from the upstream.
  delete body.include;
  return JSON.stringify({ ...body, input, store: false });
}

function reject(response: ServerResponse, status: number) {
  if (response.destroyed) return;
  if (response.headersSent) response.destroy();
  else response.writeHead(status, { "Cache-Control": "no-store", Connection: "close" }).end();
}

/** Attach to a dedicated listener that is reachable only from the private
 * Docker evidence network. The host chooses the upstream and its credential. */
export function createDockerQuestionResponsesRelay(options: {
  scope: DockerQuestionScope;
  grants: ReturnType<typeof createDockerQuestionResponsesGrants>;
  upstream: URL;
  upstreamAuthorization: string | ((signal: AbortSignal) => Promise<string | NativeCodexModelAuthorization | undefined>);
  fetchUpstream?: typeof fetch;
  stateless?: { model: string; images?: ReviewQuestionImage[]; reads?: NextQuestionPrompt; oauth?: true };
}) {
  const oauth = Boolean(options.stateless?.oauth);
  const upstreamUrl = new URL(oauth ? "https://chatgpt.com/backend-api/codex/responses" : options.upstream);
  const upstreamAuthorization = options.upstreamAuthorization;
  const fetchUpstream = options.fetchUpstream ?? fetch;
  const validAuthorization = (value: string) => /^Bearer [!-~]{1,4096}$/.test(value);
  const statelessModel = options.stateless?.model;
  const localHttp = upstreamUrl.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(upstreamUrl.hostname);
  if ((!localHttp && upstreamUrl.protocol !== "https:") || (!oauth && upstreamUrl.pathname !== "/v1/responses") ||
      (oauth && !options.stateless?.reads) ||
      upstreamUrl.username || upstreamUrl.password || upstreamUrl.search || upstreamUrl.hash ||
      (typeof upstreamAuthorization === "string" && !validAuthorization(upstreamAuthorization)) ||
      (statelessModel !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(statelessModel))) {
    throw new Error("Invalid private question Responses upstream");
  }
  const closing = new AbortController();
  let binding: { identity: Readonly<DockerPrivateEvidenceIdentity>; bearer: Buffer } | undefined;
  let lifetime: AbortSignal | undefined;
  let active = false;
  let forwarding: Promise<void> | undefined;
  let revokeResult: Promise<void> | undefined;
  let modelFailure: QuestionFailureReason | undefined;

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (request.url !== "/v1/responses") return reject(response, 404);
    if (request.method !== "POST") return reject(response, 405);
    const bearer = /^Bearer (dq1\.[A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
    const owned = binding;
    if (!owned || !bearer || closing.signal.aborted ||
        !timingSafeEqual(Buffer.from(bearer), owned.bearer)) return reject(response, 401);
    if (active) return reject(response, 409);
    const client = new AbortController();
    const onClose = () => client.abort();
    response.once("close", onClose);
    // The native execution budget starts with its first request, not grant issuance.
    lifetime ??= AbortSignal.timeout(maxRequestTimeMs);
    const signal = AbortSignal.any([client.signal, closing.signal, lifetime]);
    active = true;
    let finishForwarding: (() => void) | undefined;
    const abortBody = addAbortListener(signal, () => {
      if (!request.complete) request.destroy();
    });
    const authorized = async () => {
      try {
        return !signal.aborted && await options.grants.verifyResponses(options.scope, owned.identity, bearer, signal);
      } catch {
        return false;
      }
    };
    try {
      if (!await authorized() || signal.aborted) return reject(response, 401);
      let body: string | undefined;
      try {
        body = await readPayload(request, statelessModel === undefined ? undefined : {
          model: statelessModel, inputSha256: owned.identity.inputSha256, images: options.stateless?.images, oauth: options.stateless?.oauth,
        });
      } catch {
        return reject(response, 400);
      }
      if (!body) return reject(response, 400);
      for (;;) {
        if (!await authorized() || signal.aborted) return reject(response, 401);
        const authorization = typeof upstreamAuthorization === "string"
          ? upstreamAuthorization : await upstreamAuthorization(signal);
        if (!authorization || oauth !== (typeof authorization !== "string") || signal.aborted) return reject(response, 401);
        const bearer = typeof authorization === "string" ? authorization : "Bearer " + authorization.bearer;
        if (!validAuthorization(bearer)) return reject(response, 401);
        const headers = new Headers({
          "Content-Type": "application/json",
          Accept: oauth ? "text/event-stream" : statelessModel === undefined ? "text/event-stream, application/json" : "application/json",
          Authorization: bearer,
        });
        if (typeof authorization !== "string" && authorization.accountId) headers.set("chatgpt-account-id", authorization.accountId);
        forwarding = new Promise<void>(resolve => { finishForwarding = resolve; });
        modelFailure = undefined;
        const upstream: Response = await fetchUpstream(upstreamUrl, {
          method: "POST", redirect: "error", signal, body, headers,
        });
        const contentType = upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
        const acceptedTypes = oauth ? ["text/event-stream", "", "text/plain", "application/octet-stream"]
          : statelessModel === undefined ? ["text/event-stream", "application/json"] : ["application/json"];
        if (!upstream.ok || upstream.redirected || !upstream.body || !acceptedTypes.includes(contentType)) {
          if (!signal.aborted) modelFailure = await questionModelFailure(upstream, oauth, signal);
          await upstream.body?.cancel();
          return reject(response, 502);
        }
        const stream = oauth ? await normalizePrivateQuestionStream(upstream.body, signal, headers) : upstream.body;
        if (!stream) return reject(response, 502);
        const reads = options.stateless?.reads;
        const result = reads ? await reviewResponse(stream, oauth, reads, signal, oauth) : { stream };
        if ("prompt" in result && result.prompt) {
          const images = options.stateless?.images;
          finishForwarding?.();
          forwarding = undefined;
          body = JSON.stringify(privateQuestionRequest(statelessModel!, result.prompt, images, oauth));
          continue;
        }
        response.writeHead(200, { "Content-Type": oauth ? "application/json" : contentType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        await pipeline(Readable.fromWeb(result.stream as NodeReadableStream<Uint8Array>), response, { signal });
        return;
      }
    } catch {
      reject(response, 502);
    } finally {
      response.off("close", onClose);
      abortBody[Symbol.dispose]();
      finishForwarding?.();
      forwarding = undefined;
      active = false;
    }
  }

  return {
    handle,
    get modelFailure() { return modelFailure; },
    async authorizeResponses(claim: Readonly<DockerPrivateEvidenceIdentity>, signal: AbortSignal) {
      const grant = await options.grants.authorize(options.scope, claim, AbortSignal.any([signal, closing.signal]));
      if (!grant) return null;
      binding = { identity: { ...claim }, bearer: Buffer.from(grant.bearer) };
      return {
        bearer: grant.bearer,
        revoke() {
          return revokeResult ??= (async () => {
            closing.abort();
            binding = undefined;
            // An unfinished authorization cannot send anything after abort.
            // Wait only for actual upstream I/O before allowing settlement.
            await forwarding;
            await grant.revoke();
          })();
        },
      };
    },
  };
}
