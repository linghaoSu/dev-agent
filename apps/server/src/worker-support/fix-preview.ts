import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { GitLabClient } from "@ci-agent/gitlab";
import { PREVIEW_FAILURES, publicFixPreview, type FixPreviewEvidence, type PreviewFailure, type PreviewStage } from "@ci-agent/shared";
import { Client } from "undici";
import { z } from "zod";

const jobName = z.string().trim().min(1).max(255);
const pipeline = z.object({ deployJob: jobName, playwrightJob: jobName }).strict()
  .refine(check => check.deployJob !== check.playwrightJob);
const browser = z.object({
  mergeRequestIid: z.number().int().positive().safe().optional(),
  sourceBranches: z.array(z.string().min(1).max(255)).min(1),
  playwrightSocket: z.string().regex(/^\/[^\0]+\.sock$/).refine(path => Buffer.byteLength(path) <= 107),
  previewUrl: z.string().refine(template => {
    const expanded = template.replace("{iid}", "1");
    const url = new URL(expanded);
    return url.protocol === "https:" && template.indexOf("{iid}") > url.origin.length && !url.username && !url.password &&
      expanded === url.origin + url.pathname && /^\/[\w./~-]+$/.test(url.pathname);
  }),
}).strict();
const projectChecks = pipeline.or(browser);
const checks = z.record(z.string().regex(/^[1-9]\d*$/).refine(id => Number.isSafeInteger(Number(id))), projectChecks);

export function parseFixPreviewChecks(raw: string | undefined) {
  if (!raw?.trim()) return undefined;
  try {
    return checks.parse(JSON.parse(raw));
  } catch {
    throw new Error("MR_FIX_PREVIEW_CHECKS requires distinct jobs or trusted sourceBranches, previewUrl and playwrightSocket per numeric GitLab project ID");
  }
}

export type FixPreviewClient = Pick<GitLabClient, "getBranchHeadSha" | "getMergeRequest" | "compareRefs"> &
  Partial<Pick<GitLabClient, "listPipelineJobsWithArtifacts" | "getPipelineTestReport">>;

export function canReadFixPreview(client: Partial<FixPreviewClient> | undefined): client is FixPreviewClient {
  return Boolean(client?.getMergeRequest && client.getBranchHeadSha && client.compareRefs);
}

export function fixPreviewCheck(checks: ReturnType<typeof parseFixPreviewChecks>, projectId: number, iid?: number) {
  const check = checks?.[projectId];
  if (check && "playwrightSocket" in check && check.mergeRequestIid !== undefined && check.mergeRequestIid !== iid) return;
  return check;
}

const commit = z.string().regex(/^[0-9a-f]{40}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const measurement = z.number().int().nonnegative().max(86_400_000);
const browserEvidence = z.object({
  v: z.literal(1), step: digest.optional(), browserMs: measurement.optional(),
  loginMs: measurement.nullable(), pageMs: measurement.nullable(), apiMs: measurement.nullable().optional(),
  versionMatch: z.boolean().optional(), apiRef: z.number().int().min(1).max(10_000).optional(),
  apiAvailable: z.boolean().optional(), fieldsMatch: z.boolean().optional(), totalMatches: z.boolean().optional(),
  reason: z.enum(PREVIEW_FAILURES).optional(),
}).strict();
export interface FixPreviewAttempt {
  policy: string;
  step?: string;
  evidence: FixPreviewEvidence;
}

class PreviewError extends Error {
  constructor(message: string, readonly reason: PreviewFailure = "check_failed", readonly stage: PreviewStage = "prepare") {
    super(message);
  }
}

const failures: Record<PreviewFailure, string> = {
  route_missing: "预览目标返回 404，请核对授权路径。",
  access_denied: "预览授权失败，请核对测试账号权限。",
  build_pending: "修复预览尚未就绪，请在部署结束后重试复验。",
  empty_data: "接口没有可用于核对的数据。",
  version_mismatch: "预览复验失败，页面版本与修复提交不一致。请在对应版本部署后复验。",
  revision_unknown: "无法确认页面版本与修复提交一致。",
  api_unavailable: "未取得可核对的接口响应。",
  comparison_failed: "页面与接口的总数或字段不一致。",
  navigation_failed: "无法加载已授权的预览页面。",
  binding_changed: "预览配置或目标已变化，无法按原步骤复验。",
  check_failed: "预览复验失败，请核对授权的检查步骤。",
  evidence_missing: "无法取得完整的预览证据。",
};

export function previewFailureMessage(error: unknown) {
  return error instanceof PreviewError ? error.message : failures.evidence_missing;
}

const evidence = z.object({ sha: commit, count: z.number().int().positive().safe() });
const taskEvidence = evidence.extend({ taskId: z.string() });
const receipt = taskEvidence.extend({ pipelineId: z.number().int().positive().safe() })
  .or(taskEvidence.extend({ source: z.literal("playwright") }));

export function readFixPreviewReceipt(taskId: string, payload: unknown) {
  const raw = (payload as { fixPreview?: unknown } | undefined)?.fixPreview;
  const result = receipt.safeParse(raw);
  if (!result.success || result.data.taskId !== taskId) return;
  const facts = publicFixPreview(taskId, raw)?.evidence;
  const verified = !(facts?.failedStage || facts?.reason || facts?.versionMatch === false ||
      (facts?.apiRef && (!facts.apiAvailable || facts.fieldsMatch === false || facts.totalMatches === false ||
      !(facts.fieldsMatch || facts.totalMatches))));
  return { data: result.data, verified, facts };
}

export function previewSummary(taskId: string, payload: unknown) {
  const result = readFixPreviewReceipt(taskId, payload);
  if (!result) return;
  const { sha, count } = result.data;
  const { facts } = result;
  if (!result.verified) return `预览验证 · 提交 \`${sha}\` 待复验。`;
  const api = facts?.apiAvailable
    ? `接口对照 · 总数${facts.totalMatches ? "相符" : "不可用"}，字段${facts.fieldsMatch ? "相符" : "不可用"}。`
    : "接口对照不可用。";
  return "pipelineId" in result.data
    ? `预览验证 · 提交 \`${sha}\` 的流水线 #${result.data.pipelineId} 已部署，Playwright 报告中 ${count} 项测试全部通过。${api}`
    : `预览验证 · 页面版本与提交 \`${sha}\` 一致，Playwright 复验通过 ${count} 项。${api}`;
}

type PreviewInput = {
  projectId: number; iid: number; sourceBranch: string; targetBranch: string;
  taskId: string; before: string; sha: string; check: z.infer<typeof projectChecks>;
  onConfirmedPush?: () => void;
  previous?: unknown;
  onAttempt?: (result: FixPreviewAttempt) => void;
  singleAttempt?: boolean;
};

export async function readFixPreviewMr(client: Pick<FixPreviewClient, "getMergeRequest">,
  { projectId, iid, check, sourceBranch, targetBranch }: Pick<PreviewInput, "projectId" | "iid" | "check" | "sourceBranch" | "targetBranch">,
  signal: AbortSignal) {
  signal.throwIfAborted();
  if ("sourceBranches" in check && ((check.mergeRequestIid !== undefined && check.mergeRequestIid !== iid) ||
      sourceBranch === targetBranch || !check.sourceBranches.includes(sourceBranch))) {
    throw new PreviewError("修复预览仅允许受信任的独立源分支。", "binding_changed");
  }
  const mr = await client.getMergeRequest(projectId, iid, signal).catch(() => {
    signal.throwIfAborted();
    throw new PreviewError("无法读取待复验的 MR。", "evidence_missing");
  });
  if (mr.iid !== iid || mr.state !== "opened" || mr.source_project_id !== projectId ||
      mr.target_project_id !== projectId || mr.source_branch !== sourceBranch || mr.target_branch !== targetBranch) {
    throw new PreviewError("MR 或分支已变化，无法确认修复预览。", "binding_changed");
  }
  return mr;
}

const previewStages = new Map([
  ["binding", "项目与预览地址匹配"], ["browser", "浏览器启动"], ["navigation", "页面加载"],
  ["login", "登录"], ["check", "页面检查"], ["revision", "页面版本核对"], ["api", "接口检查"],
]);

// No branch-supplied URLs, browser credentials, page content or error details cross the socket.
async function runBrowser(input: PreviewInput, check: z.infer<typeof browser>, signal: AbortSignal, attempt: FixPreviewAttempt) {
  const { projectId, iid, sourceBranch, taskId, sha } = input;
  const client = new Client("http://localhost", { socketPath: check.playwrightSocket, maxResponseSize: 512 });
  const facts = attempt.evidence;
  let stage: string | undefined;
  let phase: PreviewStage = "page";
  try {
    const { statusCode, headers, body } = await client.request({
      method: "POST", path: "/verify", signal, headers: { "content-type": "application/json", ...(attempt.step && { "x-preview-step": attempt.step }) },
      body: JSON.stringify({ projectId, iid, sourceBranch, taskId, sha, previewUrl: check.previewUrl.replace("{iid}", String(iid)) }),
    });
    const text = await body.text();
    const header = headers["x-preview-proof"];
    if (typeof header === "string") {
      const info = browserEvidence.parse(JSON.parse(header));
      if (attempt.step && info.step !== attempt.step) throw new PreviewError(failures.binding_changed, "binding_changed");
      if (!info.apiRef && (info.apiAvailable !== undefined || info.fieldsMatch !== undefined || info.totalMatches !== undefined)) {
        throw new PreviewError(failures.evidence_missing, "evidence_missing", "api");
      }
      if (info.step) attempt.step = info.step;
      facts.loginMs = info.loginMs;
      facts.pageMs = info.pageMs;
      if (info.browserMs !== undefined) {
        facts.browserMs = info.browserMs;
        facts.prepareMs = (facts.prepareMs ?? 0) + info.browserMs;
      }
      if (info.apiMs !== undefined) facts.apiMs = info.apiMs;
      if (info.apiRef !== undefined) facts.apiRef = info.apiRef;
      if (info.reason) facts.reason = info.reason;
      if (info.versionMatch !== undefined) facts.versionMatch = info.versionMatch;
      if (info.apiRef && info.versionMatch === true) {
        if (info.apiAvailable !== undefined) facts.apiAvailable = info.apiAvailable;
        if (info.apiAvailable) {
          if (info.fieldsMatch !== undefined) facts.fieldsMatch = info.fieldsMatch;
          if (info.totalMatches !== undefined) facts.totalMatches = info.totalMatches;
        }
      }
      if (statusCode === 200 && info.versionMatch === false) throw new PreviewError(failures.version_mismatch, "version_mismatch", "page");
      if (statusCode === 200 && (!info.step || !info.versionMatch || info.reason ||
          (info.apiRef && (!info.apiAvailable || info.fieldsMatch === false || info.totalMatches === false ||
          !(info.fieldsMatch || info.totalMatches))))) throw new PreviewError(failures.evidence_missing, "evidence_missing", "api");
    } else if (header !== undefined || attempt.step) {
      throw new PreviewError(failures.binding_changed, "binding_changed");
    }
    if (statusCode === 202) {
      facts.reason ??= "build_pending";
      if (facts.reason !== "build_pending" && facts.reason !== "version_mismatch") throw new PreviewError(failures[facts.reason], facts.reason, "page");
      return;
    }
    if (statusCode === 422 && typeof headers["x-preview-stage"] === "string") {
      const key = headers["x-preview-stage"];
      stage = previewStages.get(key);
      phase = key === "login" || key === "api" ? key : key === "binding" || key === "browser" ? "prepare" : "page";
    }
    if (statusCode === 200) {
      const result = evidence.strict().parse(JSON.parse(text));
      facts.versionMatch = result.sha === sha;
      if (!facts.versionMatch) throw new PreviewError(failures.version_mismatch, "version_mismatch", "page");
      return { ...result, taskId, source: "playwright" as const };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PreviewError) throw error;
  } finally {
    await client.destroy();
  }
  if (facts.reason) throw new PreviewError(failures[facts.reason], facts.reason, phase);
  if (stage) throw new PreviewError(`Playwright 预览复验失败，未通过「${stage}」。`, "check_failed", phase);
  throw new PreviewError("Playwright 预览复验失败或页面版本与修复提交不一致。", "evidence_missing", "page");
}

export async function verifyFixPreview(client: FixPreviewClient, input: PreviewInput, parent: AbortSignal) {
  const { projectId, sourceBranch, sha, check } = input;
  if (!commit.safeParse(sha).success || !commit.safeParse(input.before).success || sha === input.before) {
    throw new PreviewError("无法确认修复产生了新提交，请核对 MR 源分支。", "binding_changed");
  }
  const started = performance.now();
  const browser = "playwrightSocket" in check;
  const policy = createHash("sha256").update(JSON.stringify([input.taskId, projectId, input.iid, sourceBranch, input.targetBranch, sha,
    browser ? ["browser", check.previewUrl, check.playwrightSocket] : ["pipeline", check.deployJob, check.playwrightJob],
  ])).digest("hex");
  const prior = z.object({ policy: digest.optional(), step: digest.optional() }).safeParse(input.previous ?? {});
  if (!prior.success || (prior.data.policy && prior.data.policy !== policy)) {
    throw new PreviewError(failures.binding_changed, "binding_changed");
  }
  const begin = (): FixPreviewEvidence => ({ v: 1, source: browser ? "playwright" : "pipeline", retry: Boolean(input.singleAttempt) });
  const attempt: FixPreviewAttempt = { policy, ...(prior.data.step && { step: prior.data.step }), evidence: begin() };
  const signal = AbortSignal.any([parent, AbortSignal.timeout(600_000)]);
  const readHead = async () => {
    const mr = await readFixPreviewMr(client, input, signal);
    // MR metadata may lag behind the push. The branch itself must already agree.
    if (await client.getBranchHeadSha(projectId, sourceBranch, signal) !== sha) {
      throw new PreviewError("远端源分支与修复提交不一致，未验证预览。", "binding_changed");
    }
    if ((mr.sha ?? mr.diff_refs?.head_sha) === sha) return mr;
  };

  try {
    let changed = false;
    let earlyProbeAvailable = browser;
    let regularPollAt: number | undefined;
    for (;;) {
      const mr = await readHead();
      if (mr && !changed) {
        const { diffs } = await client.compareRefs(projectId, input.before, sha, signal);
        if (!diffs.length) throw new PreviewError("修复提交没有文件变化，未验证预览。", "binding_changed");
        changed = true;
        input.onConfirmedPush?.();
      }
      const pipelineId = mr?.head_pipeline?.sha === sha && mr.head_pipeline.id;
      if (mr && "playwrightSocket" in check) {
        attempt.evidence = { ...begin(), prepareMs: Math.round(performance.now() - started) };
        const result = await runBrowser(input, check, signal, attempt);
        if (result) {
          if (!await readHead()) throw new PreviewError("验证期间 MR 提交已变更，请复核最新预览。", "binding_changed");
          return result;
        }
      } else if ("deployJob" in check && pipelineId && Number.isSafeInteger(pipelineId) && pipelineId > 0) {
        if (!client.listPipelineJobsWithArtifacts || !client.getPipelineTestReport) throw new PreviewError("无法读取预览流水线证据。", "evidence_missing");
        const jobs = await client.listPipelineJobsWithArtifacts(projectId, pipelineId, signal, "all");
        const deploy = jobs.find(job => job.name === check.deployJob);
        const browser = jobs.find(job => job.name === check.playwrightJob);
        if (deploy?.status === "success") attempt.evidence.prepareMs ??= Math.round(performance.now() - started);
        const rejected = (status?: string) => ["failed", "canceled", "skipped", "manual"].includes(status ?? "");
        if (!deploy || !browser || rejected(deploy.status) || rejected(browser.status)) {
          throw new PreviewError(`流水线 #${pipelineId} 的部署或 Playwright 作业缺失、未执行或失败。`, "check_failed",
            deploy?.status === "success" ? "page" : "prepare");
        }
        if (deploy.status === "success" && browser.status === "success") {
          if (!(Date.parse(browser.started_at ?? "") >= Date.parse(deploy.finished_at ?? "")) ||
              !browser.artifacts?.some(artifact => artifact.file_type === "junit")) {
            throw new PreviewError(`流水线 #${pipelineId} 缺少部署后的 Playwright 测试证据。`, "evidence_missing", "page");
          }
          const report = await client.getPipelineTestReport(projectId, pipelineId, { signal, maxBytes: 8 * 1024 * 1024 });
          const suites = report.test_suites?.filter(suite => suite.name === check.playwrightJob);
          const suite = suites?.[0], cases = suite?.test_cases;
          if (suites?.length !== 1 || !cases?.length || suite?.total_count !== cases.length ||
              suite.failed_count || suite.error_count || suite.skipped_count ||
              cases.some(item => item.status !== "success" && item.status !== "passed")) {
            throw new PreviewError(`流水线 #${pipelineId} 的 Playwright 报告缺失、为空或存在未通过用例。`, "evidence_missing", "page");
          }
          const current = await readHead();
          if (!current) throw new PreviewError("验证期间 MR 提交已变更，请复核最新预览。", "binding_changed");
          // Replacing the pipeline invalidates its report, not the verified branch.
          if (current.head_pipeline?.id !== pipelineId || current.head_pipeline.sha !== sha) {
            throw new PreviewError("验证期间 MR 流水线已变更，请复核最新预览。", "evidence_missing");
          }
          return { taskId: input.taskId, sha, pipelineId, count: cases.length };
        }
      }
      if (input.singleAttempt) {
        const reason = attempt.evidence.reason ?? "build_pending";
        throw new PreviewError(failures[reason], reason, reason === "version_mismatch" ? "page" : "prepare");
      }
      let waitMs = 10_000;
      // Probe once shortly after the first browser 202. Charge the extra
      // request and its wait to the original interval if still pending.
      if (mr && earlyProbeAvailable) {
        earlyProbeAvailable = false;
        regularPollAt = performance.now() + waitMs;
        waitMs = 2_000;
      } else if (regularPollAt !== undefined) {
        waitMs = Math.max(0, Math.ceil(regularPollAt - performance.now()));
        regularPollAt = undefined;
      }
      await delay(waitMs, undefined, { signal });
    }
  } catch (error) {
    parent.throwIfAborted();
    const facts = attempt.evidence;
    const failure = error instanceof PreviewError ? error
      : signal.aborted && facts.reason ? new PreviewError(failures[facts.reason], facts.reason, facts.reason === "version_mismatch" ? "page" : "prepare")
        : new PreviewError(signal.aborted ? "修复预览等待超过 10 分钟，请核对新提交的部署和 Playwright 复验。" : failures.evidence_missing, "evidence_missing");
    facts.reason = failure.reason;
    facts.failedStage = failure.stage;
    if (facts.versionMatch !== true || failure.reason === "binding_changed" || failure.reason === "evidence_missing") {
      delete facts.fieldsMatch;
      delete facts.totalMatches;
      delete facts.apiAvailable;
      if (failure.reason === "binding_changed" || failure.reason === "evidence_missing") delete facts.versionMatch;
    }
    throw failure;
  } finally {
    attempt.evidence.prepareMs ??= Math.round(performance.now() - started);
    if (!parent.aborted) input.onAttempt?.(attempt);
  }
}
