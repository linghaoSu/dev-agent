import { isPlannotatorAssetPath, rewritePlannotatorAssets } from "../plannotator-assets.ts";
import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config.ts";
import { planHash } from "../plan-artifacts.ts";
import type { NativePlanActors } from "../runtime/substrate/plannotator-runtime.ts";
import type { TaskStore } from "../store.ts";
import { isPlanAnnotationPending, loadPlanArchiveContext, parsePlannotatorNativeAction, renderPlanArchiveReply,
  type PlanArchiveActionBody, type PlanArchiveContext } from "./plan-archive.ts";
import { injectPlannotatorProxyScript, isCurrentPendingPlanArtifact, localPlannotatorTargetPath } from "./plannotator-proxy.ts";

// Fit each GET below the proxy timeout. Six slices cover the 240s startup
// budget and one final root read, without retrying any action or API request.
const ROOT_TIMEOUT_MS = 45_000;
const MAX_ROOT_REDIRECTS = 5;
const MAX_PLAN_BYTES = 1024 * 1024;
const MAX_HTML_BYTES = 32 * MAX_PLAN_BYTES;
export const NATIVE_PLAN_ACTOR_HEADER = "x-ci-agent-plan-actor";

interface NativePlanProxy {
  actors: NativePlanActors;
  context: PlanArchiveContext;
  gitlabUserId: number;
  config: AppConfig;
  store: TaskStore;
  wait: unknown;
  canStillRead(): Promise<boolean>;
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
    const archive = (status = 200) => renderPlanArchiveReply(reply.code(status), store, config, artifact.id,
      { localAnnotationUnavailable: true, continued: input.wait !== undefined });
    if (!current) return archive();
    if (!markdown || Buffer.byteLength(markdown) > MAX_PLAN_BYTES || planHash(markdown) !== artifact.planHash) {
      return archive(503);
    }
    const continuation = typeof input.wait === "string" && /^([a-f0-9-]{36})\.([1-9])$/.exec(input.wait);
    const step = continuation ? Number(continuation[2]) : 0;
    if (input.wait !== undefined && (!continuation || step > MAX_ROOT_REDIRECTS)) return reply.code(409).send();
    let openingId: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    const load = async () => {
      const editor = await actors.ensure({ ...sessionScope, markdown }, {
        resumeId: continuation ? continuation[1] : undefined,
        onPending(id) { openingId = id; },
      });
      abort.signal.throwIfAborted();
      const response = await editor.request({ method: "GET", path: "/", signal: abort.signal });
      return { actorUid: editor.actorUid, response };
    };
    const page = await Promise.race([load(), new Promise<undefined>(resolve => {
      timer = setTimeout(() => { resolve(undefined); abort.abort(); }, ROOT_TIMEOUT_MS);
    })]).catch(() => undefined).finally(() => clearTimeout(timer));
    if (abort.signal.aborted && openingId && step < MAX_ROOT_REDIRECTS) {
      return reply.redirect(`/web/plannotator/${encodeURIComponent(artifact.id)}/?ci_plan_wait=${openingId}.${step + 1}`);
    }
    if (openingId || continuation) {
      // Revocation or a decision may have happened while the image was pulled.
      if (!await input.canStillRead()) return reply.code(404).send();
      const latest = await loadPlanArchiveContext(store, artifact.id);
      if (!latest || latest.task.project.id !== sessionScope.projectId || latest.artifact.projectId !== sessionScope.projectId ||
          latest.task.project.pathWithNamespace !== actors.project.pathWithNamespace) return reply.code(404).send();
      if (latest.artifact.planHash !== artifact.planHash || planHash(latest.markdown) !== artifact.planHash ||
          isPlanAnnotationPending(latest.artifact) || !await isCurrentPendingPlanArtifact(store, latest.artifact)) {
        return archive();
      }
      // Another tab may have exited while we rechecked the login.
      if (page && (await actors.get(sessionScope).catch(() => undefined))?.actorUid !== page.actorUid) return archive(503);
    }
    if (!page || page.response.statusCode !== 200 || !isMediaType(page.response.contentType, "text/html") ||
        page.response.body.length > MAX_HTML_BYTES || !/^[a-f0-9-]{36}$/.test(page.actorUid)) {
      return archive(503);
    }
    const { actorUid, response } = page;
    const nonce = randomBytes(16).toString("base64");
    const trustedHtml = response.body.toString("utf8").replace(/<script\b([^>]*>[^]*?<\/script\s*>)/gi, `<script nonce="${nonce}"$1`);
    return reply.type("text/html; charset=utf-8").header("content-security-policy", [
      "default-src 'none'", `script-src 'nonce-${nonce}' 'strict-dynamic'`, "style-src 'unsafe-inline' 'self'",
      "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self'",
      "worker-src blob:", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
    ].join("; ")).send(injectPlannotatorProxyScript(trustedHtml, artifact.id, { nonce, actorUid, continued: Boolean(continuation) }));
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
