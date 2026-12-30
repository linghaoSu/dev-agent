import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { fixPreviewCheck, parseFixPreviewChecks, previewSummary, readFixPreviewReceipt, verifyFixPreview, type FixPreviewAttempt } from "../apps/server/src/worker-support/fix-preview.ts";

const before = "a".repeat(40), sha = "b".repeat(40);
const check = { deployJob: "deploy", playwrightJob: "browser" };
const preview = { sourceBranches: ["patch"], previewUrl: "https://preview.example/project-{iid}/", playwrightSocket: "/run/check.sock" };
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
    compareRefs: vi.fn(async () => ({ diffs: [{ old_path: "item.js", new_path: "item.js" }] })),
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

it("accepts distinct jobs or a trusted browser on a project and MR specific HTTPS path", () => {
  const load = (data: unknown) => loadConfig({ MR_FIX_PREVIEW_CHECKS: JSON.stringify(data) }).mrFixPreviewChecks;
  expect(load(undefined)).toBeUndefined();
  expect(load({ 17: check, 18: preview })).toEqual({ 17: check, 18: preview });
  for (const previewUrl of ["http://preview.example/{iid}/", "https://{iid}.example/", "https://preview.example/static/",
    "https://user:secret@preview.example/{iid}/", "https://preview.example/{iid}/../", "https://preview.example/?key={iid}"]) {
    expect(() => load({ 17: { ...preview, previewUrl } })).toThrow(/^MR_FIX_PREVIEW_CHECKS requires [^\n]+project ID$/);
  }
  for (const bad of [{ "17/9": check }, { 17: { ...check, playwrightJob: "deploy" } }, { 17: { ...check, token: "private" } }]) {
    expect(() => load(bad)).toThrow(/^MR_FIX_PREVIEW_CHECKS requires [^\n]+project ID$/);
  }
});

it("limits a trial policy to its own MR and does not poll during a manual retry", async () => {
  const policy = { ...preview, mergeRequestIid: input.iid };
  const checks = parseFixPreviewChecks(JSON.stringify({ 17: policy }));
  expect(fixPreviewCheck(checks, 17, 9)).toEqual(policy);
  expect(fixPreviewCheck(checks, 17, 10)).toBeUndefined();
  expect(fixPreviewCheck(checks, 17)).toBeUndefined();
  expect(() => parseFixPreviewChecks(JSON.stringify({ 17: { ...policy, mergeRequestIid: 0 } }))).toThrow();
  const client = fixture();
  await expect(verifyFixPreview(client, { ...input, check: policy, iid: 10 }, client.controller.signal)).rejects.toThrow("独立源分支");
  expect(client.getMergeRequest).not.toHaveBeenCalled();
  client.listPipelineJobsWithArtifacts.mockResolvedValueOnce([deploy, { ...browser, status: "pending" }]);
  await expect(verifyFixPreview(client, { ...input, singleAttempt: true }, client.controller.signal)).rejects.toThrow("尚未就绪");
  expect(client.listPipelineJobsWithArtifacts).toHaveBeenCalledOnce();
});

it("rejects untrusted branches and empty commits before checking the preview", async () => {
  const client = fixture(), signal = client.controller.signal;
  await expect(verifyFixPreview(client, { ...input, check: preview, sourceBranch: "patch-copy" }, signal)).rejects.toThrow("受信任");
  await expect(verifyFixPreview(client, { ...input, check: preview, targetBranch: "patch" }, signal)).rejects.toThrow("独立");
  expect(client.getMergeRequest).not.toHaveBeenCalled();
  client.compareRefs.mockResolvedValue({ diffs: [] });
  for (const policy of [preview, check]) {
    await expect(verifyFixPreview(client, { ...input, check: policy }, signal)).rejects.toThrow("没有文件变化");
  }
  expect(client.listPipelineJobsWithArtifacts).not.toHaveBeenCalled();
});

it("waits for the served revision, rejects stale or malformed proof and rechecks the remote branch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fix-preview-"));
  const playwrightSocket = join(directory, "preview.sock");
  const client = fixture(), signal = client.controller.signal;
  const run = () => verifyFixPreview(client, { ...input, check: { ...preview, playwrightSocket } }, signal);
  let calls = 0, response: unknown = { sha, count: 2 };
  let stage: string | undefined;
  client.getMergeRequest.mockResolvedValueOnce({ ...mr, sha: before });
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const server = createServer((_request, reply) => {
    calls++;
    // The MR lagged for one ordinary poll. The extra probe takes 500 ms.
    if (calls === 1) clock.mockReturnValue(10_000);
    if (calls === 2) clock.mockReturnValue(12_500);
    if (calls <= 3) return reply.writeHead(202).end();
    if (stage) return reply.writeHead(422, { "x-preview-stage": stage }).end("sensitive-error");
    reply.end(JSON.stringify(response));
  });
  try {
    await once(server.listen(playwrightSocket), "listening");
    vi.mocked(delay).mockClear();
    await expect(run()).resolves.toEqual({ taskId: input.taskId, sha, source: "playwright", count: 2 });
    expect(vi.mocked(delay).mock.calls.map(([ms]) => ms)).toEqual([10_000, 2_000, 7_500, 10_000]);
    expect(client.compareRefs).toHaveBeenCalledTimes(1);
    expect(client.compareRefs).toHaveBeenCalledWith(17, before, sha, expect.any(AbortSignal));
    expect(client.listPipelineJobsWithArtifacts).not.toHaveBeenCalled();
    expect(calls).toBe(4);
    client.getBranchHeadSha.mockResolvedValueOnce(sha).mockResolvedValueOnce(before);
    await expect(run()).rejects.toThrow("不一致");
    response = { sha: before, count: 1 };
    await expect(run()).rejects.toThrow("复验失败");
    response = { sha, count: 0 };
    await expect(run()).rejects.toThrow("复验失败");
    response = { sha, count: 1, token: "private" };
    await expect(run()).rejects.toThrow("Playwright 预览复验失败或页面版本与修复提交不一致。");
    stage = "login";
    await expect(run()).rejects.toThrow(/^Playwright 预览复验失败，未通过「登录」。$/);
    stage = "sensitive-header";
    await expect(run()).rejects.toThrow(/^Playwright 预览复验失败或页面版本与修复提交不一致。$/);
  } finally {
    clock.mockRestore();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("keeps only a matching verifier's aggregate evidence and pins subsequent retries to that check", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fix-proof-"));
  const playwrightSocket = join(directory, "preview.sock");
  const client = fixture();
  const attempts: FixPreviewAttempt[] = [];
  const run = (previous?: FixPreviewAttempt, policy = preview) => verifyFixPreview(client, {
    ...input, check: { ...policy, playwrightSocket }, previous, singleAttempt: true, onAttempt: result => attempts.push(result),
  }, client.controller.signal);
  const step = "a".repeat(64);
  const ready = { v: 1, step, browserMs: 42, loginMs: null, pageMs: 15, apiMs: 0, apiRef: 3, versionMatch: true, apiAvailable: true, fieldsMatch: true };
  let status = 200, info: Record<string, unknown> = ready;
  const requests: unknown[] = [];
  const server = createServer((request, response) => {
    requests.push(request.headers["x-preview-step"]);
    response.writeHead(status, { "x-preview-proof": JSON.stringify(info), "x-preview-stage": "api" });
    response.end(status === 200 ? JSON.stringify({ sha, count: 1 }) : "private-body");
  });
  try {
    await once(server.listen(playwrightSocket), "listening");
    await expect(run()).resolves.toMatchObject({ sha, count: 1 });
    expect(attempts[0]?.evidence).toMatchObject({ browserMs: 42, loginMs: null, pageMs: 15, apiMs: 0, apiRef: 3, fieldsMatch: true, versionMatch: true });
    expect(attempts[0]?.evidence.prepareMs).toBeGreaterThanOrEqual(42);
    expect(attempts[0]?.evidence.totalMatches).toBeUndefined();
    await expect(run(attempts[0], { ...preview, previewUrl: "https://preview.example/other-{iid}/" })).rejects.toThrow("配置");
    expect(requests).toHaveLength(1);
    status = 422;
    for (const reason of ["route_missing", "access_denied", "empty_data", "api_unavailable"]) {
      info = { v: 1, step, loginMs: 0, pageMs: 20, apiMs: null, apiRef: 3, reason };
      await expect(run(attempts[0])).rejects.not.toThrow("private");
      expect(attempts.at(-1)?.evidence).toMatchObject({ reason, failedStage: "api", loginMs: 0 });
      expect(attempts.at(-1)?.evidence.browserMs).toBeUndefined();
      expect(requests.at(-1)).toBe(step);
    }
    status = 202;
    info = { v: 1, step, loginMs: null, pageMs: 0, apiMs: null, reason: "version_mismatch", versionMatch: false };
    vi.mocked(delay).mockClear();
    await expect(run(attempts[0])).rejects.toThrow("部署后");
    expect(delay).not.toHaveBeenCalled();
    expect(attempts.at(-1)?.evidence).toMatchObject({ reason: "version_mismatch", failedStage: "page", versionMatch: false });
    status = 200;
    for (const invalid of [{ fieldsMatch: false }, { step: "b".repeat(64) }, { apiAvailable: false }, { token: "private-secret" }]) {
      info = { ...ready, ...invalid };
      await expect(run(attempts[0])).rejects.toThrow();
    }
    expect(JSON.stringify(attempts)).not.toMatch(/private|\.sock|https:|preview\.example/);
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("waits through stale MR metadata and running jobs, then ties the result to the original task", async () => {
  const client = fixture();
  client.getMergeRequest.mockResolvedValueOnce({ ...mr, head_pipeline: { id: 40, sha: before } });
  client.listPipelineJobsWithArtifacts.mockResolvedValueOnce([deploy, { ...browser, status: "running" }]);
  vi.mocked(delay).mockClear();
  const fixPreview = await verifyFixPreview(client, input, client.controller.signal);
  expect(vi.mocked(delay).mock.calls.map(([ms]) => ms)).toEqual([10_000, 10_000]);
  expect(client.listPipelineJobsWithArtifacts.mock.calls).toEqual(Array(2).fill([17, 42, expect.any(AbortSignal), "all"]));
  expect(fixPreview).toEqual({ taskId: "one", sha, pipelineId: 42, count: 1 });
  expect(previewSummary("two", { fixPreview })).toBeUndefined();
  expect(previewSummary("one", { fixPreview })).toContain(sha);
});

it("keeps the published commit retryable when GitLab replaces its pipeline", async () => {
  const client = fixture(), attempts: FixPreviewAttempt[] = [];
  const replaced = { ...mr, head_pipeline: { id: 43, sha } };
  client.getMergeRequest.mockResolvedValueOnce(mr).mockResolvedValue(replaced);
  await expect(verifyFixPreview(client, { ...input, onAttempt: attempt => attempts.push(attempt) }, client.controller.signal))
    .rejects.toThrow("流水线已变更");
  expect(attempts[0]?.evidence.reason).toBe("evidence_missing");
  await expect(verifyFixPreview(client, { ...input, previous: attempts[0], singleAttempt: true }, client.controller.signal))
    .resolves.toEqual({ taskId: input.taskId, sha, pipelineId: 43, count: 1 });
});

it("does not promote a positive test count over a failed preview comparison", () => {
  const evidence = { v: 1, source: "playwright", retry: true, versionMatch: true, apiRef: 1, apiAvailable: true };
  for (const failure of [{ versionMatch: false }, { failedStage: "api" }, { fieldsMatch: false, totalMatches: true }]) {
    const fixPreview = { taskId: "one", sha, count: 2, source: "playwright", evidence: { ...evidence, ...failure } };
    expect(readFixPreviewReceipt("one", { fixPreview })?.verified).toBe(false);
    expect(previewSummary("one", { fixPreview })).toContain("待复验");
  }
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
