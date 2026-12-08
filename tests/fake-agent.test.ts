import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseAgentTranscript, type AgentLogLike } from "../packages/shared/src/agent-transcript.ts";
import { extractReviewCommentsFromMessage } from "../apps/server/src/reporter.ts";
import { hostAgentInputWriter } from "../apps/server/src/agent-input-writer.ts";
import { extractPlanOutput } from "../apps/server/src/plan-artifacts.ts";
import type { Task } from "../packages/shared/src/index.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { buildPrompt } from "../apps/server/src/prompts.ts";
import { normalizeReviewView } from "../apps/server/src/modules/review-view/normalize.ts";
import { finalAssistantMessage, prepareReviewViewRun, runBatchedReviewView } from "../apps/server/src/modules/review-view/run.ts";
import { withReviewViewRound } from "../apps/server/src/modules/review-view/task.ts";
import { createGitReviewViewVerifier } from "../apps/server/src/modules/review-view/verifier.ts";
import { InMemoryStore, type ReviewViewRecord } from "../apps/server/src/store.ts";
import { MODULE_PROMPT_OPTIONS } from "./helpers/module-prompts.ts";
// tests/e2e/fixtures/fake-agent/scenarios.mjs is a plain, import-free .mjs
// module (deliberately no build step) so both this vitest guard test and the
// bare-node fake-codex script can load it; see ./e2e/fixtures/fake-agent/scenarios.d.mts
// for the accompanying ambient declaration that gives it a type here.
import {
  IMPLEMENTATION_FILE_CONTENT,
  IMPLEMENTATION_FILE_NAME,
  ISSUE_PLAN_WORKSPACE_OBSERVATION,
  LOGIN_STATUS_STDOUT,
  PLAN_ISSUE_REF,
  PLAN_SCHEMA_VERSION,
  REVIEW_NO_ISSUES_MARKER,
  REVIEW_TARGET_FILE,
  REVIEW_TARGET_LINE,
  REVIEW_VIEW_BATCH_TITLE,
  REVIEW_VIEW_MANIFEST_PATH,
  REVIEW_VIEW_PLAN_GROUP_TITLE_PREFIX,
  REVIEW_VIEW_PLAN_MANIFEST_PATH,
  REVIEW_VIEW_SOURCE_EVIDENCE_ID,
} from "./e2e/fixtures/fake-agent/scenarios.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX = path.join(__dirname, "e2e/fixtures/fake-agent/fake-codex");

// A prompt phrase for each scenario, matching the exact marker substrings
// documented in tests/e2e/fixtures/fake-agent/scenarios.mjs (PROMPT_MARKERS),
// which are themselves sourced from apps/server/src/prompts.ts and
// apps/server/src/plan-artifacts.ts.
const REVIEW_PROMPT = "Review this merge request.\nUse one of these review output modes:\n1. ...";
const REVIEW_NO_ISSUES_PROMPT = `Review this merge request.\nUse one of these review output modes:\n1. ...\nMR comments/discussions:\n- [note] ${REVIEW_NO_ISSUES_MARKER}`;
const PLAN_PROMPT = "Produce the Issue Implementation Plan for this task.";
const IMPLEMENTATION_PROMPT = "This issue plan has been approved for implementation. Proceed.";

function runFakeCodex(args: string[], stdin: string, cwd?: string): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(FAKE_CODEX, args, { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (exitCode) => {
      resolve({ stdout, stderr, exitCode });
    });
    child.stdin.end(stdin);
  });
}

function stdoutToAgentLogs(stdout: string): AgentLogLike[] {
  const now = Date.now();
  return stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => ({
      stream: "stdout" as const,
      message: `${line}\n`,
      timestamp: new Date(now + index).toISOString(),
    }));
}

describe("fake-codex fixture (scenario-aware guard)", () => {
  it("writes an untracked Issue plan marker only when the fixture requests it", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "fake-codex-issue-observation-"));
    try {
      const args = ["--yolo", "exec", "--json", "-C", workspace, "-"];
      const marker = path.join(workspace, ISSUE_PLAN_WORKSPACE_OBSERVATION.fileName);
      expect((await runFakeCodex(args, PLAN_PROMPT)).exitCode).toBe(0);
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
      const run = await runFakeCodex(args, `${PLAN_PROMPT}\n${ISSUE_PLAN_WORKSPACE_OBSERVATION.promptMarker}`);
      expect(run.exitCode).toBe(0);
      expect(await readFile(marker, "utf8")).toBe("Synthetic untracked plan workspace change.\n");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("fails the first approved Issue attempt and rejects a retry with its dirty workspace", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "fake-issue-retry-"));
    try {
      const args = ["exec", "--json", "-C", workspace, "-"];
      const prompt = `${IMPLEMENTATION_PROMPT}\nIssue title: E2E issue retry scenario`;
      const first = await runFakeCodex(args, prompt);
      expect(first.exitCode).toBe(23);
      expect(first.stderr).toContain("issue retry fixture stopped before writeback");
      const retryPrompt = `${prompt}\n- Previous status: FAILED`;
      expect((await runFakeCodex(args, retryPrompt)).exitCode).toBe(24);
      await rm(path.join(workspace, ".failed-issue-implementation"));
      const retry = await runFakeCodex(args, retryPrompt);
      expect(retry.exitCode).toBe(0);
      expect(retry.stderr).toContain("issue retry observed a clean workspace");
      expect(await readFile(path.join(workspace, IMPLEMENTATION_FILE_NAME), "utf8")).toBe(IMPLEMENTATION_FILE_CONTENT);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("reports success for `login status`", async () => {
    const result = await runFakeCodex(["login", "status"], "");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(LOGIN_STATUS_STDOUT);
  });

  it("review scenario: emits a clean transcript and a reporter-extractable review comment", async () => {
    const result = await runFakeCodex(["--yolo", "exec", "--json", "-C", "/tmp", "-"], REVIEW_PROMPT);
    expect(result.exitCode).toBe(0);

    const logs = stdoutToAgentLogs(result.stdout);
    const transcript = parseAgentTranscript(logs);
    const rawItems = transcript.filter((item) => item.kind === "raw");
    expect(rawItems).toEqual([]);

    const finalAssistant = [...transcript].reverse().find((item) => item.kind === "assistant");
    expect(finalAssistant).toBeDefined();
    const message = (finalAssistant as Extract<typeof finalAssistant, { kind: "assistant" }>).message;

    const comments = extractReviewCommentsFromMessage(message);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.location?.path).toBe(REVIEW_TARGET_FILE);
    expect(comments[0]?.location?.line).toBe(REVIEW_TARGET_LINE);
  });

  it("review no-issues scenario (regression #31): emits a zero-comment result", async () => {
    const result = await runFakeCodex(["--yolo", "exec", "--json", "-C", "/tmp", "-"], REVIEW_NO_ISSUES_PROMPT);
    expect(result.exitCode).toBe(0);

    const logs = stdoutToAgentLogs(result.stdout);
    const transcript = parseAgentTranscript(logs);
    const rawItems = transcript.filter((item) => item.kind === "raw");
    expect(rawItems).toEqual([]);

    const finalAssistant = [...transcript].reverse().find((item) => item.kind === "assistant");
    expect(finalAssistant).toBeDefined();
    const message = (finalAssistant as Extract<typeof finalAssistant, { kind: "assistant" }>).message;

    const comments = extractReviewCommentsFromMessage(message);
    expect(comments).toHaveLength(0);
  });

  it("plan scenario: emits a clean transcript and a plan-artifacts-extractable plan", async () => {
    const result = await runFakeCodex(["--yolo", "exec", "--json", "-C", "/tmp", "-"], PLAN_PROMPT);
    expect(result.exitCode).toBe(0);

    const logs = stdoutToAgentLogs(result.stdout);
    const transcript = parseAgentTranscript(logs);
    const rawItems = transcript.filter((item) => item.kind === "raw");
    expect(rawItems).toEqual([]);

    const planLogs = logs.map((log) => ({ message: log.message, stream: log.stream, timestamp: log.timestamp }));
    const output = extractPlanOutput(planLogs);
    expect(output).toContain(PLAN_SCHEMA_VERSION);
    expect(output).toContain(PLAN_ISSUE_REF);
  });

  it("implementation scenario: emits a clean transcript and writes the expected file into the workspace", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "fake-codex-impl-"));
    try {
      const result = await runFakeCodex(
        ["--yolo", "exec", "--json", "-C", workspace, "-"],
        IMPLEMENTATION_PROMPT,
      );
      expect(result.exitCode).toBe(0);

      const logs = stdoutToAgentLogs(result.stdout);
      const transcript = parseAgentTranscript(logs);
      const rawItems = transcript.filter((item) => item.kind === "raw");
      expect(rawItems).toEqual([]);

      const written = await readFile(path.join(workspace, IMPLEMENTATION_FILE_NAME), "utf8");
      expect(written).toBe(IMPLEMENTATION_FILE_CONTENT);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("review view scenario: answers the REAL MR_REVIEW_VIEW prompt with a view normalizeReviewView makes READY", async () => {
    // End to end through the server's own code: a real git workspace, the
    // inputs written by prepareReviewViewRun (the worker's prepare step), the
    // prompt rendered by buildPrompt, and the answer judged by
    // normalizeReviewView with the git verifier — the same path
    // modules/review-view/run.ts finalizeReviewViewRun takes in the e2e stack.
    const workspace = await mkdtemp(path.join(os.tmpdir(), "fake-codex-view-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
      git("init", "-q");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "t");
      await writeFile(path.join(workspace, "README.md"), "# sandbox\n\nfirst\nsecond\n", "utf8");
      git("add", ".");
      git("commit", "-qm", "base");
      const baseSha = git("rev-parse", "HEAD");
      await writeFile(path.join(workspace, "README.md"), "# sandbox\n\nfirst (changed)\nsecond\n", "utf8");
      await writeFile(path.join(workspace, REVIEW_TARGET_FILE), "line one\nline two\nline three\n", "utf8");
      git("add", ".");
      git("commit", "-qm", "head");
      const headSha = git("rev-parse", "HEAD");

      const task = {
        id: "view-task",
        trigger: "MR_REVIEW_VIEW",
        status: "RUNNING",
        project: { id: 7, pathWithNamespace: "g/p", defaultBranch: "master" },
        mergeRequest: { iid: 12, title: "T", sourceBranch: "f", targetBranch: "master", webUrl: "u" },
        agent: "codex",
        dedupeKey: "d",
        payload: {},
        workspacePath: workspace,
        createdAt: "2024-01-01T00:00:00.000Z",
      } as unknown as Task;
      const view = { id: "v1", baseSha, startSha: baseSha, headSha, generation: 1 } as ReviewViewRecord;
      const prepared = await prepareReviewViewRun({ task, view, inputs: hostAgentInputWriter(workspace), workspacePath: workspace, reviewLogs: [], config: loadConfig({}) });
      // The fixture reads exactly the file the server writes.
      await readFile(path.join(workspace, REVIEW_VIEW_MANIFEST_PATH), "utf8");

      const prompt = buildPrompt(task, [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS);
      const result = await runFakeCodex(["--yolo", "exec", "--json", "-C", workspace, "-"], prompt);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain("scenario matched: review view");

      const transcript = parseAgentTranscript(stdoutToAgentLogs(result.stdout));
      expect(transcript.filter((item) => item.kind === "raw")).toEqual([]);
      const message = finalAssistantMessage(transcript) ?? "";

      const normalized = await normalizeReviewView(
        message,
        prepared.diff,
        { generation: 1, lifecycle: { status: "OPEN", generation: 1, headSha }, findings: [] },
        createGitReviewViewVerifier({ cwd: workspace, headSha, findingCount: 0, ticket: prepared.ticket }),
      );
      expect(normalized.validation.fatal).toEqual([]);
      expect(normalized.status).toBe("READY");
      // Nothing had to be repaired: the fixture is a clean answer, not one
      // the normalizer happened to rescue.
      expect(normalized.validation.repairs).toEqual([]);

      const content = normalized.content!;
      expect(content.batch.title).toBe(REVIEW_VIEW_BATCH_TITLE);
      expect(content.units).toHaveLength(1);
      expect(content.units[0]).toMatchObject({ tier: "human", selfAssessment: { level: "clean" }, suggestion: { verdict: "approve", items: [] } });
      const diffHunks = prepared.diff.files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId));
      expect(diffHunks.length).toBeGreaterThan(1);
      expect([...content.units[0]!.hunkIds].sort()).toEqual([...diffHunks].sort());
      for (const depth of ["facts", "briefed", "explained", "guided"] as const) {
        expect(content.units[0]!.narrative[depth].length, depth).toBeGreaterThan(0);
      }
      // The one source evidence comes from the manifest's first hunk and
      // survives the real git verifier.
      expect(content.evidence).toHaveLength(1);
      expect(content.evidence[0]).toMatchObject({
        id: REVIEW_VIEW_SOURCE_EVIDENCE_ID,
        kind: "source",
        path: prepared.diff.files[0]!.newPath,
        startLine: prepared.diff.files[0]!.hunks[0]!.newStart,
        verification: "verified",
      });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("batched review view: answers the REAL planning and group prompts so every round is clean", async () => {
    // §13.2 end to end: prepareReviewViewRun decides to batch (budget of one
    // file), runBatchedReviewView writes each round's inputs, every round's
    // prompt comes from buildPrompt, and fake-codex answers it. The plan must
    // be taken as given and every group must normalize without a repair.
    const workspace = await mkdtemp(path.join(os.tmpdir(), "fake-codex-batch-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
      git("init", "-q");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "t");
      await writeFile(path.join(workspace, "README.md"), "# sandbox\n\nfirst\nsecond\n", "utf8");
      await writeFile(path.join(workspace, "notes.txt"), "a\nb\n", "utf8");
      git("add", ".");
      git("commit", "-qm", "base");
      const baseSha = git("rev-parse", "HEAD");
      await writeFile(path.join(workspace, "README.md"), "# sandbox\n\nfirst (changed)\nsecond\n", "utf8");
      await writeFile(path.join(workspace, "notes.txt"), "a\nb\nc\n", "utf8");
      await writeFile(path.join(workspace, REVIEW_TARGET_FILE), "line one\nline two\nline three\n", "utf8");
      git("add", ".");
      git("commit", "-qm", "head");
      const headSha = git("rev-parse", "HEAD");

      const store = new InMemoryStore();
      await store.upsertMergeRequestLifecycle({
        projectId: 7, mergeRequestIid: 12, generation: 1, containerId: "c", workspacePath: workspace, headSha, status: "OPEN",
      });
      const { view } = await store.createReviewView({
        projectId: 7, mergeRequestIid: 12, generation: 1, headSha, baseSha, startSha: baseSha, reviewTaskId: "review", status: "GENERATING",
      });
      const bound = (await store.updateReviewView(view.id, { viewTaskId: "view-task" }))!;
      const task = {
        id: "view-task",
        trigger: "MR_REVIEW_VIEW",
        status: "RUNNING",
        project: { id: 7, pathWithNamespace: "g/p", defaultBranch: "master" },
        mergeRequest: { iid: 12, title: "T", sourceBranch: "f", targetBranch: "master", webUrl: "u" },
        agent: "codex",
        dedupeKey: "d",
        payload: {},
        workspacePath: workspace,
        createdAt: "2024-01-01T00:00:00.000Z",
      } as unknown as Task;
      const prepared = await prepareReviewViewRun({
        task, view: bound, inputs: hostAgentInputWriter(workspace), workspacePath: workspace, reviewLogs: [], config: loadConfig({ REVIEW_VIEW_BATCH_MAX_FILES: "1" }),
      });
      expect(prepared.batched).toBe(true);

      const branches: string[] = [];
      const result = await runBatchedReviewView({
        store,
        task,
        prepared,
        log: () => undefined,
        runRound: async (round) => {
          if (round.kind === "plan") {
            // The fixture reads exactly the file the server writes.
            await readFile(path.join(workspace, REVIEW_VIEW_PLAN_MANIFEST_PATH), "utf8");
          }
          const marker = round.kind === "plan" ? { kind: "plan" as const } : { kind: "group" as const, index: round.index, total: round.total };
          const prompt = buildPrompt(withReviewViewRound(task, marker), [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS);
          const run = await runFakeCodex(["--yolo", "exec", "--json", "-C", workspace, "-"], prompt);
          expect(run.exitCode).toBe(0);
          branches.push(/scenario matched: ([^\n]+)/.exec(run.stderr)?.[1] ?? "?");
          const transcript = parseAgentTranscript(stdoutToAgentLogs(run.stdout));
          expect(transcript.filter((item) => item.kind === "raw")).toEqual([]);
          return { ok: true, finalMessage: finalAssistantMessage(transcript) ?? "" };
        },
      });

      expect(branches).toEqual(["review view plan", "review view", "review view", "review view"]);
      expect(result.status).toBe("READY");
      expect(result.validation).toEqual({ fatal: [], repairs: [], warnings: [] });
      const content = result.content!;
      expect(content.groups.map((group) => [group.title, group.status, group.synthetic ?? false])).toEqual([
        [`${REVIEW_VIEW_PLAN_GROUP_TITLE_PREFIX} 1`, "ok", false],
        [`${REVIEW_VIEW_PLAN_GROUP_TITLE_PREFIX} 2`, "ok", false],
        [`${REVIEW_VIEW_PLAN_GROUP_TITLE_PREFIX} 3`, "ok", false],
      ]);
      expect(content.units.map((unit) => unit.unitId)).toEqual(["g1.u1", "g2.u1", "g3.u1"]);
      expect(content.evidence.map((item) => [item.id, item.verification])).toEqual([
        ["g1.e1", "verified"], ["g2.e1", "verified"], ["g3.e1", "verified"],
      ]);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("review view plan scenario without a manifest: answers in prose, so the server falls back to directories", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "fake-codex-plan-empty-"));
    try {
      const result = await runFakeCodex(["--yolo", "exec", "--json", "-C", workspace, "-"], "Review view plan contract:\n- ...");
      expect(result.exitCode).toBe(0);
      const message = finalAssistantMessage(parseAgentTranscript(stdoutToAgentLogs(result.stdout))) ?? "";
      expect(message).toContain(REVIEW_VIEW_PLAN_MANIFEST_PATH);
      expect(message).not.toContain("groups");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("review view scenario without a manifest: never invents hunk ids, the view fails to parse", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "fake-codex-view-empty-"));
    try {
      const result = await runFakeCodex(
        ["--yolo", "exec", "--json", "-C", workspace, "-"],
        "Review view result contract:\n- ...",
      );
      expect(result.exitCode).toBe(0);
      const transcript = parseAgentTranscript(stdoutToAgentLogs(result.stdout));
      expect(transcript.filter((item) => item.kind === "raw")).toEqual([]);
      const message = finalAssistantMessage(transcript) ?? "";
      expect(message).toContain(REVIEW_VIEW_MANIFEST_PATH);
      expect(message).not.toContain("hunkIds");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("unmatched prompt: emits a clean transcript with a generic completion (never fails)", async () => {
    const result = await runFakeCodex(["--yolo", "exec", "--json", "-C", "/tmp", "-"], "this prompt matches nothing in particular");
    expect(result.exitCode).toBe(0);

    const logs = stdoutToAgentLogs(result.stdout);
    const transcript = parseAgentTranscript(logs);
    const rawItems = transcript.filter((item) => item.kind === "raw");
    expect(rawItems).toEqual([]);
  });
});
