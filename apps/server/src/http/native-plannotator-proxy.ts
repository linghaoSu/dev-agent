import { isPlannotatorAssetPath, rewritePlannotatorAssets } from "../plannotator-assets.ts";
import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config.ts";
import { planHash } from "../plan-artifacts.ts";
import type { NativePlanActors } from "../runtime/substrate/plannotator-runtime.ts";
import type { TaskStore } from "../store.ts";
import { isPlanAnnotationPending, parsePlannotatorNativeAction, renderPlanArchiveReply,
  type PlanArchiveActionBody, type PlanArchiveContext } from "./plan-archive.ts";
import { injectPlannotatorProxyScript, isCurrentPendingPlanArtifact, localPlannotatorTargetPath } from "./plannotator-proxy.ts";

const ROOT_TIMEOUT_MS = 50_000;
const MAX_PLAN_BYTES = 1024 * 1024;
const MAX_HTML_BYTES = 32 * MAX_PLAN_BYTES;
export const NATIVE_PLAN_ACTOR_HEADER = "x-ci-agent-plan-actor";

interface NativePlanProxy {
  actors: NativePlanActors;
  context: PlanArchiveContext;
  gitlabUserId: number;
  config: AppConfig;
  store: TaskStore;
  execute(action: PlanArchiveActionBody, actorUid: string): Promise<boolean>;
}

export async function proxyNativePlannotator(request: FastifyRequest, reply: FastifyReply, input: NativePlanProxy) {
  const { actors, context, config, store, gitlabUserId } = input;
  const { artifact, markdown } = context;
  const path = localPlannotatorTargetPath(request, artifact.id).split("?", 1)[0]!;
  const current = !isPlanAnnotationPending(artifact) && await isCurrentPendingPlanArtifact(store, artifact);
  reply.header("cache-control", "no-store");
  const sessionScope = {
    gitlabUserId, artifactId: artifact.id, projectId: context.task.project.id, planHash: artifact.planHash,
  };
  if (request.method === "GET" && path === "/") {
    if (!current) return renderPlanArchiveReply(reply, store, config, artifact.id, { localAnnotationUnavailable: true });
    if (!markdown || Buffer.byteLength(markdown) > MAX_PLAN_BYTES || planHash(markdown) !== artifact.planHash) {
      return renderPlanArchiveReply(reply.code(503), store, config, artifact.id, { localAnnotationUnavailable: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    try {
      const load = async () => {
        const editor = await actors.ensure({ ...sessionScope, markdown });
        abort.signal.throwIfAborted();
        const response = await editor.request({ method: "GET", path: "/", signal: abort.signal });
        return { actorUid: editor.actorUid, response };
      };
      const { actorUid, response } = await Promise.race([load(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { abort.abort(); reject(new Error("Plan editor timed out")); }, ROOT_TIMEOUT_MS);
      })]);
      if (response.statusCode !== 200 || !isMediaType(response.contentType, "text/html") || response.body.length > MAX_HTML_BYTES ||
          !/^[a-f0-9-]{36}$/.test(actorUid)) throw new Error("Invalid plan editor response");
      const nonce = randomBytes(16).toString("base64");
      const trustedHtml = response.body.toString("utf8").replace(/<script\b([^>]*>[^]*?<\/script\s*>)/gi, `<script nonce="${nonce}"$1`);
      return reply.type("text/html; charset=utf-8").header("content-security-policy", [
        "default-src 'none'", `script-src 'nonce-${nonce}' 'strict-dynamic'`, "style-src 'unsafe-inline' 'self'",
        "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self'",
        "worker-src blob:", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
      ].join("; ")).send(injectPlannotatorProxyScript(trustedHtml, artifact.id, { nonce, actorUid }));
    } catch {
      return renderPlanArchiveReply(reply.code(503), store, config, artifact.id, { localAnnotationUnavailable: true });
    } finally {
      clearTimeout(timer);
    }
  }

  const asset = isPlannotatorAssetPath(path) && ["GET", "HEAD"].includes(request.method);
  const read = path === "/api/plan" && (request.method === "GET" || request.method === "HEAD");
  const write = request.method === "POST" && ["/api/approve", "/api/feedback", "/api/exit"].includes(path);
  if (!read && !write && !asset) return reply.code(404).send();
  if (!current) return reply.code(409).send();
  try {
    const editor = await actors.get(sessionScope);
    if (!editor || (!asset && request.headers[NATIVE_PLAN_ACTOR_HEADER] !== editor.actorUid)) return reply.code(409).send();
    if (asset) {
      const method = request.method === "HEAD" ? "HEAD" : "GET";
      const response = await editor.request({ method, path });
      if (response.statusCode !== 200 || response.body.length > MAX_HTML_BYTES) return reply.code(502).send();
      const body = /\.(?:js|css)$/.test(path)
        ? rewritePlannotatorAssets(response.body.toString("utf8"), artifact.id) : response.body;
      return reply.type(response.contentType).send(method === "HEAD" ? undefined : body);
    }
    if (read) {
      const method = request.method === "HEAD" ? "HEAD" : "GET";
      const response = await editor.request({ method, path: "/api/plan" });
      if (response.statusCode !== 200 || !isMediaType(response.contentType, "application/json")) return reply.code(502).send();
      return reply.type("application/json").send(method === "HEAD" ? undefined : response.body);
    }
    if (path !== "/api/exit") {
      const action = parsePlannotatorNativeAction("POST", path, request.body);
      if (!action) return reply.code(400).send();
      if (action.action === "revise" && Buffer.byteLength(action.feedback) > MAX_PLAN_BYTES) return reply.code(413).send();
      if (!await input.execute(action, editor.actorUid)) return reply.code(409).send();
    }
    // A successful business action is already durable. Cleanup cannot change its result.
    await editor.stop().catch(() => undefined);
    return reply.send({ ok: true });
  } catch {
    return reply.code(503).send();
  }
}

function isMediaType(header: string, type: string): boolean {
  return header.split(";", 1)[0]?.trim().toLowerCase() === type;
}
