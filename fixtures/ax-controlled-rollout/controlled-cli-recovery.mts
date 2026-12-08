import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import { createServerApp } from "../../apps/server/src/app.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { createAxTaskControlAvailability } from "../../apps/server/src/runtime/ax/task/task-control-availability.ts";
import type { WorkerAxRuntime } from "../../apps/server/src/runtime/ax/worker-runtime.ts";
import type { ControlledRuntimeRecord } from "../../apps/server/src/task-control-runtime.ts";
import type { TaskControlledStopAttestation } from "../../apps/server/src/task-controlled-retention.ts";
import { createTaskLaunchGate } from "../../apps/server/src/task-launch-request.ts";
import type { GitLabClient } from "../../packages/gitlab/src/client.ts";
import type { Task } from "../../packages/shared/src/index.ts";

const origin = "http://127.0.0.1:8787";
type FixtureApp = Pick<Parameters<typeof createServerApp>[0], "config" | "store" | "queue" | "runner"> & { gitlabClient: GitLabClient };

function cookie(header: string | string[] | undefined, name: string) {
  const values = typeof header === "string" ? [header] : header ?? [];
  const record = values.find(value => value.startsWith(`${name}=`) && !value.includes("Max-Age=0"));
  assert(record, `Synthetic OAuth did not set ${name}`);
  return record.split(";")[0];
}

async function approveOriginalTask(input: FixtureApp & { hostGitLab: string; taskId: string }, worker: WorkerAxRuntime) {
  const { hostGitLab, taskId, ...dependencies } = input;
  const config = { ...dependencies.config, publicBaseUrl: origin, gitlabUrl: hostGitLab,
    gitlabOAuthClientId: "fixture-session-client", gitlabOAuthClientSecret: "fixture-session-secret",
    providerProxyLegacyToken: false, providerProxyToken: undefined };
  let phase = "application assembly";
  let app: Awaited<ReturnType<typeof createServerApp>> | undefined;
  try {
    assert(worker.controlled);
    const launchGate = createTaskLaunchGate({ config, store: dependencies.store, gitlab: dependencies.gitlabClient,
      cache: createCredentialResolverCache() });
    const server = await createServerApp({ ...dependencies, config, launchGate,
      userAuth: new GitLabUserAuth(config, dependencies.store),
      cliControl: { store: worker.controlled.store, available: createAxTaskControlAvailability(worker.guest, config.axProjects) } });
    app = server;
    phase = "synthetic GitLab sign-in";
    const start = await server.inject("/api/auth/gitlab/start");
    assert.equal(start.statusCode, 302);
    const authorize = new URL(String(start.headers.location));
    assert.equal(authorize.origin, hostGitLab);
    authorize.searchParams.set("fixture_user", "owner");
    const authorized = await fetch(authorize, { redirect: "manual", signal: AbortSignal.timeout(5_000) });
    assert.equal(authorized.status, 302);
    const callback = new URL(authorized.headers.get("location")!);
    assert.equal(callback.origin, origin);
    const signedIn = await server.inject({ url: `${callback.pathname}${callback.search}`,
      headers: { cookie: cookie(start.headers["set-cookie"], "ci_agent_oauth_state") } });
    assert.equal(signedIn.statusCode, 302);
    const user = { origin, cookie: cookie(signedIn.headers["set-cookie"], "ci_agent_gitlab_session") };

    phase = "pending pairing and owner approval";
    const base = "/api/cli/control-pairings";
    const created = await server.inject({ method: "POST", url: base, payload: { taskId } });
    assert.equal(created.statusCode, 200, "The CLI could not create a pairing for the Worker task");
    const { pairingId, pollSecret, verificationUri, userCode } = created.json<{
      pairingId: string; pollSecret: string; verificationUri: string; userCode: string;
    }>();
    const path = `${base}/${pairingId}`;
    assert.equal(verificationUri, `${origin}${path}`);
    const poll = () => server.inject({ method: "POST", url: `${path}/poll`, headers: { authorization: `Bearer ${pollSecret}` } });
    const pending = await poll();
    assert.equal(pending.statusCode, 200, "The original CLI could not poll its pending pairing");
    assert.equal(pending.json().status, "pending");
    const page = await server.inject({ url: path, headers: user });
    assert.equal(page.statusCode, 200, "The signed-in owner could not open the control approval page");
    assert(page.body.includes(`<strong>${userCode}</strong>`), "Owner approval page did not show the CLI pairing code");
    const csrfToken = /"csrfToken":"([a-zA-Z0-9_-]+)"/.exec(page.body)?.[1];
    assert(csrfToken, "Owner approval page did not supply CSRF protection");
    const accepted = await server.inject({ method: "POST", url: `${path}/approve`, headers: user, payload: { csrfToken } });
    assert.equal(accepted.statusCode, 200, "The signed-in owner could not approve control");
    phase = "approved control grant";
    const granted = await poll();
    assert.equal(granted.statusCode, 200, "The original CLI could not consume the approved pairing");
    const { status, scope, controlGrant } = granted.json<{ status: string; scope: string; controlGrant: string }>();
    assert.equal(status, "approved");
    assert.equal(scope, "task:control");
    assert(controlGrant);
    const controlled = await server.inject({ url: `/api/tasks/${taskId}/control`, headers: {
      authorization: `Bearer ${controlGrant}`, "x-ci-agent-connection-id": "hosted-fixture",
    } });
    assert.equal(controlled.statusCode, 200, "The control grant could not read the original Worker session");
    const claimed = controlled.json();
    assert.equal(claimed.taskId, taskId);
    assert.equal(claimed.control.mode, "AUTO");
    assert.equal(claimed.control.connection.authorized, true);
    assert.equal(claimed.control.capabilities.takeover, true);
  } catch (error) {
    const status = error instanceof assert.AssertionError && typeof error.actual === "number" ? error.actual : undefined;
    console.error(`Controlled CLI approval did not complete ${phase}${status === undefined ? "" : ` (observed ${status})`}`);
    throw error;
  } finally {
    await app?.close();
  }
}

export function verifyControlledCliRecovery(input: FixtureApp & { hostGitLab: string; taskId: string }, worker: WorkerAxRuntime) {
  const { taskId, store } = input;
  const { controlled, guest } = worker;
  assert(controlled);
  const ingest = controlled.store.ingestBridgeBatch.bind(controlled.store);
  const write = guest.writeProcessInput.bind(guest);
  const follow = guest.followProcess.bind(guest);
  let original: { processId: string; executionId: string; route: { name: string; atespace: string } } | undefined;
  let approved = false;
  let shutdown: { helperId: string; opId: string } | undefined;
  let lostReply = false;
  let observedUnknown = false;
  let shutdownRequests = 0;

  controlled.store.ingestBridgeBatch = async request => {
    const state = await ingest(request);
    if (request.taskId !== taskId || !state.native || approved) return state;
    // The planned initial turn has no exposed control capability. The native
    // ACK enables it before the Worker can claim completion.
    assert.equal(state.initial?.phase, "ACKNOWLEDGED");
    const checkpoint = (await store.getTask(taskId))?.runnerExecution;
    assert(checkpoint?.backend === "ax" && checkpoint.phase === "running" && checkpoint.processId === state.native.processId);
    assert.deepEqual(checkpoint.execution.task, state.launch.route);
    original = { processId: state.native.processId, executionId: checkpoint.execution.executionId, route: checkpoint.execution.task };
    await approveOriginalTask(input, worker);
    approved = true;
    return state;
  };
  guest.writeProcessInput = async (...args: Parameters<typeof write>) => {
    const [route, helperId, stdin, options] = args;
    if (original && isDeepStrictEqual(route, original.route) && options?.close) {
      let command: { kind?: string; opId?: string } | undefined;
      try { command = JSON.parse(stdin.toString()) ?? undefined; } catch { /* Unrelated native input. */ }
      if (command?.kind === "shutdown") {
        assert(command.opId);
        shutdownRequests++;
        shutdown ??= { helperId, opId: command.opId };
      }
      if (command?.kind === "observe" && lostReply && !observedUnknown) {
        const checkpoint = (await store.getTask(taskId))?.runnerExecution as
          { controlledRuntime?: ControlledRuntimeRecord } | undefined;
        const pending = checkpoint?.controlledRuntime?.shutdown;
        observedUnknown = pending?.state === "UNKNOWN" && pending.opId === shutdown?.opId;
      }
    }
    return write(...args);
  };
  guest.followProcess = async (...args: Parameters<typeof follow>) => {
    const result = await follow(...args);
    if (!lostReply && shutdown && args[1] === shutdown.helperId && isDeepStrictEqual(args[0], original?.route)) {
      assert.equal(result.process.processId, shutdown.helperId);
      assert.equal(result.process.state, "PROCESS_STATE_EXITED");
      assert.equal(result.process.exitCode, 0);
      lostReply = true;
      throw new Error("Hosted fixture dropped the original controlled shutdown reply after the real helper exited");
    }
    return result;
  };

  return (terminal: Task) => {
    controlled.store.ingestBridgeBatch = ingest;
    guest.writeProcessInput = write;
    guest.followProcess = follow;
    const stop = (terminal.payload as { runnerControlledStop?: TaskControlledStopAttestation })?.runnerControlledStop;
    assert(original && approved, "The original Worker did not grant control to its signed-in owner");
    assert(shutdown && lostReply, "The fixture did not drop a real shutdown helper reply");
    assert(observedUnknown, "The Worker did not retain UNKNOWN before reading the real stop receipt");
    assert(stop, "The Worker did not persist its original controlled stop");
    assert.equal(shutdownRequests, 1, "Recovery must never dispatch a second shutdown");
    assert.equal(stop.record.processId, original.processId);
    assert.equal(stop.record.plan.execution.executionId, original.executionId);
    const recovered = stop.record.shutdown;
    assert(recovered?.state === "CONFIRMED" && recovered.receipt);
    assert.equal(recovered.opId, shutdown.opId);
    assert.equal(recovered.receipt.owner.processId, original.processId);
    assert.equal(recovered.receipt.owner.executionId, original.executionId);
    console.log("Controlled CLI owner approved the original Worker; a lost shutdown reply recovered from the exact stop receipt");
  };
}
