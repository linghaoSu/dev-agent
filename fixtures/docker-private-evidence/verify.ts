import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { verifyDockerQuestionGrants } from "./grants.ts";
import { prepareDockerPrivateQuestions } from "./questions.ts";
import { DockerPrivateEvidenceFailedError, runDockerPrivateEvidence } from "../../packages/runner/src/docker-private-evidence.ts";

const exec = promisify(execFile);
const run = async (...args: string[]) => (await exec("docker", args, { timeout: 10_000 })).stdout.trim();
const network = "private-evidence-fixture";
const provider = "private-evidence-provider";
const image = process.env.EVIDENCE_FIXTURE_IMAGE!;
const key = "synthetic-scoped-responses-key";
const marker = "selected-old-side-synthetic-symbol";
const prompt = `Question: What changed? Fixed evidence: old side, src/example.ts:12: ${marker}`;
let grantCount = 0;
const grantFile = "/tmp/fixture-grant";
const runtime = {
  image, network, responsesBaseUrl: `http://${provider}:8080/v1`,
  async authorizeResponses(identity: { containerId: string }) {
    assert.equal(await run("inspect", "--format", "{{.State.Status}}", identity.containerId), "created");
    await run("exec", provider, "touch", grantFile);
    grantCount++;
    return { bearer: key, revoke: () => run("exec", provider, "rm", grantFile).then(() => undefined) };
  },
};
function grantPresent() {
  return run("exec", provider, "test", "-f", grantFile).then(() => true, () => false);
}
const task = { taskId: "synthetic-task", attemptId: "initial", prompt, timeoutMs: 45_000 };

async function until(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await delay(200);
  }
  throw new Error("Timed out waiting for the synthetic Responses server");
}
function activeContainers() {
  return run("ps", "-a", "-q", "--no-trunc", "--filter", "name=dev-agent-private-evidence-");
}
async function requestCount() {
  return (await run("logs", provider)).split("\n").filter(line => line === "private-evidence-request-accepted").length;
}
const database = await prepareDockerPrivateQuestions();
try {
  await run("network", "create", "--internal", network);
  await run("run", "-d", "--name", provider, "--network", network, "--entrypoint", "node", image, "/fixture/provider.mjs");
  await until(() => run("exec", provider, "node", "-e",
    "fetch(\"http://127.0.0.1:8080/health\").then(r=>{if(r.status!==204)process.exitCode=1},()=>{process.exitCode=1})")
    .then(() => true, () => false));

  const scope = await database.create();
  const firstCreated = Promise.withResolvers<string>();
  const allowDispatch = Promise.withResolvers<void>();
  const capture = runDockerPrivateEvidence(runtime, {
    ...task, taskId: scope.taskId,
    async claimContainer(identity) {
      assert.equal(await run("inspect", "--format", "{{.State.Status}}", identity.containerId), "created");
      const won = await database.primary.claim(scope, identity);
      assert.equal(won, true);
      firstCreated.resolve(identity.containerId);
      await allowDispatch.promise;
      return won;
    },
  });
  let captureError: unknown;
  capture.catch(error => { captureError = error; firstCreated.reject(error); });
  const firstId = await firstCreated.promise;
  let rejectedId: string | undefined;
  await assert.rejects(runDockerPrivateEvidence(runtime, {
    ...task, taskId: scope.taskId, attemptId: "second-connection",
    async claimContainer(identity) {
      rejectedId = identity.containerId;
      assert.equal(await run("inspect", "--format", "{{.State.Status}}", identity.containerId), "created");
      return database.secondary.claim(scope, identity);
    },
  }), /Private Docker evidence claim is unconfirmed/);
  assert(rejectedId && rejectedId !== firstId);
  assert.equal(await activeContainers(), firstId);
  assert.equal(await requestCount(), 0);
  assert.equal(grantCount, 0);
  assert.equal(await grantPresent(), false);
  allowDispatch.resolve();
  await until(async () => {
    if (captureError) throw captureError;
    const rejection = (await run("logs", provider)).split("\n").find(line => /^rejected-fixture-request bearer=(?:true|false) evidence=(?:true|false) tools=(?:true|false)$/.test(line));
    if (rejection) throw new Error(rejection);
    return await requestCount() === 1;
  });
  const id = await activeContainers();
  assert.equal(id, firstId);
  const [state] = JSON.parse(await run("inspect", id));
  assert.equal(state.Id, id);
  assert.equal(state.Image, image);
  assert.equal(state.Config.User, "0:0");
  assert.equal(state.HostConfig.ReadonlyRootfs, false);
  assert.equal((await run("exec", id, "id", "-u")).trim(), "0");
  await run("exec", id, "sh", "-c", "mkdir -p /root/runner-write-check; printf synthetic > /root/runner-write-check/value; chmod 0444 /root/runner-write-check/value; printf writable > /root/runner-write-check/value");
  assert.equal(await run("exec", id, "cat", "/root/runner-write-check/value"), "writable");
  assert(!state.HostConfig.CapDrop?.length);
  assert(!state.HostConfig.SecurityOpt?.length);
  assert.equal(state.HostConfig.LogConfig.Type, "none");
  assert.deepEqual(Object.keys(state.NetworkSettings.Networks), [network]);
  assert.equal((state.Mounts ?? []).filter((mount: { Type: string }) => mount.Type === "bind" || mount.Type === "volume").length, 0);
  assert(!JSON.stringify(state).includes(key));
  assert(!JSON.stringify(state).includes(marker));
  await run("exec", provider, "touch", "/tmp/release-provider");
  const result = await capture;
  assert.equal(result.answer, `The fixed old-side symbol is ${marker}.`);
  assert.deepEqual(result.receipt, {
    backend: "docker", taskId: scope.taskId, attemptId: task.attemptId,
    inputSha256: createHash("sha256").update(prompt).digest("hex"),
    imageId: image, containerId: id, exitCode: 0, removed: true,
  });
  assert.equal(await activeContainers(), "");

  assert.equal(await database.primary.stage({ ...scope, runOwner: "other-worker" }, result.receipt, result.answer), false);
  assert.equal(await database.primary.stage(scope, { ...result.receipt, containerId: rejectedId }, result.answer), false);
  assert.equal(await database.primary.stage(scope, result.receipt, result.answer), true);
  assert.equal((await database.questions.listForOwner(database.viewer)).find(question => question.id === scope.questionId)?.answer, null);
  assert.equal(await database.secondary.settle({ ...scope, gitlabUserId: 32 }, result.receipt), false);
  assert.equal(await database.secondary.settle(scope, result.receipt), true);
  assert.equal(await database.primary.settle(scope, result.receipt), false);
  assert.equal((await database.questions.listForOwner(database.viewer)).find(question => question.id === scope.questionId)?.answer, result.answer);
  assert.deepEqual(await database.questions.listForOwner({ ...database.viewer, gitlabUserId: 32 }), []);
  await database.assertNoTaskContext(scope.taskId, marker);

  // A real database commit with a deliberately lost callback reply is not
  // authority to start. The exact claim remains and a second attempt loses.
  const unknown = await database.create();
  let lostId: string | undefined;
  await assert.rejects(runDockerPrivateEvidence(runtime, {
    ...task, taskId: unknown.taskId,
    async claimContainer(identity) {
      assert.equal(await database.primary.claim(unknown, identity), true);
      lostId = identity.containerId;
      throw new Error("Simulated lost PostgreSQL acknowledgement");
    },
  }), /Private Docker evidence claim is unconfirmed/);
  assert(lostId);
  await assert.rejects(runDockerPrivateEvidence(runtime, {
    ...task, taskId: unknown.taskId, attemptId: "after-unknown",
    claimContainer: identity => database.secondary.claim(unknown, identity),
  }), /Private Docker evidence claim is unconfirmed/);
  assert.equal(await activeContainers(), "");
  assert.equal(await requestCount(), 1);

  // Persist a real claim on one connection but defer its acknowledgement.
  // Cancel while that reply is still unavailable and prove the runner removes
  // the never-started container before we allow the late successful response.
  const pending = await database.create();
  const pendingAck = Promise.withResolvers<boolean>();
  const pendingContainer = Promise.withResolvers<string>();
  const cancelPending = new AbortController();
  const pendingRun = runDockerPrivateEvidence(runtime, {
    ...task, taskId: pending.taskId, attemptId: "pending-ack", signal: cancelPending.signal,
    async claimContainer(identity) {
      assert.equal(await run("inspect", "--format", "{{.State.Status}}", identity.containerId), "created");
      assert.equal(await database.primary.claim(pending, identity), true);
      pendingContainer.resolve(identity.containerId);
      return pendingAck.promise;
    },
  });
  pendingRun.catch(error => pendingContainer.reject(error));
  const pendingId = await pendingContainer.promise;
  cancelPending.abort();
  const stoppedBeforeAck = await Promise.race([
    pendingRun.then(() => undefined, error => error),
    delay(5000).then(() => { throw new Error("Cancellation did not finish while the claim reply was pending"); }),
  ]);
  assert.equal(stoppedBeforeAck?.message, "Private Docker evidence claim is unconfirmed");
  assert(!(stoppedBeforeAck instanceof DockerPrivateEvidenceFailedError));
  assert.equal(await activeContainers(), "");
  await assert.rejects(run("inspect", pendingId));
  pendingAck.resolve(true);
  await assert.rejects(runDockerPrivateEvidence(runtime, {
    ...task, taskId: pending.taskId, attemptId: "after-late-ack",
    claimContainer: identity => database.secondary.claim(pending, identity),
  }), /Private Docker evidence claim is unconfirmed/);
  assert.equal(await requestCount(), 1);
  assert.equal((await database.tasks.getTask(pending.taskId))?.status, "RUNNING");
  assert.equal(await activeContainers(), "");

  const failed = await database.create();
  const failedRun = await runDockerPrivateEvidence(runtime, {
    ...task, taskId: failed.taskId, attemptId: "no-answer", prompt: prompt + " fixture-no-answer",
    claimContainer: identity => database.primary.claim(failed, identity),
  }).then(() => undefined, error => error);
  assert(failedRun instanceof DockerPrivateEvidenceFailedError);
  assert.equal(failedRun.timedOut, false);
  assert.equal(await requestCount(), 2);
  assert.equal(await activeContainers(), "");
  const failure = failedRun.receipt;
  assert.equal(await database.secondary.fail({ ...failed, runOwner: "other-worker" }, failure), false);
  assert.equal(await database.secondary.fail(failed, { ...failure, containerId: "9".repeat(64) }), false);
  assert.equal(await database.secondary.fail(failed, failure), true);
  assert.equal(await database.secondary.fail(failed, failure), false);
  assert.equal((await database.tasks.getTask(failed.taskId))?.status, "FAILED");
  assert.equal((await database.questions.listForOwner(database.viewer)).find(question => question.id === failed.questionId)?.answer, null);

  // Cancel only after the accepted container makes a real Responses request.
  await run("exec", provider, "rm", "/tmp/release-provider");
  const abort = new AbortController();
  const stopped = await database.create();
  const cancelled = runDockerPrivateEvidence(runtime, {
    ...task, taskId: stopped.taskId, attemptId: "cancelled", signal: abort.signal,
    claimContainer: identity => database.primary.claim(stopped, identity),
  });
  cancelled.catch(() => {});
  await until(async () => await requestCount() === 3);
  abort.abort();
  const stoppedRun = await cancelled.then(() => undefined, error => error);
  assert(stoppedRun instanceof DockerPrivateEvidenceFailedError);
  assert.equal(stoppedRun.timedOut, false);
  assert.equal(stoppedRun.receipt.taskId, stopped.taskId);
  assert.equal(stoppedRun.receipt.attemptId, "cancelled");
  assert.equal(await activeContainers(), "");
  assert.equal(await database.secondary.fail({ ...stopped, runOwner: "other-worker" }, stoppedRun.receipt), false);
  assert.equal(await database.secondary.fail(stopped, stoppedRun.receipt), true);
  assert.equal(await database.primary.fail(stopped, stoppedRun.receipt), false);
  await assert.rejects(runDockerPrivateEvidence(runtime, {
    ...task, taskId: stopped.taskId, attemptId: "retry-cancelled",
    claimContainer: identity => database.primary.claim(stopped, identity),
  }), /Private Docker evidence claim is unconfirmed/);
  assert.equal(await activeContainers(), "");
  assert.equal(await requestCount(), 3);

  assert.equal(grantCount, 3);
  assert.equal(await grantPresent(), false);

  const authorizing = await database.create();
  const cancelAuthorization = new AbortController();
  const grantReceived = Promise.withResolvers<string>();
  const allowLateGrant = Promise.withResolvers<void>();
  const revokedLateGrant = Promise.withResolvers<void>();
  const pendingAuthorization = runDockerPrivateEvidence({
    ...runtime,
    async authorizeResponses(identity, signal) {
      const issued = await runtime.authorizeResponses(identity);
      grantReceived.resolve(identity.containerId);
      await allowLateGrant.promise;
      assert.equal(signal.aborted, true);
      return {
        bearer: issued.bearer,
        async revoke() {
          await issued.revoke();
          revokedLateGrant.resolve();
        },
      };
    },
  }, {
    ...task, taskId: authorizing.taskId, attemptId: "cancel-authorization",
    signal: cancelAuthorization.signal,
    claimContainer: identity => database.primary.claim(authorizing, identity),
  });
  pendingAuthorization.catch(error => grantReceived.reject(error));
  const authorizingId = await grantReceived.promise;
  assert.equal(await grantPresent(), true);
  cancelAuthorization.abort();
  await assert.rejects(pendingAuthorization, /grant is unconfirmed/);
  await assert.rejects(run("inspect", authorizingId));
  assert.equal(await requestCount(), 3);
  allowLateGrant.resolve();
  await Promise.race([
    revokedLateGrant.promise,
    delay(5_000, undefined, { ref: false }).then(() => { throw new Error("The late grant was not revoked"); }),
  ]);
  assert.equal(await grantPresent(), false);
  assert.equal(await requestCount(), 3);

  const completing = await database.create();
  const cancelHandoff = new AbortController();
  let handoffRevocations = 0;
  await assert.rejects(runDockerPrivateEvidence({
    ...runtime,
    async authorizeResponses(identity) {
      const issued = await runtime.authorizeResponses(identity);
      // Queue cancellation after the runner receives the grant and before
      // Promise.race hands control back to the runner.
      queueMicrotask(() => queueMicrotask(() => cancelHandoff.abort()));
      return {
        bearer: issued.bearer,
        async revoke() {
          handoffRevocations++;
          await issued.revoke();
        },
      };
    },
  }, {
    ...task, taskId: completing.taskId, attemptId: "cancel-grant-handoff",
    signal: cancelHandoff.signal,
    claimContainer: identity => database.primary.claim(completing, identity),
  }), /grant is unconfirmed/);
  assert.equal(handoffRevocations, 1);
  assert.equal(await grantPresent(), false);
  assert.equal(await activeContainers(), "");
  assert.equal(await requestCount(), 3);

  const beforeClaim = new AbortController();
  beforeClaim.abort();
  const early = await runDockerPrivateEvidence(runtime, {
    ...task, taskId: stopped.taskId, attemptId: "pre-cancelled", signal: beforeClaim.signal,
    claimContainer: () => { throw new Error("Cancelled launch reached claim"); },
  }).then(() => undefined, error => error);
  assert.equal(early, beforeClaim.signal.reason);

  // The provider still holds each answer. A new turn has its own deadline and grant.
  for (const attempt of [1, 2]) {
    const slow = await database.create();
    const failure = await runDockerPrivateEvidence(runtime, {
      ...task, taskId: slow.taskId, attemptId: "timeout-" + attempt, timeoutMs: 6_000,
      claimContainer: identity => database.primary.claim(slow, identity),
    }).catch(error => error);
    assert(failure instanceof DockerPrivateEvidenceFailedError && failure.timedOut);
    assert.equal(await requestCount(), 3 + attempt);
    assert.equal(await activeContainers(), "");
    assert.equal(await grantPresent(), false);
    assert.equal(await database.secondary.fail(slow, failure.receipt, "timeout"), true);
    const visible = (await database.questions.listForOwner(database.viewer)).find(row => row.id === slow.questionId);
    assert.equal(visible?.failureReason, "timeout");
  }
  console.log("Docker private execution timeout: two requests, two confirmed removals, no replay");
  await verifyDockerQuestionGrants(database, image);
  console.log(`docker-private-evidence container=${id} image=${image} result=verified two_connections=verified lost_ack=no_start late_ack=no_start failure=removed_and_settled cancellation=removed_and_settled post_claim_grant=verified late_grant=revoked_without_start grant_handoff=revoked_once`);
} finally {
  const remaining = await activeContainers().catch(() => "");
  for (const id of remaining.split("\n").filter(Boolean)) await run("rm", "-f", id).catch(() => "");
  await run("rm", "-f", provider).catch(() => "");
  await run("network", "rm", network).catch(() => "");
  await database.close();
}
