import { expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { previewSummary, verifyFixPreview } from "../apps/server/src/worker-support/fix-preview.ts";

const before = "a".repeat(40), sha = "b".repeat(40);
const check = { deployJob: "deploy", playwrightJob: "browser" };
const input = { before, sha, check, projectId: 17, iid: 9, sourceBranch: "patch", targetBranch: "main", taskId: "one" };
const mr = { iid: 9, state: "opened", source_project_id: 17, target_project_id: 17,
  source_branch: "patch", target_branch: "main", sha, head_pipeline: { id: 42, sha } };
const deploy = { id: 1, name: "deploy", status: "success", finished_at: "2026-02-01T01:00:00Z" };
const browser = { id: 2, name: "browser", status: "success", started_at: "2026-02-01T01:00:03Z", artifacts: [{ file_type: "junit" }] };
function fixture() {
  const controller = new AbortController();
  return {
    controller,
    getMergeRequest: vi.fn(async () => mr),
    getBranchHeadSha: vi.fn(async () => sha),
    listPipelineJobsWithArtifacts: vi.fn(async () => [deploy, browser]),
    getPipelineTestReport: vi.fn(async () => ({ test_suites: [
      { name: "browser", total_count: 1, test_cases: [{ status: "success", system_output: "private" }] },
    ] })),
  };
}

// Fake clock advances do not drive node:timers/promises on the CI runtime.
vi.mock("node:timers/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:timers/promises")>(),
  setTimeout: vi.fn(async () => undefined),
}));

it("accepts only numeric project scopes and two distinct job names", () => {
  const load = (data: unknown) => loadConfig({ MR_FIX_PREVIEW_CHECKS: JSON.stringify(data) }).mrFixPreviewChecks;
  expect(load(undefined)).toBeUndefined();
  expect(load({ 17: check })).toEqual({ 17: check });
  for (const bad of [{ "17/9": check }, { 17: { ...check, playwrightJob: "deploy" } }, { 17: { ...check, token: "private" } }]) {
    expect(() => load(bad)).toThrow(/^MR_FIX_PREVIEW_CHECKS requires [^\n]+project ID$/);
  }
});

it("waits through stale MR metadata and running jobs, then ties the result to the original task", async () => {
  const client = fixture();
  client.getMergeRequest.mockResolvedValueOnce({ ...mr, head_pipeline: { id: 40, sha: before } });
  client.listPipelineJobsWithArtifacts.mockResolvedValueOnce([deploy, { ...browser, status: "running" }]);
  const fixPreview = await verifyFixPreview(client, input, client.controller.signal);
  expect(client.listPipelineJobsWithArtifacts.mock.calls).toEqual(Array(2).fill([17, 42, expect.any(AbortSignal), "all"]));
  expect(fixPreview).toEqual({ taskId: "one", sha, pipelineId: 42, count: 1 });
  expect(previewSummary("two", { fixPreview })).toBeUndefined();
  expect(previewSummary("one", { fixPreview })).toContain(sha);
});

it("does not accept a fork, an unchanged branch, or a different head at writeback", async () => {
  const client = fixture();
  await expect(verifyFixPreview(client, { ...input, sha: before }, client.controller.signal)).rejects.toThrow("新提交");
  client.getMergeRequest.mockResolvedValueOnce({ ...mr, source_project_id: 99 });
  await expect(verifyFixPreview(client, input, client.controller.signal)).rejects.toThrow("分支已变化");
  expect(client.listPipelineJobsWithArtifacts).not.toHaveBeenCalled();
  client.getBranchHeadSha.mockResolvedValueOnce(sha).mockResolvedValueOnce("c".repeat(40));
  await expect(verifyFixPreview(client, input, client.controller.signal)).rejects.toThrow("不一致");
});

it("does not count skipped, stale, or empty checks as browser proof", async () => {
  const client = fixture(), run = () => verifyFixPreview(client, input, client.controller.signal);
  client.listPipelineJobsWithArtifacts.mockResolvedValueOnce([deploy, { ...browser, status: "skipped" }]);
  await expect(run()).rejects.toThrow("未执行");
  client.listPipelineJobsWithArtifacts.mockResolvedValueOnce([deploy, { ...browser, started_at: "2026-02-01T00:59:00Z" }]);
  await expect(run()).rejects.toThrow("部署后");
  client.getPipelineTestReport.mockResolvedValueOnce({ test_suites: [] });
  await expect(run()).rejects.toThrow("报告缺失");
  client.getPipelineTestReport.mockResolvedValueOnce({ test_suites: [
    { name: "browser", total_count: 1, test_cases: [{ status: "skipped", system_output: "private" }] },
  ] });
  await expect(run()).rejects.toThrow(/未通过用例。$/);
});

it("stops waiting when the task is cancelled", async () => {
  const client = fixture();
  client.controller.abort(new Error("cancelled"));
  await expect(verifyFixPreview(client, input, client.controller.signal)).rejects.toThrow("cancelled");
  expect(client.getMergeRequest).not.toHaveBeenCalled();
});
