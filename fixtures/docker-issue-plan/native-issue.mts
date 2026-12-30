// Production Worker, dispatcher, receipt store, Runner and Manager. The local
// GitLab, model response and forwarding of the signed candidate are synthetic.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { GitLabContextProvider } from "../../apps/server/src/gitlab-context.ts";
import { planHash } from "../../apps/server/src/plan-artifacts.ts";
import { PrismaTaskStore } from "../../apps/server/src/prisma-store.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { payloadWithSubstrateReview } from "../../apps/server/src/runner-route.ts";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateReviewDispatcher } from "../../apps/server/src/runtime/substrate/review-dispatch.ts";
import { SubstrateReviewReceipts } from "../../apps/server/src/runtime/substrate/review-receipt.ts";
import { taskExecutionEvidence } from "../../apps/server/src/task-execution-evidence.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { guest, sandboxes } from "../project-capacity/sandboxes.mts";
import { startIssueGitLab } from "./gitlab.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.match(process.env.DATABASE_URL!, /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:\d+\/capacity_fixture$/);
const image = process.argv[2]!;
const db = new PrismaClient();
const store = new PrismaTaskStore(db);
const receipts = new SubstrateReviewReceipts(db);
const pool = await sandboxes("substrate", db, image);
const root = await mkdtemp(join(process.env.RUNNER_TEMP!, "issue-"));
const repo = join(root, "git");
await mkdir(repo);
const git = await startIssueGitLab(repo, false, 1, undefined, false, 7, true);
const project = { id: 1, pathWithNamespace: "synthetic/project", defaultBranch: "main" };
const issue = { iid: 7, title: "E2E issue retry scenario" };
const actor = { gitlabUserId: 1, username: "fixture", name: "Fixture", email: "fixture@example.com" };
const config = loadConfig({ GITLAB_URL: git.origin, GITLAB_FE_PR_TOKEN: "synthetic", GITLAB_FE_PR_TOKEN_NAME: "fixture-bot",
  PUBLIC_BASE_URL: "https://dev-agent.example", WORKSPACE_ROOT: join(root, "work"), CREDENTIALS_ROOT: join(root, "fixture"),
  CREDENTIALS_ROOT_HOST: join(root, "fixture"), CODEGRAPH_INIT_ENABLED: "0" });
const gitlab = new GitLabClient({ baseUrl: git.origin, token: config.gitlabToken });
const markdown = "# Approved Issue implementation\nAdd the requested synthetic file.";
const sourcePath = join(root, "approved.md");
await writeFile(sourcePath, markdown);
const plan = await store.createTask({ agent: "codex", project, issue, trigger: "ISSUE_PLAN_REVISED",
  headSha: git.head, payload: payloadWithSubstrateReview({ substrateIssueBranch: "main" }) });
await store.updateTask(plan.id, { status: "COMPLETED" });
const artifact = await store.createIssuePlanArtifact({ taskId: plan.id, projectId: project.id, issueIid: issue.iid,
  sourcePath, planHash: planHash(markdown), sourceTokenHash: "synthetic", publicSourceUrl: "https://dev-agent.example/plan",
  plannotatorUrl: "https://dev-agent.example/annotation" });
const approvedPlan = { artifactId: artifact.id, planHash: artifact.planHash, approvalNoteId: "104" };
const task = await store.createTask({ project, issue, agent: "codex", trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
  approvalActor: actor, payload: { approvedPlan, providerResolved: { actual: "custom", gateway: "codex-native-oauth",
    credentialId: enforceCredentialId("codex"), model: "fixture-model" } } });
await store.approveIssuePlanArtifact({ artifactId: artifact.id, implementationTaskId: task.id, approvalActor: actor,
  approvalNoteId: approvedPlan.approvalNoteId });
let executions = 0, tree: string | undefined;
const dispatcher = new SubstrateReviewDispatcher({
  project, gitlabOrigin: git.origin, gitlab, modelProvider: "codex-native-oauth", allowApprovedIssueImplementation: true,
  receipts, runs: new PrismaActorRunStore(db),
  plan: async () => ({ atespace: pool.template.atespace, actorTemplate: pool.template, templateVersion: image, rules: [] }),
  actors: { async start(...args) {
    const run = await pool.actors.start(...args);
    if (run.progress.state !== "running") return run;
    assert.equal(++executions, 1);
    const live = await pool.control.getActor(run.actor);
    assert(live?.status.workerAssignment?.workerPodUid && live.metadata.uid === run.progress.actorUid);
    const current = await store.getTask(task.id);
    const input = await receipts.stagedInput(task.id, current!.runOwner!, task.id);
    assert(input?.prompt.includes(markdown));
    assert.deepEqual(input.approvedPlan, { ...approvedPlan, approverUserId: actor.gitlabUserId });
    const checkout = execFileSync("git", ["bundle", "create", "-", "refs/heads/main"], { cwd: repo }).toString("base64");
    const target = live.metadata.atespace + "/" + live.metadata.name;
    const read = await guest({ port: 18443, router: pool.router, target }, task.id, "issue",
      JSON.stringify({ input, checkout, runId: task.id, actorUid: live.metadata.uid }));
    const { output, code } = await read(false);
    assert.equal(code, 0, "native Runner and Manager");
    assert.equal(await receipts.bindManagerKey(task.id, live.metadata, output.publicKey), "accepted");
    const candidate = JSON.parse(output.rawBody);
    assert.equal(await receipts.recordGitCandidate(task.id, live.metadata, candidate,
      { rawBody: Buffer.from(output.rawBody), signature: output.signature }), "accepted");
    tree = candidate.candidateTree;
    console.log(`gVisor Actor=${live.metadata.uid} worker=${live.status.workerAssignment.workerPodUid} signed candidate tree=${tree}`);
    return run;
  } },
});

const branch = `ci-agent/issue-7-task-${task.id.slice(0, 8)}`;
git.interruptIssueWrites(async write => {
  assert.equal(git.revision(branch + "^"), git.head);
  assert.equal(git.revision(branch + "^{tree}"), tree);
  console.log(`Native Issue receiver accepted ${write} head=${git.revision(branch)} tree=${tree}. Dropping response and expiring owner.`);
  await store.updateTask(task.id, { runOwner: "lost-" + write, runClaimUntil: "2000-01-01T00:00:00Z" });
});
try {
  for (const stage of ["push", "draft", "completed"]) {
    const worker = await createEnforceWorker(store, config, {}, new GitLabReporter(gitlab, config.publicBaseUrl), {
      gitlabClient: gitlab, contextProvider: new GitLabContextProvider(gitlab), substrateReview: dispatcher,
      userAuth: { hasWriteScope: () => true, authenticateUserId: async () => ({ id: 1, ...actor,
        accessToken: "synthetic-oauth", scopes: ["api", "write_repository"] }) },
      workspaceProvider: new WorkspaceProvider({ gitlabUrl: git.origin, gitlabToken: config.gitlabToken,
        gitlabUsername: config.botUsername, workspaceRoot: config.workspaceRoot, defaultBranch: "main" }),
    });
    try { await worker.processTask(task.id); } finally { await worker.shutdown(5_000); }
    const current = (await store.getTask(task.id))!;
    console.log(`Native Issue ${stage} status=${current.status} events=${git.issueEvents.join(" ")}`);
    assert.equal(current.status, stage === "completed" ? "COMPLETED" : "RUNNING", current.errorMessage);
    if (stage !== "completed") assert.equal(current.runOwner, "lost-" + stage);
    else {
      assert.equal(current.reportStatus, "REPORTED");
      assert.equal(current.headSha, git.head);
      assert.equal(taskExecutionEvidence(current, []).effect?.headSha, git.revision(branch));
    }
  }
  const events = git.issueEvents;
  for (const write of ["push-attempt", "push", "draft"]) assert.equal(events.filter(event => event === write).length, 1);
  assert(events.slice(events.indexOf("push") + 1, events.indexOf("draft")).includes("read-head"));
  assert(events.slice(events.indexOf("draft") + 1).includes("read-draft"));
  assert.equal(executions, 1);
  assert.equal(git.drafts.length, 1);
  assert.equal(git.drafts[0]?.sha, git.revision(branch));
  assert.equal(git.show(branch, "candidate.txt"), "Synthetic change");
  assert.equal((await store.getIssuePlanArtifact(artifact.id))?.draftMergeRequestIid, 1);
  console.log("Native Issue recovered both lost replies with one signed candidate, one push and one Draft.");
} finally {
  const deadline = AbortSignal.timeout(60_000);
  const run = await pool.actors.cleanup(task.id, deadline);
  if (run) {
    while (await pool.control.getActor(run.actor, deadline)) await sleep(250, undefined, { signal: deadline });
    assert.equal((await pool.actors.cleanup(task.id, deadline))?.progress.state, "released");
  }
  await pool.close();
  await git.close();
  await db.$disconnect();
  await rm(root, { recursive: true, force: true });
}
