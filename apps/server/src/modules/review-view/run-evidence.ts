import type {
  GitLabCommitDetails,
  GitLabPipelineJobDetails,
  GitLabPipelineSummary,
  GitLabPipelineTestReport,
} from "@ci-agent/gitlab";
import { GitLabResponseTooLargeError, isGitLabNotFoundError } from "@ci-agent/gitlab";
import type { RunEvidence, RunEvidenceDetail, RunTestStatus, Task } from "@ci-agent/shared";

import { browserArtifactsWithUrls, readBrowserArtifacts, resolveBrowserTaskArtifactDir } from "../../browser-artifacts.ts";

import type { RunEvidenceCheck, RunPartCheck } from "./normalize.ts";
import { browserTaskArtifactDirCandidates } from "../../runner-options.ts";

/**
 * §18.4 real run evidence: the GitLab JUnit reader, the `runs` section of
 * `context.json` (§18.4.3), and the V20 checker (§18.4.6).
 *
 * Both halves read GitLab with the server's bot client and share one
 * process-wide cache of finished pipelines' reports, so verifying a view
 * normally re-reads nothing prepare already read.
 */

/** §18.4.4: a report body past this is abandoned. */
export const RUN_REPORT_MAX_BYTES = 8 * 1024 * 1024;
/** §18.4.4: test cases kept per report. */
export const RUN_REPORT_MAX_CASES = 20_000;
/** §18.4.3: cases listed per job in `context.json`. */
export const RUN_CONTEXT_CASES_PER_JOB = 200;
/** §18.4.3: pipelines listed. */
export const RUN_CONTEXT_PIPELINES = 5;
/** §18.4.3: tasks whose screenshots are listed, and operations per task. */
export const RUN_CONTEXT_BROWSER_TASKS = 5;
export const RUN_CONTEXT_BROWSER_OPERATIONS = 30;
/** §18.4.3: the whole collection's budget. */
export const RUN_CONTEXT_BUDGET_MS = 15_000;
const FAILURE_MESSAGE_CHARS = 300;
const CACHE_ENTRIES = 64;
const CACHE_TTL_MS = 30 * 60 * 1000;
/** A finished pipeline's report no longer changes, so only these are cached. */
const FINISHED_PIPELINE_STATUSES = new Set(["success", "failed", "canceled", "skipped", "manual"]);
/** `listPipelineJobsWithArtifacts` reads one page; a missing job in a full page proves nothing. */
const JOBS_PAGE = 100;

export interface RunEvidenceGitLabClient {
  listMergeRequestPipelines(projectId: number | string, mergeRequestIid: number, signal?: AbortSignal): Promise<GitLabPipelineSummary[]>;
  listPipelinesForSha(projectId: number | string, sha: string, signal?: AbortSignal): Promise<GitLabPipelineSummary[]>;
  getPipeline(projectId: number | string, pipelineId: number | string, signal?: AbortSignal): Promise<GitLabPipelineSummary>;
  listPipelineJobsWithArtifacts(projectId: number | string, pipelineId: number | string, signal?: AbortSignal): Promise<GitLabPipelineJobDetails[]>;
  getCommit(projectId: number | string, sha: string, signal?: AbortSignal): Promise<GitLabCommitDetails>;
  getPipelineTestReport(
    projectId: number | string,
    pipelineId: number | string,
    options: { maxBytes: number; signal?: AbortSignal },
  ): Promise<GitLabPipelineTestReport>;
}

/** Whether a client can serve §18.4 (every method present). */
export function isRunEvidenceGitLabClient(client: unknown): client is RunEvidenceGitLabClient {
  if (typeof client !== "object" || client === null) return false;
  const candidate = client as Record<string, unknown>;
  return [
    "listMergeRequestPipelines",
    "listPipelinesForSha",
    "getPipeline",
    "listPipelineJobsWithArtifacts",
    "getCommit",
    "getPipelineTestReport",
  ].every((name) => typeof candidate[name] === "function");
}

// ---------------------------------------------------------------------------
// §18.4.4 JUnit report reader
// ---------------------------------------------------------------------------

export interface JUnitCase {
  classname?: string;
  name: string;
  status: RunTestStatus | "unknown";
  durationMs?: number;
  failureMessage?: string;
}

export interface JUnitSuite {
  name: string;
  counts: { total: number; failed: number; error: number; skipped: number };
  cases: JUnitCase[];
}

export interface JUnitReport {
  suites: JUnitSuite[];
  /** More than `RUN_REPORT_MAX_CASES` cases: the tail is cut. */
  truncated: boolean;
}

export type JUnitReportResult = { kind: "ok"; report: JUnitReport } | { kind: "too_large" };

/** Process-wide LRU of finished pipelines' reports (§18.4.4). */
export class JUnitReportCache {
  private readonly entries = new Map<string, { report: JUnitReport; at: number }>();

  constructor(
    private readonly capacity = CACHE_ENTRIES,
    private readonly ttlMs = CACHE_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): JUnitReport | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    if (this.now() - entry.at > this.ttlMs) return undefined;
    this.entries.set(key, entry);
    return entry.report;
  }

  set(key: string, report: JUnitReport): void {
    this.entries.delete(key);
    this.entries.set(key, { report, at: this.now() });
    while (this.entries.size > this.capacity) {
      this.entries.delete(this.entries.keys().next().value!);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

const sharedCache = new JUnitReportCache();

export interface JUnitReportReader {
  read(pipeline: GitLabPipelineSummary, signal?: AbortSignal): Promise<JUnitReportResult>;
}

export function createJUnitReportReader(input: {
  client: RunEvidenceGitLabClient;
  projectId: number;
  /** Distinguishes GitLab instances in the shared cache. */
  gitlabUrl: string;
  cache?: JUnitReportCache;
  maxBytes?: number;
}): JUnitReportReader {
  const cache = input.cache ?? sharedCache;
  const inflight = new Map<number, Promise<JUnitReportResult>>();
  return {
    read(pipeline, signal) {
      // A retried job keeps the pipeline id but changes its report: the
      // pipeline's status and update time version the entry.
      const key = `${input.gitlabUrl}|${input.projectId}|${pipeline.id}|${pipeline.status ?? ""}|${pipeline.updated_at ?? pipeline.finished_at ?? ""}`;
      const finished = FINISHED_PIPELINE_STATUSES.has(pipeline.status ?? "");
      const cached = finished ? cache.get(key) : undefined;
      if (cached) return Promise.resolve({ kind: "ok", report: cached });
      let pending = inflight.get(pipeline.id);
      if (!pending) {
        pending = (async (): Promise<JUnitReportResult> => {
          // Yield first, so the `finally` below never runs before `inflight.set`.
          await Promise.resolve();
          try {
            const raw = await input.client.getPipelineTestReport(input.projectId, pipeline.id, {
              maxBytes: input.maxBytes ?? RUN_REPORT_MAX_BYTES,
              ...(signal ? { signal } : {}),
            });
            const report = trimReport(raw);
            if (finished) cache.set(key, report);
            return { kind: "ok", report };
          } catch (error) {
            if (error instanceof GitLabResponseTooLargeError) return { kind: "too_large" };
            throw error;
          } finally {
            // Before the caller resumes: a running pipeline is read afresh next time.
            inflight.delete(pipeline.id);
          }
        })();
        inflight.set(pipeline.id, pending);
      }
      return pending;
    },
  };
}

/** Keeps what §18.4 reads of each case; failure output cut to 300 characters. */
export function trimReport(raw: GitLabPipelineTestReport): JUnitReport {
  let remaining = RUN_REPORT_MAX_CASES;
  let truncated = false;
  const suites = (raw.test_suites ?? []).map((suite): JUnitSuite => {
    const all = suite.test_cases ?? [];
    if (all.length > remaining) truncated = true;
    const kept = all.slice(0, Math.max(0, remaining));
    remaining -= kept.length;
    return {
      name: suite.name ?? "",
      counts: {
        total: suite.total_count ?? all.length,
        failed: suite.failed_count ?? 0,
        error: suite.error_count ?? 0,
        skipped: suite.skipped_count ?? 0,
      },
      cases: kept.map((testCase): JUnitCase => {
        const status = testStatusOf(testCase.status);
        const failure = status === "failed" || status === "error"
          ? (testCase.stack_trace || testCase.system_output || "").trim()
          : "";
        return {
          ...(testCase.classname ? { classname: testCase.classname } : {}),
          name: testCase.name ?? "",
          status,
          ...(typeof testCase.execution_time === "number" ? { durationMs: Math.round(testCase.execution_time * 1000) } : {}),
          ...(failure ? { failureMessage: [...failure].slice(0, FAILURE_MESSAGE_CHARS).join("") } : {}),
        };
      }),
    };
  });
  return { suites, truncated };
}

/** GitLab says `success`; the evidence says `passed`. */
export function testStatusOf(status: string | undefined): RunTestStatus | "unknown" {
  switch (status) {
    case "success":
    case "passed":
      return "passed";
    case "failed":
      return "failed";
    case "skipped":
      return "skipped";
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

/** GitLab names a job's suite after the job; parallel jobs (`rspec 2/3`) share the base name. */
export function suiteNameOfJob(jobName: string): string {
  return jobName.replace(/\s+\d+\/\d+$/, "");
}

function hasJUnit(job: GitLabPipelineJobDetails): boolean {
  return (job.artifacts ?? []).some((artifact) => artifact.file_type === "junit");
}

/**
 * §18.4.3: where a pipeline stands relative to the view's head — run on it,
 * or a merged-results pipeline whose commit has it as second parent.
 */
export async function pipelinePlacement(
  client: RunEvidenceGitLabClient,
  input: { projectId: number; mergeRequestIid: number; headSha: string },
  pipeline: GitLabPipelineSummary,
  signal?: AbortSignal,
): Promise<"head" | "merged_result" | undefined> {
  if (pipeline.sha === input.headSha) return "head";
  if (pipeline.ref !== `refs/merge-requests/${input.mergeRequestIid}/merge`) return undefined;
  const commit = await client.getCommit(input.projectId, pipeline.sha, signal);
  return commit.parent_ids?.slice(1).includes(input.headSha) ? "merged_result" : undefined;
}

// ---------------------------------------------------------------------------
// §18.4.3 browser screenshots of this merge request's tasks
// ---------------------------------------------------------------------------

export interface BrowserOperationRecord {
  operationId: string;
  action?: string;
  url?: string;
  status?: string;
  videoTimeMs?: number;
  /** Present only when the file exists on disk. */
  screenshotPath?: string;
  videoPath?: string;
}

export interface BrowserRunSource {
  /** Tasks of this merge request, newest first. */
  listMergeRequestTasks(): Promise<Task[]>;
  getTask(taskId: string): Promise<Task | undefined>;
  /** A task's browser operations, files checked for existence. */
  readOperations(task: Task): Promise<BrowserOperationRecord[]>;
}

// ---------------------------------------------------------------------------
// §18.4.3 `context.json` `runs`
// ---------------------------------------------------------------------------

export interface ReviewViewRunContext {
  selfTaskId: string;
  pipelines: Array<{
    pipelineId: number;
    status: string;
    webUrl?: string;
    on: "head" | "merged_result";
    jobs: Array<{
      jobId: number;
      name: string;
      /** Parallel shards whose cases GitLab merged into this suite; any of them may be cited. */
      parallelJobIds?: number[];
      status: string;
      suite: string;
      counts: JUnitSuite["counts"];
      cases: Array<{ classname?: string; name: string; status: RunTestStatus }>;
      casesTruncated?: true;
    }>;
  }>;
  browser: Array<{
    taskId: string;
    trigger: string;
    operations: Array<{ operationId: string; action?: string; url?: string; hasVideo: boolean }>;
  }>;
  notes?: string[];
}

export interface RunEvidenceSources {
  client?: RunEvidenceGitLabClient;
  reader?: JUnitReportReader;
  browser?: BrowserRunSource;
  projectId: number;
  mergeRequestIid: number;
  headSha: string;
}

export async function collectRunContext(
  sources: RunEvidenceSources,
  selfTaskId: string,
  options: { budgetMs?: number } = {},
): Promise<ReviewViewRunContext> {
  const context: ReviewViewRunContext = { selfTaskId, pipelines: [], browser: [] };
  const notes: string[] = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.budgetMs ?? RUN_CONTEXT_BUDGET_MS);
  const signal = controller.signal;
  try {
    await Promise.all([
      sources.client && sources.reader
        ? collectPipelines(sources as Required<Pick<RunEvidenceSources, "client" | "reader">> & RunEvidenceSources, context, notes, signal)
          .catch((error: unknown) => {
            notes.push(signal.aborted ? "读取流水线超时，列表可能不完整" : `读取流水线失败：${messageOf(error)}`);
          })
        : Promise.resolve(),
      sources.browser
        ? collectBrowser(sources.browser, sources.headSha, context, signal).catch((error: unknown) => {
          notes.push(`读取截图失败：${messageOf(error)}`);
        })
        : Promise.resolve(),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (notes.length > 0) context.notes = notes;
  return context;
}

async function collectPipelines(
  sources: RunEvidenceSources & { client: RunEvidenceGitLabClient; reader: JUnitReportReader },
  context: ReviewViewRunContext,
  notes: string[],
  signal: AbortSignal,
): Promise<void> {
  const { client, reader, projectId, mergeRequestIid, headSha } = sources;
  const [fromMergeRequest, fromSha] = await Promise.all([
    client.listMergeRequestPipelines(projectId, mergeRequestIid, signal).catch(() => [] as GitLabPipelineSummary[]),
    client.listPipelinesForSha(projectId, headSha, signal).catch(() => [] as GitLabPipelineSummary[]),
  ]);
  const byId = new Map<number, GitLabPipelineSummary>();
  for (const pipeline of [...fromMergeRequest, ...fromSha]) byId.set(pipeline.id, pipeline);
  const candidates = [...byId.values()].sort((left, right) => right.id - left.id);
  for (const pipeline of candidates) {
    if (context.pipelines.length >= RUN_CONTEXT_PIPELINES || signal.aborted) break;
    const on = await pipelinePlacement(client, { projectId, mergeRequestIid, headSha }, pipeline, signal).catch(() => undefined);
    if (!on) continue;
    const jobs = (await client.listPipelineJobsWithArtifacts(projectId, pipeline.id, signal)).filter(hasJUnit);
    const entry: ReviewViewRunContext["pipelines"][number] = {
      pipelineId: pipeline.id,
      status: pipeline.status ?? "unknown",
      ...(pipeline.web_url ? { webUrl: pipeline.web_url } : {}),
      on,
      jobs: [],
    };
    context.pipelines.push(entry);
    if (jobs.length === 0) continue;
    const result = await reader.read(pipeline, signal);
    if (result.kind === "too_large") {
      notes.push(`流水线 #${pipeline.id} 的 JUnit 报告超过 ${RUN_REPORT_MAX_BYTES / 1024 / 1024} MB，未列出用例`);
      continue;
    }
    // GitLab merges the reports of parallel shards (`rspec 1/2`, `rspec 2/2`)
    // into one suite, so which shard ran a case is unknown: the shards are
    // listed once, as a group.
    const listed = new Set<string>();
    for (const job of jobs) {
      const suiteName = suiteNameOfJob(job.name ?? "");
      if (listed.has(suiteName)) continue;
      listed.add(suiteName);
      const suite = result.report.suites.find((candidate) => candidate.name === suiteName);
      if (!suite) continue;
      const group = jobs.filter((candidate) => suiteNameOfJob(candidate.name ?? "") === suiteName);
      const known = suite.cases.filter((testCase): testCase is JUnitCase & { status: RunTestStatus } => testCase.status !== "unknown");
      const ordered = [
        ...known.filter((testCase) => testCase.status === "failed" || testCase.status === "error"),
        ...known.filter((testCase) => testCase.status !== "failed" && testCase.status !== "error"),
      ];
      entry.jobs.push({
        jobId: job.id,
        name: group.length > 1 ? suiteName : job.name ?? "",
        ...(group.length > 1 ? { parallelJobIds: group.map((shard) => shard.id) } : {}),
        status: job.status ?? "unknown",
        suite: suite.name,
        counts: suite.counts,
        cases: ordered.slice(0, RUN_CONTEXT_CASES_PER_JOB).map((testCase) => ({
          ...(testCase.classname ? { classname: testCase.classname } : {}),
          name: testCase.name,
          status: testCase.status,
        })),
        ...(ordered.length > RUN_CONTEXT_CASES_PER_JOB || result.report.truncated ? { casesTruncated: true as const } : {}),
      });
    }
  }
}

async function collectBrowser(
  browser: BrowserRunSource,
  headSha: string,
  context: ReviewViewRunContext,
  signal: AbortSignal,
): Promise<void> {
  const tasks = (await browser.listMergeRequestTasks()).filter((task) => task.headSha === headSha);
  for (const task of tasks) {
    if (context.browser.length >= RUN_CONTEXT_BROWSER_TASKS || signal.aborted) break;
    const operations = (await browser.readOperations(task).catch(() => [] as BrowserOperationRecord[]))
      .filter((operation) => operation.screenshotPath);
    if (operations.length === 0) continue;
    context.browser.push({
      taskId: task.id,
      trigger: task.trigger,
      operations: operations.slice(0, RUN_CONTEXT_BROWSER_OPERATIONS).map((operation) => ({
        operationId: operation.operationId,
        ...(operation.action ? { action: operation.action } : {}),
        ...(operation.url ? { url: operation.url } : {}),
        hasVideo: Boolean(operation.videoPath),
      })),
    });
  }
}

// ---------------------------------------------------------------------------
// §18.4.6 V20 checker
// ---------------------------------------------------------------------------

type TestCheck = RunPartCheck<NonNullable<RunEvidenceDetail["test"]>>;
type BrowserCheck = RunPartCheck<NonNullable<RunEvidenceDetail["browser"]>>;

export function createRunEvidenceChecker(sources: RunEvidenceSources): (evidence: RunEvidence, signal: AbortSignal) => Promise<RunEvidenceCheck> {
  const pipelines = new Map<number, Promise<GitLabPipelineSummary>>();
  const placements = new Map<number, Promise<"head" | "merged_result" | undefined>>();
  const jobs = new Map<number, Promise<GitLabPipelineJobDetails[]>>();
  const memo = <K, V>(map: Map<K, Promise<V>>, key: K, load: () => Promise<V>): Promise<V> => {
    let pending = map.get(key);
    if (!pending) {
      pending = load();
      map.set(key, pending);
    }
    return pending;
  };

  const checkTest = async (test: NonNullable<RunEvidence["test"]>, signal: AbortSignal): Promise<TestCheck> => {
    const { client, reader, projectId, mergeRequestIid, headSha } = sources;
    if (!client || !reader) return { outcome: "unreachable", note: "服务端没有可用的 GitLab 客户端，无法读取流水线" };
    let pipeline: GitLabPipelineSummary;
    try {
      pipeline = await memo(pipelines, test.pipelineId, () => client.getPipeline(projectId, test.pipelineId, signal));
    } catch (error) {
      return isGitLabNotFoundError(error)
        ? { outcome: "missing", note: `本项目没有流水线 #${test.pipelineId}` }
        : { outcome: "unreachable", note: `读取流水线 #${test.pipelineId} 失败：${messageOf(error)}` };
    }
    let placement: "head" | "merged_result" | undefined;
    try {
      placement = await memo(placements, pipeline.id, () => pipelinePlacement(client, { projectId, mergeRequestIid, headSha }, pipeline, signal));
    } catch (error) {
      return { outcome: "unreachable", note: `读取流水线 #${pipeline.id} 的提交失败：${messageOf(error)}` };
    }
    if (!placement) {
      return { outcome: "missing", note: `流水线 #${pipeline.id} 运行在 ${pipeline.sha.slice(0, 8)} 上，不是本视图的 head` };
    }
    let pipelineJobs: GitLabPipelineJobDetails[];
    try {
      pipelineJobs = await memo(jobs, pipeline.id, () => client.listPipelineJobsWithArtifacts(projectId, pipeline.id, signal));
    } catch (error) {
      return { outcome: "unreachable", note: `读取流水线 #${pipeline.id} 的作业失败：${messageOf(error)}` };
    }
    const job = pipelineJobs.find((candidate) => candidate.id === test.jobId);
    if (!job) {
      return pipelineJobs.length >= JOBS_PAGE
        ? { outcome: "unreachable", note: `流水线 #${pipeline.id} 的作业超过 ${JOBS_PAGE} 个，没有在第一页找到作业 #${test.jobId}` }
        : { outcome: "missing", note: `作业 #${test.jobId} 不属于流水线 #${pipeline.id}` };
    }
    const jobName = job.name ?? "";
    if (!hasJUnit(job)) {
      return { outcome: "missing", note: `作业 ${jobName}（#${job.id}）没有 JUnit 报告` };
    }
    const suiteName = suiteNameOfJob(jobName);
    const shards = pipelineJobs.filter((candidate) => hasJUnit(candidate) && suiteNameOfJob(candidate.name ?? "") === suiteName);
    if (test.suite !== undefined && test.suite !== suiteName && test.suite !== jobName) {
      return { outcome: "missing", note: `作业 ${jobName} 的测试套件是「${suiteName}」，不是「${test.suite}」` };
    }
    let result: JUnitReportResult;
    try {
      result = await reader.read(pipeline, signal);
    } catch (error) {
      return { outcome: "unreachable", note: `读取流水线 #${pipeline.id} 的 JUnit 报告失败：${messageOf(error)}` };
    }
    if (result.kind === "too_large") {
      return { outcome: "unreachable", note: `流水线 #${pipeline.id} 的 JUnit 报告超过 ${RUN_REPORT_MAX_BYTES / 1024 / 1024} MB，无法核实` };
    }
    const suite = result.report.suites.find((candidate) => candidate.name === suiteName);
    const matches = (suite?.cases ?? []).filter((testCase) =>
      testCase.name === test.name && (test.classname === undefined || testCase.classname === test.classname)
    );
    const displayName = test.classname ? `${test.classname} › ${test.name}` : test.name;
    if (matches.length === 0) {
      if (!FINISHED_PIPELINE_STATUSES.has(pipeline.status ?? "")) {
        return { outcome: "unreachable", note: `流水线 #${pipeline.id} 仍在运行，报告里还没有用例「${displayName}」` };
      }
      if (result.report.truncated) {
        return { outcome: "unreachable", note: `流水线 #${pipeline.id} 的报告用例过多，只读取了前 ${RUN_REPORT_MAX_CASES} 个` };
      }
      return { outcome: "missing", note: `流水线 #${pipeline.id} 作业 ${jobName} 的 JUnit 报告里没有用例「${displayName}」` };
    }
    const found = matches.find((testCase) => testCase.status === test.status) ?? matches[0]!;
    if (found.status === "unknown") {
      return { outcome: "unreachable", note: `用例「${displayName}」在报告里的状态无法识别` };
    }
    if (found.status !== test.status) {
      return {
        outcome: "status",
        actual: found.status,
        note: `流水线 #${pipeline.id} 作业 ${jobName} 的 JUnit 报告${found.failureMessage ? `：${found.failureMessage}` : ""}`,
      };
    }
    return {
      outcome: "ok",
      detail: {
        status: found.status,
        suite: suiteName,
        ...(found.classname ? { classname: found.classname } : {}),
        // Shards share one merged suite: the case ran in one of them, not
        // provably in this one, so the card names the group and links no job.
        ...(shards.length > 1
          ? { jobName: `${suiteName}（${shards.length} 个并行作业之一）`, parallelJobs: shards.length }
          : { jobName, ...(job.web_url ? { jobWebUrl: job.web_url } : {}) }),
        ...(pipeline.web_url ? { pipelineWebUrl: pipeline.web_url } : {}),
        ...(found.durationMs !== undefined ? { durationMs: found.durationMs } : {}),
        ...(found.failureMessage ? { failureMessage: found.failureMessage } : {}),
      },
    };
  };

  const checkBrowser = async (browser: NonNullable<RunEvidence["browser"]>): Promise<BrowserCheck> => {
    const source = sources.browser;
    if (!source) return { outcome: "unreachable", note: "服务端没有配置浏览器产物目录，无法读取截图" };
    let task: Task | undefined;
    try {
      task = await source.getTask(browser.taskId);
    } catch (error) {
      return { outcome: "unreachable", note: `读取任务 ${browser.taskId} 失败：${messageOf(error)}` };
    }
    if (!task) return { outcome: "missing", note: `任务 ${browser.taskId} 不存在` };
    if (task.project.id !== sources.projectId || task.mergeRequest?.iid !== sources.mergeRequestIid) {
      return { outcome: "missing", note: `任务 ${browser.taskId} 不属于本 MR` };
    }
    if (task.headSha !== sources.headSha) {
      return { outcome: "missing", note: `任务 ${browser.taskId} 运行在另一个提交上，不是本视图的 head` };
    }
    let operations: BrowserOperationRecord[];
    try {
      operations = await source.readOperations(task);
    } catch (error) {
      return { outcome: "unreachable", note: `读取任务 ${browser.taskId} 的浏览器产物失败：${messageOf(error)}` };
    }
    const operation = operations.find((candidate) => candidate.operationId === browser.operationId);
    if (!operation) return { outcome: "missing", note: `任务 ${browser.taskId} 没有浏览器操作 ${browser.operationId}` };
    if (!operation.screenshotPath) return { outcome: "missing", note: `浏览器操作 ${browser.operationId} 没有截图` };
    return {
      outcome: "ok",
      detail: {
        screenshotPath: operation.screenshotPath,
        ...(operation.videoPath ? { videoPath: operation.videoPath } : {}),
        ...(operation.videoTimeMs !== undefined ? { videoTimeMs: operation.videoTimeMs } : {}),
        ...(operation.action ? { action: operation.action } : {}),
        ...(operation.url ? { url: operation.url } : {}),
      },
    };
  };

  return async (evidence, signal) => {
    const [test, browser] = await Promise.all([
      evidence.test ? checkTest(evidence.test, signal) : Promise.resolve(undefined),
      evidence.browser ? checkBrowser(evidence.browser) : Promise.resolve(undefined),
    ]);
    return { ...(test ? { test } : {}), ...(browser ? { browser } : {}) };
  };
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);
}

/**
 * §18.4.5: screenshots from the test environment's existing Selenium chain —
 * the same timeline and existence check as the task page's browser panel.
 * Undefined when no browser artifact root is configured.
 */
export function browserRunSourceOf(input: {
  store: { listTaskGroupTasks(groupKey: string): Promise<Task[]>; getTask(id: string): Promise<Task | undefined> };
  config: { browserArtifactRoot?: string };
  projectId: number;
  mergeRequestIid: number;
}): BrowserRunSource | undefined {
  const { browserArtifactRoot } = input.config;
  if (!browserArtifactRoot) return undefined;
  const config = { browserArtifactRoot };
  return {
    listMergeRequestTasks: () => input.store.listTaskGroupTasks(`mr:${input.projectId}:${input.mergeRequestIid}`),
    getTask: (taskId) => input.store.getTask(taskId),
    async readOperations(task) {
      const dir = await resolveBrowserTaskArtifactDir(browserTaskArtifactDirCandidates(task, config));
      // URLs stand in for "the file exists": the path itself is what is kept.
      const artifacts = await browserArtifactsWithUrls(dir, await readBrowserArtifacts(dir), (relative) => relative);
      return artifacts.operations.map((operation): BrowserOperationRecord => ({
        operationId: operation.operationId,
        ...(operation.action ? { action: operation.action } : {}),
        ...(operation.url ? { url: operation.url } : {}),
        ...(operation.status ? { status: operation.status } : {}),
        ...(operation.videoTimeMs !== undefined ? { videoTimeMs: operation.videoTimeMs } : {}),
        ...(operation.screenshotUrl && operation.screenshotPath ? { screenshotPath: operation.screenshotPath } : {}),
        ...(operation.videoUrl && operation.videoPath ? { videoPath: operation.videoPath } : {}),
      }));
    },
  };
}
