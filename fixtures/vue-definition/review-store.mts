// The review slots are synthetic. The Vue image, pnpm receipt, Tag, Actor
// identity and PostgreSQL publisher/borrower all belong to this hosted run.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { PrismaTaskStore } from "../../apps/server/src/prisma-store.ts";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateActorService } from "../../apps/server/src/runtime/substrate/actor-service.ts";
import { SubstrateHoverPreparedCache } from "../../apps/server/src/runtime/substrate/hover-prepared-cache.ts";
import { SubstrateHoverCachePublisher } from "../../apps/server/src/runtime/substrate/hover-cache-publisher.ts";
import { SubstrateReviewDispatcher } from "../../apps/server/src/runtime/substrate/review-dispatch.ts";
import { SubstrateReviewReceipts } from "../../apps/server/src/runtime/substrate/review-receipt.ts";
import { waitForReviewStore } from "../../apps/server/src/runtime/substrate/review-store-consumer.ts";
import { reviewStoreFor } from "../../apps/server/src/runtime/substrate/review-store-runtime.ts";
import { SubstrateViewPrewarmReceipts } from "../../apps/server/src/runtime/substrate/view-prewarm-receipt.ts";

export function reviewStores(control, atespace, templates, remove) {
  assert.match(process.env.DATABASE_URL ?? "", /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:\d+\/project_tools_fixture$/);
  const db = new PrismaClient();
  const tasks = new PrismaTaskStore(db), runs = new PrismaActorRunStore(db), actors = new SubstrateActorService(runs, control);
  const cache = new SubstrateHoverPreparedCache(db), publisher = new SubstrateHoverCachePublisher(cache, control);
  const origin = "https://git.example.test";
  const receipts = new SubstrateViewPrewarmReceipts(db, origin);
  const pin = (name, digit) => "registry.test/" + name + "@sha256:" + digit.repeat(64);
  const common = { workerSelector: { workload: "counter" }, resources: { cpuMillicores: 1000, memoryBytes: 768 * 1024 ** 2 } };
  // Derive the real browser store key without pulling browser or model images.
  // Only the single-container Vue template is submitted to the cluster.
  const recipeFor = (project, image) => task => reviewStoreFor(task, { ...common, project, reviewOrigin: "https://review.example.test",
    images: { codex: pin("codex", "1"), checkout: pin("checkout", "2"), manager: pin("manager", "3") },
    model: { provider: "codex-native-oauth" }, playwright: { image: pin("browser", "4"), codexImage: pin("browser-codex", "5"),
      previewOrigin: "http://127.0.0.1:4173", preparedVueStore: true } }, { ...common, project, language: "vue", image,
    viewHoverOrigin: "https://review.example.test", gitlabReadCredentialUri: "ate-secret://provider/example/read",
    vueRegistry: "https://127.0.0.1:9443/", durableVueCache: { preparerDigest: image.split("@sha256:")[1] } }, atespace, origin);

  let removedTagUid;
  async function startAfterLoss(row, task, plan, signal) {
    const { iid, headSha, baseSha, project } = row;
    const { sourceCache, actorTemplate, templateVersion, rules } = plan;
    assert.equal(sourceCache.uid, removedTagUid);
    const reviewReceipts = new SubstrateReviewReceipts(db);
    row.plans = [];
    const dispatcher = new SubstrateReviewDispatcher({
      project, gitlabOrigin: origin, actors, runs, receipts: reviewReceipts, usesPlaywright: () => true,
      gitlab: {
        getProject: async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace }),
        getMergeRequest: async () => ({ iid, state: "opened", project_id: project.id, source_project_id: project.id,
          source_branch: "topic", target_branch: "main", diff_refs: { head_sha: headSha, base_sha: baseSha } }),
      },
      async plan(_task, prior, _signal, claim) {
        assert.equal(prior, undefined);
        row.plans.push(claim ? "prepared" : "ordinary");
        return { atespace, actorTemplate, templateVersion, rules, ...(claim && { sourceCache }) };
      },
    });
    // Stop observing once the real Actor runs. The Vue guest serves the
    // workload below, so no model result or Manager receipt is manufactured.
    const started = new AbortController();
    await assert.rejects(dispatcher.dispatch(task, row.id, async () => "Fixture review", async () => {},
      AbortSignal.any([signal, started.signal]), undefined, undefined, undefined, undefined,
      async waiting => { if (!waiting) started.abort(); }), { name: "AbortError" });
    signal.throwIfAborted();
    assert(started.signal.aborted);
    assert.deepEqual(row.plans, ["prepared", "ordinary"]);
    const run = await runs.get(task.id);
    assert.equal(run?.progress.state, "running");
    assert.equal(run.sourceCache, undefined);
    assert.equal(await db.substrateActorRun.count({ where: { taskId: task.id } }), 1);
    const input = await reviewReceipts.input({ ...run.actor, uid: run.progress.actorUid }, task.id);
    assert.equal(input?.targetSha, headSha);
    return run;
  }

  async function start(row, signal) {
    const { iid, generation, headSha, baseSha, repeat: warm, project, image } = row;
    const recipe = recipeFor(project, image);
    const template = templates.get(image);
    const templateUid = template.uid;
    row.templateUid = templateUid;
    const refs = { headSha, baseSha, startSha: baseSha };
    if (row.lostTag) {
      const { sourceRunId, uid } = row.lostTag;
      const entry = await db.substrateHoverCache.findFirstOrThrow({ where: { atespace, templateUid,
        sourceRunId, tagUid: uid, state: "ready", borrowers: { none: { state: { not: "released" } } } } });
      // Drop only the last pair's Tag, leaving the ready PG row untouched.
      await remove("Tag", entry.tagName, uid);
      removedTagUid = uid;
    }
    const lifecycle = { projectId: project.id, mergeRequestIid: iid, headSha, containerId: "", workspacePath: "" };
    if (!warm) {
      await tasks.upsertMergeRequestLifecycle({ ...lifecycle, generation, status: "OPEN" });
    }
    const context = { project, generation, headSha, agent: "codex", mergeRequest: { iid, sourceBranch: "topic", targetBranch: "main" } };
    const live = { status: "RUNNING", runOwner: row.id, runClaimUntil: new Date(Date.now() + 600_000).toISOString() };
    const { task: review, created } = await tasks.tryCreateTask({ ...context, trigger: "SLASH_REVIEW", dedupeSuffix: row.id,
      payload: { runnerSubstrateReview: true, substrateVisualVerification: "enabled",
        providerResolved: { actual: "custom", gateway: "codex-native-oauth", model: "fixture", credentialId: "fixture" } } });
    assert(created, "a fixture review must never reuse an existing task");
    const parent = await tasks.updateTask(review.id, live);
    const policy = recipe(parent);
    assert(policy);
    const claim = { taskId: review.id, runOwner: live.runOwner };
    const digest = await receipts.reviewStoreDigest(claim, refs, templateUid);
    assert.equal(Boolean(digest), warm);
    let sourceCache;
    if (warm) {
      sourceCache = await waitForReviewStore({ receipts, cache, recipe }, policy, parent,
        { ...refs, runOwner: live.runOwner }, templateUid, signal);
      assert(sourceCache, "the new review could not borrow its own generation's Tag");
      row.runId = review.id;
    } else {
      const child = await tasks.createTask({ ...context, trigger: "MR_REVIEW_VIEW_HOVER", dedupeSuffix: row.id,
        payload: { reviewViewHover: { reviewTaskId: review.id, prewarm: { baseSha, startSha: baseSha, reviewStoreOnly: true } } } });
      await tasks.updateTask(child.id, live);
      claim.taskId = child.id;
      const staged = await receipts.stage(claim, { ...refs, language: "vue", budgetMs: 300_000,
        repositoryUrl: origin + "/" + project.pathWithNamespace + ".git" }, "reviewVue");
      assert(staged);
      row.runId = staged.runId;
    }
    const plan = { runId: row.runId, taskId: claim.taskId, sourceCache, atespace, actorTemplate: template,
      targetSha: headSha, templateVersion: policy.imageDigest, rules: [] };
    let run = row.lostTag ? await startAfterLoss(row, parent, plan, signal) : await actors.start(plan, signal);
    while (run.progress.state === "starting") {
      await delay(250, undefined, { signal });
      run = await actors.start(plan, signal);
    }
    assert.equal(run.progress.state, "running");
    const actor = await control.getActor(run.actor, signal);
    assert(actor?.metadata.uid && actor.metadata.uid === run.progress.actorUid);
    row.cacheHit = Boolean(run.sourceCache);
    assert.equal(row.cacheHit, warm && !row.lostTag);
    if (row.lostTag) assert(!actor.sourceTag);
    return { actor, sourceCache: row.lostTag ? undefined : sourceCache, digest, async finish(prewarm) {
      if (!warm) {
        const { imageDigest, preparerDigest, networkDigest } = policy;
        const { runId } = run;
        assert.equal(await receipts.record(actor.metadata, runId, { ...prewarm, ...refs }), "accepted");
        const source = await publisher.publish({ producer: run, runOwner: live.runOwner, templateUid,
          expiresAt: new Date(Date.now() + 3_600_000),
          scope: { projectId: project.id, projectPath: project.pathWithNamespace, ...refs, language: "vue",
            dependencyDigest: prewarm.dependencyDigest, imageDigest, preparerDigest, networkDigest },
          verifyPreparedClaim: async () => (await receipts.read(claim, runId))?.result?.dependencyDigest === prewarm.dependencyDigest,
        }, signal);
        assert(source);
        row.savedTag = source.uid;
        await tasks.updateTask(claim.taskId, { status: "COMPLETED" });
      }
      await tasks.updateTask(review.id, { status: row.lostTag ? "CANCELLED" : "COMPLETED" });
    } };
  }

  async function release(row) {
    if (!row.runId) return;
    const signal = AbortSignal.timeout(45_000);
    const run = await actors.cleanup(row.runId, signal);
    if (!run) return;
    while (await control.getActor(run.actor, signal)) await delay(250, undefined, { signal });
    assert.equal((await actors.cleanup(row.runId, signal))?.progress.state, "released");
    row.actorRemoved = true;
  }

  async function retire() {
    try {
      const entries = await db.substrateHoverCache.findMany({ where: { atespace } });
      for (const entry of entries) {
        // Advance only the retirement cutoff, after all stores coexisted.
        const tag = await cache.beginRetirement(entry.key, new Date("2099-01-01"));
        if (entry.tagUid) assert(tag, "a live borrower still owns the Tag");
        if (tag && tag.uid === removedTagUid) assert.equal(await control.getTag(tag), undefined);
        else await remove("Tag", entry.tagName, tag?.uid);
        if (tag) assert(await cache.confirmRetirement(entry.key, tag.uid));
      }
      return await db.substrateHoverCache.count({ where: { atespace, state: "retired" } });
    } finally { await db.$disconnect(); }
  }
  return { start, release, retire };
}
