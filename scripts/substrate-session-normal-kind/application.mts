import assert from "node:assert/strict";
import { createServerApp, type ServerAppDependencies } from "../../apps/server/src/app.ts";
import { SUBSTRATE_CODEX_GATEWAY_BASE_PATH } from "../../apps/server/src/http/gateway-proxy.ts";
import { registerConfiguredSubstrateReviewIntake } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { loadSubstrateRuntime } from "../../apps/server/src/runtime/substrate/review-runtime.ts";
import type { SessionOpening } from "../../apps/server/src/store.ts";

type Config = Omit<Parameters<typeof loadSubstrateRuntime>[0], "store">;
type Dependencies = ServerAppDependencies & {
  sessions: NonNullable<ServerAppDependencies["sessions"]>;
  launchGate: NonNullable<ServerAppDependencies["launchGate"]>;
};
type App = Awaited<ReturnType<typeof createServerApp>>;

/** A hosted fixture supplies synthetic GitLab and model clients through the ordinary app ports. */
export async function startNormalSessionProof(deps: Dependencies, config: Config, stage: (name: string) => void) {
  stage("load-native-runtime");
  const runtime = await loadSubstrateRuntime({ ...config, store: deps.store });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= runtime.close();
  try {
    const session = runtime.interactive;
    assert.ok(session, "The fixture must opt into the normal native Session installer");
    assert.ok(deps.userAuth?.enabled, "The proof must exercise the OAuth Session owner gate");
    assert.ok(runtime.modelGatewayProject, "The proof must preserve the configured review model gateway");
    deps.sessions.installSubstrateSessions(session.sessions);
    stage("create-server-app");
    const app = await createServerApp({ ...deps, substrateSessionIssuer: session.issuer,
      substrateCodexModel: { issuer: session.issuer, project: runtime.modelGatewayProject } });
    app.addHook("onClose", close);
    try {
      stage("register-native-routes");
      session.register(app);
      registerConfiguredSubstrateReviewIntake(app, config.db, session.issuer);
      stage("ready-server-app");
      await app.ready();
      stage("independent-native-model-lanes");
      for (const url of [`${SUBSTRATE_CODEX_GATEWAY_BASE_PATH}/responses`, "/internal/substrate/session/model/v1/responses"]) {
        assert.equal((await app.inject({ method: "POST", url })).statusCode, 401);
      }
      return app;
    } catch (error) { await app.close(); throw error; }
  } catch (error) { await close(); throw error; }
}

interface SessionEntryEvidence {
  app: App;
  store: Pick<Dependencies["store"], "getSession">;
  taskId: string;
  ownerId: number;
  origin: string;
  ownerCookie: string;
  otherCookie: string;
  webhookHeader: { "x-gitlab-token": string };
  openNote: object;
  otherOpenNote: object;
}

/** Exercise the console and signed webhook routes before the external WebSocket drives the genuine terminal. */
export async function verifyNormalSessionOpening(fixture: SessionEntryEvidence): Promise<SessionOpening> {
  const { app, taskId, ownerId, store } = fixture;
  const path = `/api/tasks/${taskId}`;
  const ownerHeaders = { origin: fixture.origin, cookie: fixture.ownerCookie };
  const otherHeaders = { origin: fixture.origin, cookie: fixture.otherCookie };
  const opened = await app.inject({ method: "POST", url: `${path}/session/open`, headers: ownerHeaders, payload: {} });
  assert.equal(opened.statusCode, 200);
  const first = await store.getSession(taskId);
  assert.equal(first?.status, "OPEN");
  assert.equal(first?.gitlabUserId, ownerId);
  assert.ok(first);

  const alias = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: fixture.webhookHeader, payload: fixture.openNote });
  assert.equal(alias.statusCode, 200);
  const aliasBody = alias.json<{ status?: string; taskId?: string }>();
  assert.equal(aliasBody.status, "session_opened");
  assert.equal(aliasBody.taskId, taskId);
  assert.equal((await store.getSession(taskId))?.id, first.id);

  const deniedAlias = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: fixture.webhookHeader,
    payload: fixture.otherOpenNote });
  assert.equal(deniedAlias.statusCode, 200);
  assert.deepEqual(deniedAlias.json(), { status: "session_open_failed", reason: "session_owned_by_other_user" });
  assert.equal(deniedAlias.body.includes(first.id), false);
  const owned = await app.inject({ url: path, headers: ownerHeaders });
  assert.equal(owned.statusCode, 200);
  assert.equal(owned.json<{ session?: { id: string } }>().session?.id, first.id);

  const detail = await app.inject({ url: path, headers: otherHeaders });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json<{ session?: unknown }>().session, undefined);
  assert.equal(detail.body.includes(first.id), false);
  const terminal = await app.inject({ url: `/web/tasks/${taskId}/terminal`, headers: otherHeaders });
  assert.equal(terminal.statusCode, 404);
  const close = await app.inject({ method: "POST", url: `${path}/session/close`, headers: otherHeaders, payload: { sessionId: first.id } });
  assert.equal(close.statusCode, 403);
  assert.equal((await store.getSession(taskId))?.status, "OPEN");
  return first;
}
