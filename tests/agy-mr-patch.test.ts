import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseAgyPatch, readApprovedAgyPatch, renderAgyPatchPlan } from "../apps/server/src/agy-mr-patch.ts";
import { addonCapabilities, parseCodingAgentAddons } from "../apps/server/src/coding-agent-addons.ts";
import { renderPlanArchivePage } from "../apps/server/src/http/plan-archive.ts";
import { createAddonRunnerSupport } from "../apps/server/src/launch-runner-support.ts";
import { planHash } from "../apps/server/src/plan-artifacts.ts";
import { publishSubstrateApprovedMrCandidate } from "../apps/server/src/runtime/substrate/approved-mr-publication.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const project = { id: 17, pathWithNamespace: "fixture/agy" };
const mergeRequest = { iid: 2, sourceBranch: "repair", targetBranch: "main" };
const agent = "addon-agy" as const;
const scope = { projectId: project.id, projectPath: project.pathWithNamespace };
const addon = { id: agent, displayName: "AGY", operations: ["review"], login: ["apikey"],
  image: "example.test/agy@sha256:" + "1".repeat(64), substrateGeminiImage: "example.test/agy-review@sha256:" + "2".repeat(64) };
const configured = (entry: unknown) => ({ codingAgentAddons: parseCodingAgentAddons(JSON.stringify([entry])) });
const config = configured({ ...addon, approvedMrPatch: scope });
const headSha = "a".repeat(40);
const approver = { username: "approver", gitlabUserId: 79 };

it("scopes AGY proposals independently of ordinary review, session and implementation permissions", async () => {
  expect(addonCapabilities(config.codingAgentAddons[0]!, true)).toEqual({ docker: ["review"], substrate: ["review"] });
  for (const invalid of [{ id: "addon-other", substrateGeminiImage: undefined }, { operations: undefined },
    { operations: ["review", "implementation"] }, { approvedMrPatch: { ...scope, projectPath: "*" } }]) {
    expect(() => configured({ ...addon, approvedMrPatch: scope, ...invalid })).toThrow();
  }
  const support = createAddonRunnerSupport(config);
  const plan = { project, mergeRequest, agent, trigger: "MR_FIX_PLAN" as const };
  expect(await createAddonRunnerSupport(configured(addon))(plan)).toMatchObject({ status: "rejected" });
  expect(await support(plan)).toMatchObject({ status: "supported" });
  expect(await support({ ...plan, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" })).toMatchObject({ status: "supported" });
  for (const trigger of ["SLASH_BATCH", "SLASH_FIX", "MR_FIX_PLAN_REVISED", "ISSUE_PLAN_APPROVED_IMPLEMENTATION", "SESSION_OPEN"] as const) {
    expect(await support({ ...plan, trigger })).toMatchObject({ status: "rejected" });
  }
  for (const other of [{ ...project, id: 18 }, { ...project, pathWithNamespace: "fixture/other" }]) {
    expect(await support({ ...plan, project: other })).toMatchObject({ status: "rejected" });
    expect(await support({ ...plan, mergeRequest: { ...mergeRequest, sourceProject: other } })).toMatchObject({ status: "rejected" });
  }
});

it("rejects extra material, path traversal and deceptive or multiple lines without echoing the response", async () => {
  const original = parseAgyPatch(await readFile("fixtures/agy-addon/proposal.json", "utf8"));
  for (const patch of [{ extra: "do-not-log" }, { path: "../other" }, { path: ".git/config" },
    { after: "first\nsecond" }, { after: "line\u202e" }, { line: 0 }, { after: original.before }]) {
    expect(() => parseAgyPatch(JSON.stringify({ ...original, ...patch }))).toThrow(/^AGY must propose exactly one single-line replacement as JSON$/);
  }
});

describe.each(["docker", "substrate"])("AGY approval boundary on %s", backend => {
  it("rejects missing, stale, tampered and misattributed approvals before any publication authority is acquired", async () => {
    const root = await mkdtemp(join(tmpdir(), "agy-plan-"));
    try {
      const store = new InMemoryStore();
      const mr = { agent, project, mergeRequest, headSha, generation: 1 };
      const route = backend === "substrate" ? { runnerSubstrateReview: true } : {};
      const origin = await store.createTask({ ...mr, trigger: "MR_FIX_PLAN",
        command: { kind: "fix", agent, instruction: "Fix sum.js to add the two arguments." },
        triggerActor: { username: "planner", gitlabUserId: 7 }, payload: { ...route, agyMrPatch: "plan" } });
      const source = (await store.updateTask(origin.id, { status: "COMPLETED" }))!;
      const replacement = parseAgyPatch(await readFile("fixtures/agy-addon/proposal.json", "utf8"));
      const markdown = renderAgyPatchPlan(source, replacement, "b".repeat(40));
      const sourcePath = join(root, "source.md");
      await writeFile(sourcePath, markdown);
      const artifact = await store.createMergeRequestPlanArtifact({
        taskId: source.id, projectId: project.id, mergeRequestIid: mergeRequest.iid, headSha, generation: 1,
        sourceBranch: mergeRequest.sourceBranch, targetBranch: mergeRequest.targetBranch, sourcePath, planHash: planHash(markdown),
        sourceTokenHash: "fixture", publicSourceUrl: "https://example.test/source", plannotatorUrl: "https://example.test/annotation",
      });
      const untrusted = '<svg onload="alert()"></svg><img src="https://asset.example.test"> ![x](https://asset.example.test/image)';
      const preview = renderPlanArchivePage({ artifact, task: source, actions: [], publicBaseUrl: "https://example.test",
        archiveUrl: "https://example.test/plan", scriptNonce: "fixture",
        markdown: renderAgyPatchPlan(source, { ...replacement, after: untrusted }, "b".repeat(40)) });
      expect(preview).toContain("&lt;svg");
      expect(preview).not.toMatch(/<svg|<img|(?:src|href)="https:\/\/asset\.example\.test/i);
      const task = await store.createTask({ ...mr, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", approvalActor: approver,
        payload: { ...route, agyMrPatch: "publish", approvedPlan: {
          artifactId: artifact.id, approvalNoteId: "42", planHash: artifact.planHash,
        } } });
      await store.updateTask(task.id, { status: "RUNNING", runOwner: "worker", runClaimUntil: "2100-01-01T00:00:00Z" });
      await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid,
        generation: 1, headSha, status: "OPEN", containerId: "", workspacePath: "" });
      const authorize = vi.fn();
      const push = vi.fn();
      const publish = () => publishSubstrateApprovedMrCandidate(task, "worker", { approvedAgyPatch: config }, {
        store, authorize, readSource: vi.fn(), workspace: { prepareVerifiedImplementationReference: vi.fn(),
          createVerifiedImplementationCommit: vi.fn(), publishVerifiedImplementationCommit: push },
      }, new AbortController().signal);
      await expect(publish()).rejects.toThrow("Approved plan does not belong");
      await store.approveMergeRequestPlanArtifact({ artifactId: artifact.id, implementationTaskId: task.id,
        approvalActor: approver, approvedByUsername: approver.username, approvalNoteId: "42" });
      expect(readApprovedAgyPatch(config, task, source, markdown).replacement).toEqual(replacement);
      for (const changed of [{ ...source, headSha: "c".repeat(40) }, { ...source, generation: 2 },
        { ...source, mergeRequest: { ...mergeRequest, iid: 3 } }, { ...source, mergeRequest: { ...mergeRequest, sourceBranch: "other" } },
        { ...source, payload: { runnerSubstrateReview: backend !== "substrate", agyMrPatch: "plan" } }]) {
        expect(() => readApprovedAgyPatch(config, task, changed, markdown)).toThrow();
      }
      expect(() => readApprovedAgyPatch(config, task, source, markdown + "another patch")).toThrow();
      await writeFile(sourcePath, markdown.replace(replacement.after, "different line"));
      await expect(publish()).rejects.toThrow("approved hash");
      await writeFile(sourcePath, markdown);
      await store.updateTask(task.id, { approvalActor: source.triggerActor });
      await expect(publish()).rejects.toThrow("authorization bound");
      expect(authorize).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
