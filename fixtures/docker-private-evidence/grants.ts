import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { loadAxMrAskContext } from "../../apps/server/src/ax-mr-ask-context.ts";
import { axMrAskEvidencePrompt } from "../../apps/server/src/ax-mr-ask-readonly.ts";
import { createDockerQuestionResponsesGrants } from "../../apps/server/src/modules/review-view/docker-question-responses.ts";
import type { DockerPrivateEvidenceIdentity } from "../../packages/runner/src/docker-private-evidence.ts";
import type { prepareDockerPrivateQuestions } from "./questions.ts";

export async function verifyDockerQuestionGrants(database: Awaited<ReturnType<typeof prepareDockerPrivateQuestions>>, imageId: string) {
  const scope = await database.create();
  const { projectId, iid, position } = scope.selection;
  const refs = { head_sha: position.headSha, base_sha: position.baseSha, start_sha: position.startSha };
  const version = {
    id: 8, merge_request_id: 9, state: "collected",
    head_commit_sha: refs.head_sha, base_commit_sha: refs.base_sha, start_commit_sha: refs.start_sha,
  };
  let mrHead = refs.head_sha;
  const gitlab = {
    getMergeRequest: async () => ({ id: 9, iid, project_id: projectId, sha: mrHead, state: "opened", diff_refs: refs }),
    listMergeRequestDiffVersions: async () => [version],
    getMergeRequestDiffVersion: async () => ({ ...version, diffs: [{
      old_path: position.oldPath, new_path: position.newPath, diff: "@@ -12 +12 @@\n-privateOld\n+privateNew",
    }] }),
  };
  let userId = scope.gitlabUserId;
  let role = 20;
  const access = {
    getTask: database.tasks.getTask.bind(database.tasks),
    userAuth: { authenticateUserId: async () => ({
      id: userId, username: "fixture", accessToken: "synthetic-read-api", scopes: ["read_api"],
      accessTokenExpiresAt: "2099-01-01T00:00:00Z",
    }) },
    projectAccess: async () => role,
    gitlabForUser: () => gitlab,
  };
  const primary = createDockerQuestionResponsesGrants({ ...access, grants: database.primaryGrants });
  const secondary = createDockerQuestionResponsesGrants({ ...access, grants: database.secondaryGrants });
  const signal = new AbortController().signal;
  async function identityFor(taskId: string, containerId: string): Promise<DockerPrivateEvidenceIdentity> {
    const task = await access.getTask(taskId);
    assert(task);
    const evidence = await loadAxMrAskContext({ gitlab, task, selection: scope.selection, selectionOnly: true,
      stillCurrent: async () => true });
    return { backend: "docker", taskId, attemptId: "grant", imageId, containerId,
      inputSha256: createHash("sha256").update(axMrAskEvidencePrompt("Synthetic private question", evidence)).digest("hex") };
  }
  const identity = await identityFor(scope.taskId, "f".repeat(64));
  assert.equal(await primary.authorize(scope, identity, signal), null);
  assert.equal(await database.primary.claim(scope, identity), true);
  const wrongContainer = { ...identity, containerId: "a".repeat(64) };
  assert.equal(await primary.authorize(scope, wrongContainer, signal), null);
  assert.equal(await primary.authorize({ ...scope, gitlabUserId: userId + 1 }, identity, signal), null);
  userId++;
  assert.equal(await primary.authorize(scope, identity, signal), null);
  userId--;
  role = 10;
  assert.equal(await primary.authorize(scope, identity, signal), null);
  role = 20;

  const grants = await Promise.all([
    primary.authorize(scope, identity, signal),
    secondary.authorize(scope, identity, signal),
  ]);
  const live = grants.find(Boolean);
  assert(live);
  assert.equal(grants.filter(Boolean).length, 1);
  assert.equal(await secondary.verifyResponses(scope, identity, live.bearer), true);
  assert.equal(await secondary.verifyResponses(scope, wrongContainer, live.bearer), false);
  assert.equal(await secondary.verifyResponses(scope, identity, "ordinary-task-token"), false);
  assert.equal(await secondary.verifyResponses(scope, identity, "dq1." + "x".repeat(43)), false);
  await database.assertGrantStoredOnlyAsHash(scope.questionId, live.bearer);
  role = 10;
  assert.equal(await secondary.verifyResponses(scope, identity, live.bearer), false);
  role = 20;
  const receipt = { ...identity, exitCode: 0, removed: true } as const;
  const failure = { ...identity, outcome: "failed", removed: true } as const;
  assert.equal(await database.secondary.stage(scope, receipt, "private answer"), false);
  assert.equal(await database.secondary.fail(scope, failure), false);
  mrHead = "d".repeat(40);
  await assert.rejects(secondary.verifyResponses(scope, identity, live.bearer), /pinned head/);
  await live.revoke();
  mrHead = refs.head_sha;
  assert.equal(await secondary.verifyResponses(scope, identity, live.bearer), false);
  assert.equal(await secondary.authorize(scope, identity, signal), null);
  assert.equal(await database.secondary.stage(scope, receipt, "private answer"), true);

  const expiring = await database.create();
  const expiryIdentity = await identityFor(expiring.taskId, "e".repeat(64));
  assert.equal(await database.primary.claim(expiring, expiryIdentity), true);
  const expiryGrant = await primary.authorize(expiring, expiryIdentity, signal);
  assert(expiryGrant);
  assert.equal(await secondary.verifyResponses(expiring, expiryIdentity, expiryGrant.bearer), true);
  await database.expireGrant(expiring.questionId);
  assert.equal(await secondary.verifyResponses(expiring, expiryIdentity, expiryGrant.bearer), false);
  assert.equal(await secondary.authorize(expiring, expiryIdentity, signal), null);
  assert.equal(await database.secondary.fail(expiring, { ...failure, ...expiryIdentity }), true);
  console.log("docker-private-responses fixed_owner_and_diff=verified two_connections=one_grant revoked=denied expired=denied settlement=verified");
}
