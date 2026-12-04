import { addAbortListener } from "node:events";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { DockerPrivateEvidenceIdentity } from "@ci-agent/runner/src/docker-private-evidence.ts";

import type { createDockerQuestionResponsesGrants } from "./docker-question-responses.ts";
import type { DockerQuestionScope } from "./question-task-postgres.ts";

const maxRequestBytes = 128 * 1024;
const maxRequestTimeMs = 120_000;

function rejectExternalInput(_key: string, value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value) && "type" in value &&
      ["item_reference", "input_file", "input_image", "input_audio"].includes(String(value.type))) {
    throw new Error("Private question relay requires text evidence");
  }
  return value;
}

async function readPayload(request: IncomingMessage) {
  if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] ?? "")) return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const buffer of request.iterator({ destroyOnReturn: false })) {
    size += buffer.length;
    if (size > maxRequestBytes) return;
    chunks.push(buffer);
  }
  const body = JSON.parse(Buffer.concat(chunks, size).toString("utf8"), rejectExternalInput);
  if (!body || typeof body !== "object" || Array.isArray(body) || body.model !== "gpt-6.2-sol" ||
      body.previous_response_id != null || body.conversation != null || body.prompt != null || body.background === true ||
      (body.tools !== undefined && (!Array.isArray(body.tools) ||
       body.tools.some((tool: { type?: unknown; name?: unknown } | null) =>
         tool?.type !== "function" || tool.name !== "update_plan")))) return;
  return JSON.stringify({ ...body, store: false });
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
  upstreamAuthorization: string;
}) {
  const upstreamUrl = new URL(options.upstream);
  const localHttp = upstreamUrl.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(upstreamUrl.hostname);
  if ((!localHttp && upstreamUrl.protocol !== "https:") || upstreamUrl.pathname !== "/v1/responses" ||
      upstreamUrl.username || upstreamUrl.password || upstreamUrl.search || upstreamUrl.hash ||
      !/^Bearer [!-~]{1,4096}$/.test(options.upstreamAuthorization)) {
    throw new Error("Invalid private question Responses upstream");
  }
  const closing = new AbortController();
  let identity: Readonly<DockerPrivateEvidenceIdentity> | undefined;
  let lifetime: AbortSignal | undefined;
  let active: Promise<void> | undefined;
  let revokeResult: Promise<void> | undefined;

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (request.url !== "/v1/responses") return reject(response, 404);
    if (request.method !== "POST") return reject(response, 405);
    const bearer = /^Bearer (dq1\.[A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
    if (!identity || !bearer || !lifetime || lifetime.aborted) return reject(response, 401);
    const client = new AbortController();
    const onClose = () => client.abort();
    response.once("close", onClose);
    const signal = AbortSignal.any([client.signal, lifetime]);
    let finish: (() => void) | undefined;
    const abortBody = addAbortListener(signal, () => {
      if (!request.complete) request.destroy();
    });
    try {
      let body: string | undefined;
      try {
        body = await readPayload(request);
      } catch {
        return reject(response, 400);
      }
      if (!body) return reject(response, 400);
      let allowed: boolean;
      try {
        allowed = await options.grants.verifyResponses(options.scope, identity, bearer, signal);
      } catch {
        return reject(response, 401);
      }
      if (!allowed || signal.aborted) return reject(response, 401);
      signal.throwIfAborted();
      if (active) return reject(response, 409);
      active = new Promise<void>(resolve => { finish = resolve; });
      const upstream = await fetch(upstreamUrl, {
        method: "POST", redirect: "error", signal, body,
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
          Authorization: options.upstreamAuthorization,
        },
      });
      const contentType = upstream.headers.get("content-type")?.split(";", 1)[0];
      if (!upstream.ok || !upstream.body || !["text/event-stream", "application/json"].includes(contentType ?? "")) {
        await upstream.body?.cancel();
        return reject(response, 502);
      }
      response.writeHead(200, { "Content-Type": contentType!, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      await pipeline(Readable.fromWeb(upstream.body as NodeReadableStream<Uint8Array>), response, { signal });
    } catch {
      reject(response, 502);
    } finally {
      response.off("close", onClose);
      abortBody[Symbol.dispose]();
      if (finish) {
        finish();
        active = undefined;
      }
    }
  }

  return {
    handle,
    async authorizeResponses(claim: Readonly<DockerPrivateEvidenceIdentity>, signal: AbortSignal) {
      const invocation = AbortSignal.any([closing.signal, AbortSignal.timeout(maxRequestTimeMs)]);
      const grant = await options.grants.authorize(options.scope, claim, AbortSignal.any([signal, invocation]));
      if (!grant) return null;
      identity = { ...claim };
      lifetime = invocation;
      return {
        bearer: grant.bearer,
        revoke() {
          return revokeResult ??= (async () => {
            closing.abort();
            await active;
            await grant.revoke();
          })();
        },
      };
    },
  };
}
