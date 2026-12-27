import { setTimeout as delay } from "node:timers/promises";
import type { GitLabClient } from "@ci-agent/gitlab";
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
const evidence = z.object({ sha: commit, count: z.number().int().positive().safe() });
const taskEvidence = evidence.extend({ taskId: z.string() });
const receipt = taskEvidence.extend({ pipelineId: z.number().int().positive().safe() })
  .or(taskEvidence.extend({ source: z.literal("playwright") }));

export function previewSummary(taskId: string, payload: unknown) {
  const result = receipt.safeParse((payload as { fixPreview?: unknown } | undefined)?.fixPreview);
  if (!result.success || result.data.taskId !== taskId) return;
  const { sha, count } = result.data;
  return "pipelineId" in result.data
    ? `预览验证 · 提交 \`${sha}\` 的流水线 #${result.data.pipelineId} 已部署，Playwright 报告中 ${count} 项测试全部通过。`
    : `预览验证 · 页面版本与提交 \`${sha}\` 一致，Playwright 复验通过 ${count} 项。`;
}

type PreviewInput = {
  projectId: number; iid: number; sourceBranch: string; targetBranch: string;
  taskId: string; before: string; sha: string; check: z.infer<typeof projectChecks>;
  onConfirmedPush?: () => void;
  singleAttempt?: boolean;
};

export async function readFixPreviewMr(client: Pick<FixPreviewClient, "getMergeRequest">,
  { projectId, iid, check, sourceBranch, targetBranch }: Pick<PreviewInput, "projectId" | "iid" | "check" | "sourceBranch" | "targetBranch">,
  signal: AbortSignal) {
  signal.throwIfAborted();
  if ("sourceBranches" in check && ((check.mergeRequestIid !== undefined && check.mergeRequestIid !== iid) ||
      sourceBranch === targetBranch || !check.sourceBranches.includes(sourceBranch))) {
    throw new Error("修复预览仅允许受信任的独立源分支。");
  }
  const mr = await client.getMergeRequest(projectId, iid, signal);
  if (mr.iid !== iid || mr.state !== "opened" || mr.source_project_id !== projectId ||
      mr.target_project_id !== projectId || mr.source_branch !== sourceBranch || mr.target_branch !== targetBranch) {
    throw new Error("MR 或分支已变化，无法确认修复预览。");
  }
  return mr;
}

const previewStages = new Map([
  ["binding", "项目与预览地址匹配"], ["browser", "浏览器启动"], ["navigation", "页面加载"],
  ["login", "登录"], ["check", "页面检查"], ["revision", "页面版本核对"],
]);

// No branch-supplied URLs, browser credentials, page content or error details cross the socket.
async function runBrowser(input: PreviewInput, check: z.infer<typeof browser>, signal: AbortSignal) {
  const { projectId, iid, sourceBranch, taskId, sha } = input;
  const client = new Client("http://localhost", { socketPath: check.playwrightSocket, maxResponseSize: 512 });
  let stage: string | undefined;
  try {
    const { statusCode, headers, body } = await client.request({
      method: "POST", path: "/verify", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, iid, sourceBranch, taskId, sha, previewUrl: check.previewUrl.replace("{iid}", String(iid)) }),
    });
    const text = await body.text();
    if (statusCode === 202) return;
    if (statusCode === 422 && typeof headers["x-preview-stage"] === "string") {
      stage = previewStages.get(headers["x-preview-stage"]);
    }
    if (statusCode === 200) {
      const result = evidence.strict().parse(JSON.parse(text));
      if (result.sha === sha) return { ...result, taskId, source: "playwright" as const };
    }
  } catch {
    signal.throwIfAborted();
  } finally {
    await client.destroy();
  }
  if (stage) throw new Error(`Playwright 预览复验失败，未通过「${stage}」。`);
  throw new Error("Playwright 预览复验失败或页面版本与修复提交不一致。");
}

export async function verifyFixPreview(client: FixPreviewClient, input: PreviewInput, parent: AbortSignal) {
  const { projectId, sourceBranch, sha, check } = input;
  if (!commit.safeParse(sha).success || !commit.safeParse(input.before).success || sha === input.before) {
    throw new Error("无法确认修复产生了新提交，请核对 MR 源分支。");
  }
  const signal = AbortSignal.any([parent, AbortSignal.timeout(600_000)]);
  const readHead = async () => {
    const mr = await readFixPreviewMr(client, input, signal);
    // MR metadata may lag behind the push. The branch itself must already agree.
    if (await client.getBranchHeadSha(projectId, sourceBranch, signal) !== sha) {
      throw new Error("远端源分支与修复提交不一致，未验证预览。");
    }
    if ((mr.sha ?? mr.diff_refs?.head_sha) === sha) return mr;
  };

  try {
    let changed = false;
    for (;;) {
      const mr = await readHead();
      if (mr && !changed) {
        const { diffs } = await client.compareRefs(projectId, input.before, sha, signal);
        if (!diffs.length) throw new Error("修复提交没有文件变化，未验证预览。");
        changed = true;
        input.onConfirmedPush?.();
      }
      const pipelineId = mr?.head_pipeline?.sha === sha && mr.head_pipeline.id;
      if (mr && "playwrightSocket" in check) {
        const result = await runBrowser(input, check, signal);
        if (result) {
          if (!await readHead()) throw new Error("验证期间 MR 提交已变更，请复核最新预览。");
          return result;
        }
      } else if ("deployJob" in check && pipelineId && Number.isSafeInteger(pipelineId) && pipelineId > 0) {
        if (!client.listPipelineJobsWithArtifacts || !client.getPipelineTestReport) throw new Error("无法读取预览流水线证据。");
        const jobs = await client.listPipelineJobsWithArtifacts(projectId, pipelineId, signal, "all");
        const deploy = jobs.find(job => job.name === check.deployJob);
        const browser = jobs.find(job => job.name === check.playwrightJob);
        const rejected = (status?: string) => ["failed", "canceled", "skipped", "manual"].includes(status ?? "");
        if (!deploy || !browser || rejected(deploy.status) || rejected(browser.status)) {
          throw new Error(`流水线 #${pipelineId} 的部署或 Playwright 作业缺失、未执行或失败。`);
        }
        if (deploy.status === "success" && browser.status === "success") {
          if (!(Date.parse(browser.started_at ?? "") >= Date.parse(deploy.finished_at ?? "")) ||
              !browser.artifacts?.some(artifact => artifact.file_type === "junit")) {
            throw new Error(`流水线 #${pipelineId} 缺少部署后的 Playwright 测试证据。`);
          }
          const report = await client.getPipelineTestReport(projectId, pipelineId, { signal, maxBytes: 8 * 1024 * 1024 });
          const suites = report.test_suites?.filter(suite => suite.name === check.playwrightJob);
          const suite = suites?.[0], cases = suite?.test_cases;
          if (suites?.length !== 1 || !cases?.length || suite?.total_count !== cases.length ||
              suite.failed_count || suite.error_count || suite.skipped_count ||
              cases.some(item => item.status !== "success" && item.status !== "passed")) {
            throw new Error(`流水线 #${pipelineId} 的 Playwright 报告缺失、为空或存在未通过用例。`);
          }
          const latest = (await readHead())?.head_pipeline;
          if (latest?.id !== pipelineId || latest.sha !== sha) throw new Error("验证期间 MR 流水线已变更，请复核最新预览。");
          return { taskId: input.taskId, sha, pipelineId, count: cases.length };
        }
      }
      if (input.singleAttempt) throw new Error("修复预览尚未就绪，请在部署结束后重试复验。");
      await delay(10_000, undefined, { signal });
    }
  } catch (error) {
    parent.throwIfAborted();
    if (signal.aborted) throw new Error("修复预览等待超过 10 分钟，请核对新提交的部署和 Playwright 复验。");
    throw error;
  }
}
