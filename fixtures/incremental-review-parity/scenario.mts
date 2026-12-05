import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Task } from "@ci-agent/shared";
import { reviewViewHoverConfig, type AppConfig } from "../../apps/server/src/config.ts";
import { reviewViewCodeImpact } from "../../apps/server/src/modules/review-view/code-impact.ts";
import { incrementalReviewMarkerOf } from "../../apps/server/src/review-incremental.ts";
import { CodeIndexService, type CodeIndexBuildExec, type CodeIndexServiceOptions } from "../../apps/server/src/services/code-index/service.ts";

const exec = promisify(execFile);
const implementation = "src/calculate.ts";
const caller = "src/receipt.ts";
const branch = "review";

export async function seedIncrementalReviewHistory(repository: string, options: { unindexedCaller?: boolean } = {}) {
  const env = { ...process.env, GIT_AUTHOR_NAME: "Synthetic Driver", GIT_AUTHOR_EMAIL: "driver@example.invalid",
    GIT_COMMITTER_NAME: "Synthetic Driver", GIT_COMMITTER_EMAIL: "driver@example.invalid",
    GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" };
  const git = async (...args: string[]) => (await exec("git", ["-C", repository, ...args], { env })).stdout.trim();
  await git("init", "--initial-branch=main");
  await git("config", "user.name", "Synthetic Driver");
  await git("config", "user.email", "driver@example.invalid");
  await git("config", "commit.gpgsign", "false");
  const commit = async (message: string) => {
    await git("add", ".");
    await git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };

  await mkdir(join(repository, "src"));
  await writeFile(join(repository, "tsconfig.json"), JSON.stringify({
    compilerOptions: { strict: true, types: [] }, include: ["src/**/*.ts"],
  }) + "\n");
  await writeFile(join(repository, implementation), "export function calculate(input: number) {\n  return input;\n}\n");
  await writeFile(join(repository, caller),
    'import { calculate } from "./calculate";\nexport const makeReceipt = () => calculate(4);\n');
  if (options.unindexedCaller) {
    await writeFile(join(repository, "src/legacy.cjs"),
      'const { calculate } = require("./calculate.ts");\nexports.legacyReceipt = () => calculate(9);\n');
  }
  const base = await commit("Base");
  await git("switch", "-c", branch);
  const additions = Array.from({ length: 24 }, (_, index) => `export const sample${index} = ${index};`).join("\n");
  const source = (factor: number) => `export function calculate(input: number) {\n  return input * ${factor};\n}\n${additions}\n`;
  await writeFile(join(repository, implementation), source(2));
  const h1 = await commit("Initial review head");
  await writeFile(join(repository, implementation), source(3));
  const h2 = await commit("Driver update changes one line");
  assert.equal(await git("rev-parse", h1 + "^"), base);
  assert.equal(await git("rev-parse", h2 + "^"), h1);
  assert.equal(await git("diff", "--name-only", h1, h2), implementation);
  return { base, h1, h2, branch, implementation, caller };
}

type History = Awaited<ReturnType<typeof seedIncrementalReviewHistory>>;
type Tasks = {
  getTask(id: string): Promise<Task | undefined>;
  getLogs(id: string): Promise<Array<{ stream: string; message: string }>>;
};

export function assertReviewCanFinish(task: Task | undefined, step: "first-review" | "updated-review"): asserts task is Task {
  if (task && ["PENDING", "RUNNING", "COMPLETED"].includes(task.status) && task.reportStatus !== "FAILED_FINAL") return;
  // The hosted log only gets process state and fixed categories, never raw command output or credentials.
  const message = [task?.errorMessage, task?.lastReportError].filter(Boolean).join("\n");
  const category = /auth|credential/i.test(message) ? "credential" :
    /workspace|checkout|clone|rev-parse|git (?:fetch|remote)/i.test(message) ? "workspace" :
    /GitLab|report|writeback/i.test(message) ? "gitlab" :
    /substate|substrate|worker|actor|sandbox|gRPC/i.test(message) ? "runtime" :
    /executable|agent|codex|process/i.test(message) ? "agent" : message ? "other" : "unrecorded";
  assert.fail("Incremental review could not finish " + JSON.stringify({
    step, category, status: task?.status, reportStatus: task?.reportStatus, workerPhase: task?.workerPhase,
    workspacePrepared: Boolean(task?.workspacePath), executionPhase: task?.runnerExecution?.phase,
  }));
}

export async function prepareIncrementalIndexInputs(input: {
  scenario: "indexed" | "missing-head";
  history: History;
  projectId: number;
  config: Pick<AppConfig, "reviewViewHover">;
  storage: CodeIndexServiceOptions["storage"];
  checkout(head: string): Promise<{ headDir: string; workDir: string }>;
  exec: CodeIndexBuildExec;
}) {
  const { history, projectId, storage } = input;
  const hover = reviewViewHoverConfig(input.config);
  assert(hover?.codeIndexEnabled);
  const service = new CodeIndexService({ storage, enabled: true, maxBytes: hover.codeIndexMaxBytes });
  const provider = reviewViewCodeImpact(input.config, { storage });
  assert(provider);
  for (const head of input.scenario === "indexed" ? [history.h1, history.h2] : [history.h1]) {
    const directories = await input.checkout(head);
    assert.equal((await exec("git", ["-C", directories.headDir, "rev-parse", "HEAD"])).stdout.trim(), head);
    const result = await service.build("review-view", { projectId, headSha: head, ...directories }, input.exec);
    assert.equal(result.status, "built", "Each case needs its own uncached real index source");
  }
  const ready = await provider.snapshot(projectId, history.h2, history.h1);
  if (input.scenario === "missing-head") {
    assert.deepEqual(ready, { ok: false, missing: "head" });
  } else {
    assert(ready.ok);
    assert(ready.snapshot.covers("head", implementation));
    assert(ready.snapshot.covers("previous", implementation));
    const ranges = new Map([[implementation, [[2, 2] as [number, number]]]]);
    assert(ready.snapshot.affectedCallers({ head: ranges, previous: ranges }, new Set([implementation]), 8)
      .some(candidate => candidate.path === caller));
  }
  return provider;
}

export async function verifyIncrementalDriverUpdate(input: {
  scenario: "indexed" | "missing-head";
  history: History;
  previousReview: Task;
  tasks: Tasks;
  signal: AbortSignal;
  pushAndExposeHead(head: string): Promise<void>;
  submitWebhook(payload: unknown): Promise<{ statusCode: number; json(): unknown }>;
  assertObservedRun(task: Task, expected: { narrowed: boolean; affectedPath: string }): Promise<void>;
  driver: { id: number; username: string };
  project: { id: number; path_with_namespace: string };
  reviewer: { id: number; username: string };
}) {
  const { history, previousReview, tasks, signal, project, driver } = input;
  const iid = previousReview.mergeRequest?.iid;
  assert(iid && previousReview.headSha === history.h1 && previousReview.project.id === project.id);
  assert.equal(previousReview.status, "COMPLETED");
  assert.equal(previousReview.reportStatus, "REPORTED");
  assert.notEqual(driver.id, input.reviewer.id);
  await input.pushAndExposeHead(history.h2);
  const response = await input.submitWebhook({
    object_kind: "merge_request", event_type: "merge_request", user: driver,
    project: { ...project, default_branch: "main" },
    object_attributes: { iid, action: "update", state: "opened", source_project_id: project.id,
      target_project_id: project.id, source_branch: history.branch, target_branch: "main", title: "Synthetic indexed review",
      oldrev: history.h1, last_commit: { id: history.h2 } },
    reviewers: [input.reviewer],
  });
  assert.equal(response.statusCode, 200);
  const { status, taskId } = response.json() as { status?: string; taskId?: string };
  assert(status === "queued" && taskId && taskId !== previousReview.id);
  for (;;) {
    signal.throwIfAborted();
    const task = await tasks.getTask(taskId);
    assertReviewCanFinish(task, "updated-review");
    assert(task.trigger === "MR_UPDATED_REVIEW" && task.headSha === history.h2 && task.mergeRequest?.iid === iid);
    if (task.status === "COMPLETED" && task.reportStatus === "REPORTED") {
      const marker = incrementalReviewMarkerOf(task.payload);
      if (input.scenario === "indexed") {
        assert.equal(marker?.fromHeadSha, history.h1);
      } else {
        assert.equal(marker, undefined);
        assert((await tasks.getLogs(task.id)).some(log => log.stream === "system" &&
          log.message.includes("当前 head 没有代码索引")));
      }
      await input.assertObservedRun(task, { narrowed: input.scenario === "indexed", affectedPath: caller });
      return task;
    }
    await delay(250, undefined, { signal });
  }
}
