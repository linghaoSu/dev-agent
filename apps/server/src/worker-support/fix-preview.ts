import { setTimeout as delay } from "node:timers/promises";
import type { GitLabClient } from "@ci-agent/gitlab";
import { z } from "zod";

const jobName = z.string().trim().min(1).max(255);
const projectChecks = z.object({ deployJob: jobName, playwrightJob: jobName }).strict()
  .refine(check => check.deployJob !== check.playwrightJob);
const checks = z.record(z.string().regex(/^[1-9]\d*$/).refine(id => Number.isSafeInteger(Number(id))), projectChecks);

export function parseFixPreviewChecks(raw: string | undefined) {
  if (!raw?.trim()) return undefined;
  try {
    return checks.parse(JSON.parse(raw));
  } catch {
    throw new Error("MR_FIX_PREVIEW_CHECKS requires distinct deployJob and playwrightJob names per numeric GitLab project ID");
  }
}

export type FixPreviewClient = Pick<GitLabClient, "getBranchHeadSha" | "getMergeRequest" |
  "listPipelineJobsWithArtifacts" | "getPipelineTestReport">;

const receipt = z.object({
  taskId: z.string(), sha: z.string().regex(/^[0-9a-f]{40}$/), pipelineId: z.number().int().positive().safe(),
  count: z.number().int().positive(),
});

export function previewSummary(taskId: string, payload: unknown) {
  const result = receipt.safeParse((payload as { fixPreview?: unknown } | undefined)?.fixPreview);
  if (!result.success || result.data.taskId !== taskId) return;
  const { sha, pipelineId, count } = result.data;
  return `预览验证 · 提交 \`${sha}\` 的流水线 #${pipelineId} 已部署，Playwright 报告中 ${count} 项测试全部通过。`;
}

// The server reads only the configured project's GitLab APIs. Never open a URL
// supplied by the branch, or pass a preview credential to the coding agent.
export async function verifyFixPreview(client: FixPreviewClient, input: {
  projectId: number; iid: number; sourceBranch: string; targetBranch: string;
  taskId: string; before: string; sha: string; check: z.infer<typeof projectChecks>;
}, parent: AbortSignal) {
  const { projectId, iid, sourceBranch, targetBranch, sha, check } = input;
  if (!/^[0-9a-f]{40}$/.test(sha) || sha === input.before) {
    throw new Error("无法确认修复产生了新提交，请核对 MR 源分支。");
  }
  const signal = AbortSignal.any([parent, AbortSignal.timeout(600_000)]);
  const readPipeline = async () => {
    signal.throwIfAborted();
    const mr = await client.getMergeRequest(projectId, iid, signal);
    if (mr.iid !== iid || mr.state !== "opened" || mr.source_project_id !== projectId ||
        mr.target_project_id !== projectId || mr.source_branch !== sourceBranch || mr.target_branch !== targetBranch) {
      throw new Error("MR 或分支已变化，无法确认修复预览。");
    }
    // MR metadata may lag behind the push. The branch itself must already agree.
    if (await client.getBranchHeadSha(projectId, sourceBranch, signal) !== sha) {
      throw new Error("远端源分支与修复提交不一致，未验证预览。");
    }
    if ((mr.sha ?? mr.diff_refs?.head_sha) !== sha || mr.head_pipeline?.sha !== sha) return;
    return mr.head_pipeline.id;
  };

  try {
    for (;;) {
      const pipelineId = await readPipeline();
      if (pipelineId && Number.isSafeInteger(pipelineId) && pipelineId > 0) {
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
          if (await readPipeline() !== pipelineId) throw new Error("验证期间 MR 流水线已变更，请复核最新预览。");
          return { taskId: input.taskId, sha, pipelineId, count: cases.length };
        }
      }
      await delay(10_000, undefined, { signal });
    }
  } catch (error) {
    parent.throwIfAborted();
    if (signal.aborted) throw new Error("修复预览等待超过 10 分钟，请核对新提交的部署和 Playwright 作业。");
    throw error;
  }
}
