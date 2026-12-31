import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { planHash } from "../plan-artifacts.ts";
import { taskPromptLanguage } from "../prompt-language.ts";
import type { NativePlanHandle } from "../runtime/substrate/plannotator-runtime.ts";
import { hasReadScope, oauthUserFromRequest, type AuthenticatedGitLabUser } from "./gitlab-user-auth.ts";
import { NATIVE_PLAN_ACTOR_HEADER } from "./native-plannotator-proxy.ts";
import type { PlanArchiveRouteDeps } from "./plan-archive-routes.ts";
import { isPlanAnnotationPending, loadPlanArchiveContext } from "./plan-archive.ts";
import { isCurrentPendingPlanArtifact } from "./plannotator-proxy.ts";
import { DEVELOPER_ACCESS, REPORTER_ACCESS } from "./route-access.ts";
import { isRecord } from "./task-enqueue.ts";

type EditorDeps = Pick<PlanArchiveRouteDeps, "store" | "userAuth" | "plannotatorProxy" | "planActors" | "planQuestion">;
type Turn = { prompt: string; selection?: string; answer: string; createdAt: number };
type EditorState = {
  generation: number;
  draft?: Record<string, unknown>;
  chat?: { sessionId: string; turns: Turn[]; active?: AbortController };
  expires: NodeJS.Timeout;
};

function question({ prompt, selection }: Pick<Turn, "prompt" | "selection">) {
  return selection ? `Selected text:\n${selection}\n\n${prompt}` : prompt;
}

// Mirror the pinned editor's generation guard, including tombstones for discarded drafts.
async function draft(request: FastifyRequest, reply: FastifyReply, state: EditorState, actor?: NativePlanHandle) {
  if (request.method === "GET") {
    return state.draft ? reply.send(state.draft)
      : reply.header("Plannotator-Draft-Generation", state.generation).code(204).send();
  }
  const data = request.body;
  const remove = request.method === "DELETE";
  const generation = remove ? Number((request.query as { generation?: string }).generation)
    : isRecord(data) ? data.draftGeneration : undefined;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return reply.code(400).send();
  if (generation <= state.generation) return reply.code(409).send({ draftGeneration: state.generation });
  if (remove) {
    state.draft = undefined;
  } else {
    if (!isRecord(data) || !Array.isArray(data.annotations)) return reply.code(400).send();
    if (Buffer.byteLength(JSON.stringify(data)) > 256 * 1024) return reply.code(413).send();
    state.draft = data;
  }
  state.generation = generation;
  // Only accepted edits extend the editor's idle lease. The draft itself stays on the server.
  await actor?.request({ method: "HEAD", path: "/api/plan" }).catch(() => undefined);
  return reply.code(204).send();
}

/** Private editor traffic never reaches the shared CLI or a plan action. */
export function registerPrivatePlanEditor(app: FastifyInstance, deps: EditorDeps) {
  const { store, userAuth, planActors, plannotatorProxy, planQuestion } = deps;
  const editors = new Map<string, EditorState>();
  function forget(key: string) {
    const state = editors.get(key);
    if (!state) return;
    clearTimeout(state.expires);
    state.chat?.active?.abort();
    editors.delete(key);
  }
  app.addHook("onClose", async () => { for (const key of editors.keys()) forget(key); });

  async function handle(request: FastifyRequest, reply: FastifyReply) {
    reply.header("cache-control", "no-store");
    const { artifactId, "*": operation } = request.params as { artifactId: string; "*"?: string };
    const isDraft = operation === undefined;
    const user = oauthUserFromRequest(request);
    if (!userAuth.enabled || !user || (!isDraft && !planQuestion)) return reply.code(404).send();

    const access = async (viewer: AuthenticatedGitLabUser) => {
      const context = await loadPlanArchiveContext(store, artifactId);
      if (!context || !await userAuth.hasProjectAccess(viewer, context.task.project.id,
        isDraft ? REPORTER_ACCESS : DEVELOPER_ACCESS)) return;
      const { artifact, task, markdown } = context;
      if (artifact.projectId !== task.project.id || isPlanAnnotationPending(artifact) ||
          !await isCurrentPendingPlanArtifact(store, artifact) || planHash(markdown) !== artifact.planHash) return false;
      let actor: NativePlanHandle | undefined;
      if (planActors?.project.id === task.project.id) {
        if (planActors.project.pathWithNamespace !== task.project.pathWithNamespace) return false;
        actor = await planActors.get({ gitlabUserId: viewer.id, projectId: task.project.id, artifactId, planHash: artifact.planHash });
        if (!actor || request.headers[NATIVE_PLAN_ACTOR_HEADER] !== actor.actorUid) return false;
      } else if (request.headers["x-ci-agent-plan-viewer"] !== String(viewer.id) || !plannotatorProxy?.getSession(artifactId)) {
        return false;
      }
      return { ...context, actor };
    };
    const context = await access(user);
    if (context === undefined) return reply.code(404).send();
    if (!context) return reply.code(409).send({ decided: true, error: "计划或登录身份已变化，请刷新后重新选择。" });
    const { task, markdown, artifact } = context;
    const key = JSON.stringify([user.id, task.project.id, artifactId, artifact.planHash]);
    let state = editors.get(key);
    if (!state) {
      if (editors.size >= 128) forget(editors.keys().next().value!);
      state = { generation: 0, expires: setTimeout(() => forget(key), 30 * 60_000).unref() };
    } else {
      state.expires.refresh();
      editors.delete(key);
    }
    editors.set(key, state);
    if (isDraft) return draft(request, reply, state, context.actor);
    const { chat } = state;
    if (request.method === "GET" && operation === "capabilities") {
      // Older editors persist chat under the shared CLI session in browser storage.
      if ((request.query as { planChat?: string }).planChat !== "1") return reply.send({ available: false, providers: [] });
      return reply.send({ available: true, defaultProvider: "dev-agent",
        providers: [{ id: "dev-agent", name: "dev-agent", label: "Dev Agent", capabilities: {}, models: [] }],
        chat: chat && { sessionId: chat.sessionId, turns: chat.turns },
      });
    }
    if (request.method !== "POST") return reply.code(404).send();
    if (operation === "session") {
      if (chat?.active || chat?.turns.length) return reply.code(409).send({ error: "另一个页面已有对话，请刷新后继续。" });
      state.chat ??= { sessionId: randomUUID(), turns: [] };
      return reply.send({ sessionId: state.chat.sessionId });
    }
    const data = request.body;
    if (!chat || !isRecord(data) || data.sessionId !== chat.sessionId) {
      return reply.code(409).send({ error: "对话已失效，请刷新计划。" });
    }
    if (operation === "abort") {
      chat.active?.abort();
      chat.active = undefined;
      return reply.send({ ok: true });
    }
    if (chat.active) return reply.code(409).send({ error: "请先停止当前回答。" });
    if (operation === "clear") {
      state.chat = undefined;
      return reply.send({ ok: true });
    }
    if (operation !== "query" || !planQuestion) return reply.code(404).send();
    const { prompt, selection } = data;
    if (typeof prompt !== "string" || !prompt.trim() || (selection !== undefined && typeof selection !== "string")) {
      return reply.code(400).send({ error: "请输入问题。" });
    }
    const input = question({ prompt: prompt.trim(), selection });
    if (Buffer.byteLength(input) > 16 * 1024) return reply.code(413).send({ error: "请缩短问题或选段。" });
    const controller = new AbortController();
    chat.active = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
    const cancel = () => controller.abort();
    reply.raw.once("close", cancel);
    try {
      if (context.actor) {
        const live = await context.actor.request({ method: "HEAD", path: "/api/plan", signal });
        if (live.statusCode !== 200 || signal.aborted) throw new Error();
      }
      const history = chat.turns.map(turn => ({ prompt: question(turn), answer: turn.answer }));
      const answer = await planQuestion({ taskId: task.id, user, project: task.project, markdown, prompt: input,
        promptLanguage: taskPromptLanguage(task), history, signal });
      if (!answer || signal.aborted) throw new Error();
      // Check the original login, editor and plan again before releasing a private response.
      const current = await userAuth.authenticate(request);
      const latest = current?.id === user.id && hasReadScope(current) && await access(current);
      if (!latest || latest.artifact.planHash !== artifact.planHash || latest.task.project.id !== task.project.id || signal.aborted) {
        return reply.code(409).send({ error: "权限或计划已变化，请刷新后重试。" });
      }
      chat.turns.push({ prompt: prompt.trim(), selection, answer, createdAt: Date.now() });
      while (chat.turns.length > 8 || chat.turns.length > 1 && Buffer.byteLength(JSON.stringify(chat.turns)) > 64 * 1024) chat.turns.shift();
      return reply.type("text/event-stream").send(`data: ${JSON.stringify({ type: "result", result: answer })}\n\n`);
    } catch {
      return reply.code(502).send({ error: "暂时无法回答，请重试。" });
    } finally {
      reply.raw.off("close", cancel);
      if (chat.active === controller) chat.active = undefined;
    }
  }

  app.all("/web/plannotator/:artifactId/api/ai/*", handle);
  if (userAuth.enabled) app.route({ method: ["GET", "POST", "DELETE"], url: "/web/plannotator/:artifactId/api/draft", handler: handle });
}
