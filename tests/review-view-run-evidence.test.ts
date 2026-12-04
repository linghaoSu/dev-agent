import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { GitLabRequestError, GitLabResponseTooLargeError, readBodyUpTo } from "../packages/gitlab/src/client.ts";
import type {
  GitLabPipelineJobDetails,
  GitLabPipelineSummary,
  GitLabPipelineTestReport,
} from "../packages/gitlab/src/client.ts";
import type { DiffSnapshot, Evidence, NormalizedReviewView, RunEvidence, Task } from "../packages/shared/src/index.ts";
import { normalizeReviewView, type EvidenceCheck, type ReviewViewVerifier } from "../apps/server/src/modules/review-view/normalize.ts";
import {
  collectRunContext,
  createJUnitReportReader,
  createRunEvidenceChecker,
  JUnitReportCache,
  suiteNameOfJob,
  type BrowserOperationRecord,
  type RunEvidenceGitLabClient,
  type RunEvidenceSources,
} from "../apps/server/src/modules/review-view/run-evidence.ts";
import { reviewViewSchema } from "../apps/server/src/modules/review-view/schema.ts";
import { REVIEW_VIEW_RESULT_CONTRACT } from "../apps/server/src/prompt-contract.ts";

/** §18.4 run evidence: JUnit reader, `runs` context, V20 checker and its effect on the view. */

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const MERGED = "c".repeat(40);
const PROJECT = 7;
const MR = 42;

const report: GitLabPipelineTestReport = {
  test_suites: [
    {
      name: "test:unit",
      total_count: 3,
      failed_count: 1,
      test_cases: [
        { name: "登录失败时显示错误提示", classname: "tests/login.test.ts", status: "success", execution_time: 0.412 },
        {
          name: "会话过期后跳回登录页",
          classname: "tests/session.test.ts",
          status: "failed",
          execution_time: 1.53,
          stack_trace: "AssertionError: expected '/settings' to be '/login'",
        },
        { name: "旧接口", classname: "tests/legacy.test.ts", status: "skipped" },
      ],
    },
  ],
};

const job = (id: number, name: string, junit = true): GitLabPipelineJobDetails => ({
  id,
  name,
  status: "success",
  web_url: `https://gitlab.test/jobs/${id}`,
  ...(junit ? { artifacts: [{ file_type: "junit" }] } : { artifacts: [{ file_type: "archive" }] }),
});

const pipelines: Record<number, GitLabPipelineSummary> = {
  100: { id: 100, sha: HEAD, ref: "feature", status: "success", web_url: "https://gitlab.test/pipelines/100" },
  101: { id: 101, sha: OTHER, ref: "feature", status: "success" },
  102: { id: 102, sha: MERGED, ref: `refs/merge-requests/${MR}/merge`, status: "success" },
  103: { id: 103, sha: HEAD, ref: "feature", status: "running" },
};

function fakeClient(overrides: Partial<RunEvidenceGitLabClient> = {}): RunEvidenceGitLabClient & { reportCalls: number } {
  const client = {
    reportCalls: 0,
    listMergeRequestPipelines: async () => [pipelines[102]!, pipelines[101]!],
    listPipelinesForSha: async () => [pipelines[100]!],
    getPipeline: async (_project: number | string, id: number | string) => {
      const found = pipelines[Number(id)];
      if (!found) throw new GitLabRequestError(404, "{\"message\":\"404 Not found\"}");
      return found;
    },
    listPipelineJobsWithArtifacts: async () => [job(200, "test:unit"), job(201, "lint", false)],
    getCommit: async (_project: number | string, sha: string) => ({ id: sha, parent_ids: sha === MERGED ? ["0".repeat(40), HEAD] : [] }),
    async getPipelineTestReport() {
      client.reportCalls += 1;
      return structuredClone(report);
    },
    ...overrides,
  };
  return client;
}

const task = (overrides: Partial<Task> = {}): Task => ({
  id: "t-shot",
  trigger: "SLASH_FIX",
  status: "COMPLETED",
  project: { id: PROJECT, pathWithNamespace: "g/p" },
  mergeRequest: { iid: MR },
  headSha: HEAD,
  ...overrides,
} as unknown as Task);

const operations: BrowserOperationRecord[] = [
  { operationId: "op-12", action: "click 保存", url: "http://console.test/settings", screenshotPath: "sessions/s1/screenshots/op-12.png", videoPath: "sessions/s1/videos/session.mp4", videoTimeMs: 12400 },
  { operationId: "op-13", action: "open" },
];

function sources(overrides: Partial<RunEvidenceSources> = {}, tasks: Task[] = [task()]): RunEvidenceSources {
  const client = fakeClient();
  return {
    projectId: PROJECT,
    mergeRequestIid: MR,
    headSha: HEAD,
    client,
    reader: createJUnitReportReader({ client, projectId: PROJECT, gitlabUrl: "https://gitlab.test", cache: new JUnitReportCache() }),
    browser: {
      listMergeRequestTasks: async () => tasks,
      getTask: async (id) => tasks.find((candidate) => candidate.id === id),
      readOperations: async () => operations,
    },
    ...overrides,
  };
}

const run = (overrides: Partial<RunEvidence> = {}): RunEvidence => ({
  id: "r1",
  kind: "run",
  label: "JUnit · 登录失败提示",
  test: { pipelineId: 100, jobId: 200, suite: "test:unit", classname: "tests/login.test.ts", name: "登录失败时显示错误提示", status: "passed" },
  ...overrides,
});

const signal = () => new AbortController().signal;

describe("run evidence checker (§18.4.6)", () => {
  it("passes a real case on a head pipeline and returns the report's details", async () => {
    const check = await createRunEvidenceChecker(sources())(run(), signal());
    expect(check.test).toEqual({
      outcome: "ok",
      detail: {
        status: "passed",
        suite: "test:unit",
        classname: "tests/login.test.ts",
        jobName: "test:unit",
        jobWebUrl: "https://gitlab.test/jobs/200",
        pipelineWebUrl: "https://gitlab.test/pipelines/100",
        durationMs: 412,
      },
    });
  });

  it("reports a forged case name as missing", async () => {
    const check = await createRunEvidenceChecker(sources())(run({ test: { ...run().test!, name: "伪造的用例" } }), signal());
    expect(check.test).toMatchObject({ outcome: "missing" });
    expect((check.test as { note: string }).note).toContain("伪造的用例");
  });

  it("reports a claimed pass of a failed case as a status mismatch with the failure output", async () => {
    const check = await createRunEvidenceChecker(sources())(
      run({ test: { pipelineId: 100, jobId: 200, classname: "tests/session.test.ts", name: "会话过期后跳回登录页", status: "passed" } }),
      signal(),
    );
    expect(check.test).toMatchObject({ outcome: "status", actual: "failed" });
    expect((check.test as { note: string }).note).toContain("AssertionError");
  });

  it("rejects a pipeline on another commit, and an unknown pipeline", async () => {
    const checker = createRunEvidenceChecker(sources());
    expect((await checker(run({ test: { ...run().test!, pipelineId: 101 } }), signal())).test).toMatchObject({ outcome: "missing" });
    expect((await checker(run({ test: { ...run().test!, pipelineId: 999 } }), signal())).test).toMatchObject({ outcome: "missing" });
  });

  it("accepts a merged-results pipeline whose commit has the head as second parent", async () => {
    const check = await createRunEvidenceChecker(sources())(run({ test: { ...run().test!, pipelineId: 102 } }), signal());
    expect(check.test).toMatchObject({ outcome: "ok" });
  });

  it("rejects a job of another pipeline, a job without JUnit and a wrong suite", async () => {
    const checker = createRunEvidenceChecker(sources());
    expect((await checker(run({ test: { ...run().test!, jobId: 777 } }), signal())).test).toMatchObject({ outcome: "missing" });
    expect((await checker(run({ test: { ...run().test!, jobId: 201 } }), signal())).test).toMatchObject({ outcome: "missing" });
    expect((await checker(run({ test: { ...run().test!, suite: "test:e2e" } }), signal())).test).toMatchObject({ outcome: "missing" });
  });

  it("cannot tell when GitLab fails, the report is too large, or the pipeline is still running", async () => {
    const failing = fakeClient({ getPipeline: async () => { throw new GitLabRequestError(500, "boom"); } });
    const down = sources({ client: failing, reader: createJUnitReportReader({ client: failing, projectId: PROJECT, gitlabUrl: "x", cache: new JUnitReportCache() }) });
    expect((await createRunEvidenceChecker(down)(run(), signal())).test).toMatchObject({ outcome: "unreachable" });

    const huge = fakeClient({ getPipelineTestReport: async () => { throw new GitLabResponseTooLargeError(8); } });
    const big = sources({ client: huge, reader: createJUnitReportReader({ client: huge, projectId: PROJECT, gitlabUrl: "x", cache: new JUnitReportCache() }) });
    const tooLarge = (await createRunEvidenceChecker(big)(run(), signal())).test;
    expect(tooLarge).toMatchObject({ outcome: "unreachable" });
    expect((tooLarge as { note: string }).note).toContain("8 MB");

    const running = await createRunEvidenceChecker(sources())(run({ test: { ...run().test!, pipelineId: 103, name: "还没跑到的用例" } }), signal());
    expect(running.test).toMatchObject({ outcome: "unreachable" });
  });

  it("checks screenshots against this merge request's tasks on the same head", async () => {
    const tasks = [task(), task({ id: "t-other-mr", mergeRequest: { iid: 9 } as Task["mergeRequest"] }), task({ id: "t-old", headSha: OTHER })];
    const checker = createRunEvidenceChecker(sources({}, tasks));
    const shot = (taskId: string, operationId = "op-12") => checker({ id: "s", kind: "run", label: "截图", browser: { taskId, operationId } }, signal());
    expect((await shot("t-shot")).browser).toEqual({
      outcome: "ok",
      detail: {
        screenshotPath: "sessions/s1/screenshots/op-12.png",
        videoPath: "sessions/s1/videos/session.mp4",
        videoTimeMs: 12400,
        action: "click 保存",
        url: "http://console.test/settings",
      },
    });
    expect((await shot("t-other-mr")).browser).toMatchObject({ outcome: "missing" });
    expect((await shot("t-old")).browser).toMatchObject({ outcome: "missing" });
    expect((await shot("t-gone")).browser).toMatchObject({ outcome: "missing" });
    expect((await shot("t-shot", "op-13")).browser).toMatchObject({ outcome: "missing" });
    expect((await shot("t-shot", "op-99")).browser).toMatchObject({ outcome: "missing" });
  });
});

describe("review fixes (!223)", () => {
  it("reads a fresh report after a job of the same pipeline is retried", async () => {
    const client = fakeClient();
    const reader = createJUnitReportReader({ client, projectId: PROJECT, gitlabUrl: "x", cache: new JUnitReportCache() });
    const before = { ...pipelines[100]!, status: "failed", updated_at: "2026-11-11T01:00:00Z" };
    await reader.read(before);
    await reader.read(before);
    expect(client.reportCalls).toBe(1);
    await reader.read({ ...before, status: "success", updated_at: "2026-11-11T01:20:00Z" });
    expect(client.reportCalls).toBe(2);
  });

  it("does not attribute a parallel suite's case to one shard", async () => {
    const shards = [job(300, "test:unit 1/2"), job(301, "test:unit 2/2")];
    const client = fakeClient({ listPipelineJobsWithArtifacts: async () => shards });
    const reader = createJUnitReportReader({ client, projectId: PROJECT, gitlabUrl: "x", cache: new JUnitReportCache() });
    const check = await createRunEvidenceChecker(sources({ client, reader }))(run({ test: { ...run().test!, jobId: 300 } }), signal());
    expect(check.test).toMatchObject({ outcome: "ok", detail: { jobName: "test:unit（2 个并行作业之一）", parallelJobs: 2 } });
    expect((check.test as { detail: { jobWebUrl?: string } }).detail.jobWebUrl).toBeUndefined();

    const context = await collectRunContext(sources({ client, reader }), "t-self");
    const listed = context.pipelines.find((pipeline) => pipeline.pipelineId === 100)!.jobs;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ jobId: 300, name: "test:unit", parallelJobIds: [300, 301] });
  });
});

describe("JUnit report reader (§18.4.4)", () => {
  it("caches finished pipelines only", async () => {
    const client = fakeClient();
    const reader = createJUnitReportReader({ client, projectId: PROJECT, gitlabUrl: "x", cache: new JUnitReportCache() });
    await reader.read(pipelines[100]!);
    await reader.read(pipelines[100]!);
    expect(client.reportCalls).toBe(1);
    await reader.read(pipelines[103]!);
    await reader.read(pipelines[103]!);
    expect(client.reportCalls).toBe(3);
  });

  it("evicts the least recently used entry and expires old ones", () => {
    let now = 0;
    const cache = new JUnitReportCache(2, 1000, () => now);
    const empty = { suites: [], truncated: false };
    cache.set("a", empty);
    cache.set("b", empty);
    cache.get("a");
    cache.set("c", empty);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(empty);
    now = 5000;
    expect(cache.get("c")).toBeUndefined();
  });

  it("aborts a body past the byte limit, declared or streamed", async () => {
    await expect(readBodyUpTo(new Response("x".repeat(20), { headers: { "content-length": "20" } }), 10)).rejects.toBeInstanceOf(GitLabResponseTooLargeError);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 5; index += 1) controller.enqueue(new TextEncoder().encode("12345"));
        controller.close();
      },
    });
    await expect(readBodyUpTo(new Response(stream), 12)).rejects.toBeInstanceOf(GitLabResponseTooLargeError);
    expect(await readBodyUpTo(new Response("{\"ok\":1}"), 100)).toBe("{\"ok\":1}");
  });

  it("names a parallel job's suite after its base name", () => {
    expect(suiteNameOfJob("rspec 2/3")).toBe("rspec");
    expect(suiteNameOfJob("test:unit")).toBe("test:unit");
  });
});

describe("runs context (§18.4.3)", () => {
  it("lists head and merged-result pipelines with their JUnit cases, failures first, and this MR's screenshots", async () => {
    const tasks = [task(), task({ id: "t-old", headSha: OTHER })];
    const context = await collectRunContext(sources({}, tasks), "t-self");
    expect(context.selfTaskId).toBe("t-self");
    expect(context.pipelines.map((pipeline) => [pipeline.pipelineId, pipeline.on])).toEqual([[102, "merged_result"], [100, "head"]]);
    const unit = context.pipelines[1]!.jobs;
    expect(unit.map((entry) => entry.jobId)).toEqual([200]);
    expect(unit[0]!.cases.map((testCase) => testCase.status)).toEqual(["failed", "passed", "skipped"]);
    expect(context.browser).toEqual([
      { taskId: "t-shot", trigger: "SLASH_FIX", operations: [{ operationId: "op-12", action: "click 保存", url: "http://console.test/settings", hasVideo: true }] },
    ]);
    expect(context.notes).toBeUndefined();
  });

  it("records why the list is incomplete instead of failing", async () => {
    const client = fakeClient({ listPipelineJobsWithArtifacts: async () => { throw new Error("GitLab down"); } });
    const context = await collectRunContext(
      sources({ client, reader: createJUnitReportReader({ client, projectId: PROJECT, gitlabUrl: "x", cache: new JUnitReportCache() }) }),
      "t-self",
    );
    expect(context.notes?.[0]).toContain("GitLab down");
  });
});

// ---------------------------------------------------------------------------
// V20 inside normalizeReviewView
// ---------------------------------------------------------------------------

const sample = JSON.parse(
  readFileSync(new URL("../apps/web/src/views/review/fixtures/sample-review-view.json", import.meta.url), "utf8"),
) as { diff: DiffSnapshot; content: NormalizedReviewView };

function rawWithRun(evidence: RunEvidence[], citeFrom: { criterion?: boolean; fact?: string } = {}): any {
  const raw = structuredClone(sample.content) as any;
  raw.units = raw.units.filter((unit: any) => !unit.synthetic);
  raw.readingOrder = raw.readingOrder.filter((id: string) => raw.units.some((unit: any) => unit.unitId === id));
  raw.evidence.push(...evidence);
  const u1 = raw.units.find((unit: any) => unit.unitId === "u1");
  if (citeFrom.criterion !== false) {
    // u1's first criterion now rests on the run alone.
    u1.criteria.items[0].evidenceIds = evidence.map((item) => item.id);
  }
  if (citeFrom.fact) {
    u1.narrative.facts.push({ text: "单测覆盖了失败分支", evidenceId: citeFrom.fact });
  }
  return raw;
}

function verifierWith(runSources: RunEvidenceSources): ReviewViewVerifier {
  const ok = (_evidence: Evidence): Promise<EvidenceCheck> => Promise.resolve({ verified: true });
  return { source: ok, doc: ok, history: ok, ticket: ok, graph: ok, finding: ok, run: createRunEvidenceChecker(runSources) };
}

const viewContext = {
  generation: 1,
  lifecycle: { status: "OPEN", generation: 1, headSha: sample.diff.headSha },
  findings: [{ category: "issue", severity: "medium" }, { category: "question" }, { category: "issue" }, { category: "suggestion" }],
};

async function normalize(raw: any, runSources: RunEvidenceSources = sources()) {
  return normalizeReviewView(raw, structuredClone(sample.diff), viewContext, verifierWith(runSources));
}

const rules = (issues: Array<{ rule: string }>) => issues.map((issue) => issue.rule);

describe("V20 in normalizeReviewView", () => {
  it("keeps a verified run with its details and lets it carry a done criterion", async () => {
    const result = await normalize(rawWithRun([run()]));
    expect(result.status).toBe("READY");
    const kept = result.content!.evidence.find((item) => item.id === "r1")!;
    expect(kept).toMatchObject({ kind: "run", verification: "verified", run: { test: { status: "passed", jobName: "test:unit" } } });
    expect(result.content!.units.find((unit) => unit.unitId === "u1")!.criteria!.items[0]!.status).toBe("done");
    expect(rules(result.validation.repairs)).not.toContain("V20.missing");
  });

  it("removes a forged case and turns its citations into plain text", async () => {
    const forged = run({ test: { ...run().test!, name: "伪造的用例" } });
    const result = await normalize(rawWithRun([forged], { fact: "r1" }));
    expect(result.content!.evidence.some((item) => item.id === "r1")).toBe(false);
    expect(rules(result.validation.repairs)).toEqual(expect.arrayContaining(["V20.missing", "V6.dangling", "V5.downgrade"]));
    const u1 = result.content!.units.find((unit) => unit.unitId === "u1")!;
    expect(u1.narrative.facts.at(-1)).toEqual({ text: "单测覆盖了失败分支" });
    expect(u1.criteria!.items[0]!.evidenceIds).toEqual([]);
    expect(u1.criteria!.items[0]!.status).toBe("no_evidence");
  });

  it("turns a status mismatch into a gap and downgrades the criterion", async () => {
    const wrong = run({ test: { pipelineId: 100, jobId: 200, classname: "tests/session.test.ts", name: "会话过期后跳回登录页", status: "passed" } });
    const result = await normalize(rawWithRun([wrong]));
    const gap = result.content!.evidence.find((item) => item.id === "r1")!;
    expect(gap).toMatchObject({ kind: "gap", verification: "not_applicable" });
    expect((gap as { description: string }).description).toContain("『失败』");
    expect(rules(result.validation.repairs)).toEqual(expect.arrayContaining(["V20.status", "V5.downgrade"]));
    expect(result.content!.units.find((unit) => unit.unitId === "u1")!.criteria!.items[0]!.status).toBe("no_evidence");
  });

  it("removes a run whose pipeline is not on the head", async () => {
    const result = await normalize(rawWithRun([run({ test: { ...run().test!, pipelineId: 101 } })]));
    expect(result.content!.evidence.some((item) => item.id === "r1")).toBe(false);
    expect(rules(result.validation.repairs)).toContain("V20.missing");
  });

  it("downgrades a done criterion resting on a verified failed test (V20.criterion)", async () => {
    const failed = run({ test: { pipelineId: 100, jobId: 200, classname: "tests/session.test.ts", name: "会话过期后跳回登录页", status: "failed" } });
    const result = await normalize(rawWithRun([failed]));
    const item = result.content!.units.find((unit) => unit.unitId === "u1")!.criteria!.items[0]!;
    expect(item.status).toBe("no_evidence");
    expect(item.detail.startsWith("（引用的测试未通过）")).toBe(true);
    expect(rules(result.validation.repairs)).toContain("V20.criterion");
  });

  it("drops only the forged screenshot part of a run that also has a real test", async () => {
    const mixed = run({ browser: { taskId: "t-gone", operationId: "op-12" } });
    const result = await normalize(rawWithRun([mixed]));
    const kept = result.content!.evidence.find((item) => item.id === "r1") as RunEvidence & { verification: string };
    expect(kept.browser).toBeUndefined();
    expect(kept.verification).toBe("verified");
    expect(result.validation.repairs.find((issue) => issue.rule === "V20.missing")!.path).toMatch(/\.browser$/);
  });

  it("leaves a run unverified when GitLab cannot be read, and removes an empty one", async () => {
    const failing = fakeClient({ getPipeline: async () => { throw new GitLabRequestError(502, "bad gateway"); } });
    const down = sources({ client: failing, reader: createJUnitReportReader({ client: failing, projectId: PROJECT, gitlabUrl: "x", cache: new JUnitReportCache() }) });
    const result = await normalize(rawWithRun([run(), { id: "r2", kind: "run", label: "空" }], { criterion: false, fact: "r1" }), down);
    expect(result.content!.evidence.find((item) => item.id === "r1")).toMatchObject({ verification: "unverified" });
    expect(result.content!.evidence.some((item) => item.id === "r2")).toBe(false);
    expect(rules(result.validation.repairs)).toContain("V20.empty");
    expect(rules(result.validation.warnings)).toContain("V4.unverified");
  });

  it("leaves run evidence unverified for a verifier without run support", async () => {
    const ok = (_evidence: Evidence): Promise<EvidenceCheck> => Promise.resolve({ verified: true });
    const result = await normalizeReviewView(
      rawWithRun([run()], { criterion: false, fact: "r1" }),
      structuredClone(sample.diff),
      viewContext,
      { source: ok, doc: ok, history: ok, ticket: ok, graph: ok, finding: ok },
    );
    expect(result.content!.evidence.find((item) => item.id === "r1")).toMatchObject({ verification: "unverified" });
  });
});

describe("run evidence wire format", () => {
  it("parses run evidence and strips a smuggled server-side `run` detail", () => {
    const raw = rawWithRun([{ ...run(), run: { test: { status: "passed" } } } as unknown as RunEvidence]);
    const parsed = reviewViewSchema.parse(raw);
    const entry = parsed.evidence.find((item) => item.id === "r1")!;
    expect(entry.kind).toBe("run");
    expect("run" in entry).toBe(false);
  });

  it("documents run evidence in the result contract", () => {
    expect(REVIEW_VIEW_RESULT_CONTRACT).toContain("`run` {test?: {pipelineId, jobId");
    expect(REVIEW_VIEW_RESULT_CONTRACT).toContain("`runs`");
  });
});
