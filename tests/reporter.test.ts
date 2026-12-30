import { once } from "node:events";
import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";

import {
  classifyGitLabReportError,
  extractReviewCommentsFromMessage,
  extractReviewCommentsFromMessageWithDiagnostics,
  extractReviewCommentsFromMessageWithFunnel,
  formatGitLabTaskNote,
  GitLabReporter,
  nextReportDelayMs,
  notableEventText,
} from "../apps/server/src/reporter.ts";
import { DOCKER_LIVE_QUESTION_KEY } from "../apps/server/src/review-question/public-task.ts";
import { taskForOperatorApi } from "../apps/server/src/http/operator-api.ts";
import { ensureSingleStatusNote } from "../apps/server/src/status-note.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { reviewResultOfLogs } from "../apps/server/src/review-result.ts";
import { formatIssuePlanWorkspaceChangesLog } from "../apps/server/src/workspace-changes.ts";
import { GitLabClient, GitLabRequestError, type CreateMergeRequestDiscussionRequest } from "../packages/gitlab/src/index.ts";
import type { AgentLog, Task, TaskStatus } from "../packages/shared/src/index.ts";

const policyStatuses: TaskStatus[] = ["FAILED_POLICY", "COMPLETED_WITH_POLICY_VIOLATION"];
void policyStatuses;

function baseTask(patch: Partial<Task>): Task {
  return {
    id: "task-1",
    trigger: "MR_ASSIGNED_REVIEW",
    status: "COMPLETED",
    project: { id: 1, pathWithNamespace: "group/project" },
    mergeRequest: {
      iid: 7,
      title: "Add feature",
      sourceBranch: "feature",
      targetBranch: "main",
    },
    agent: "codex",
    command: undefined,
    dedupeKey: "1:7:MR_ASSIGNED_REVIEW:auto:codex:sha",
    payload: {},
    createdAt: new Date(0).toISOString(),
    ...patch,
  };
}

function agentLog(stream: AgentLog["stream"], message: string, index: number): AgentLog {
  return {
    id: `log-${index}`,
    message,
    stream,
    taskId: "task-1",
    timestamp: new Date(Date.UTC(2026, 4, 27, 0, 1, index)).toISOString(),
  };
}

describe("GitLabReporter", () => {
  it.each(["unique", "foreign", "ambiguous"])("reconciles a commits note after a lost acknowledgement (%s)", async mode => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "CI_COMMITS", agent: "codex", project: { id: 1, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 7, sourceBranch: "topic", targetBranch: "main" }, payload: {} });
    const note = { id: 91, author: { id: 9 }, project_id: 1, noteable_type: "MergeRequest", noteable_iid: 7,
      system: false, internal: false, body: "" };
    const create = vi.fn(async ({ body }: { body: string }) => {
      note.body = body.trimEnd();
      throw new TypeError("lost create acknowledgement");
    });
    const update = vi.fn(async ({ body }: { body: string }) => {
      note.body = body;
      throw new TypeError("lost update acknowledgement");
    });
    const reporter = new GitLabReporter({
      createMergeRequestNote: create, createIssueNote: vi.fn(), updateMergeRequestNote: update,
      getCurrentUser: async () => ({ id: 9 }), getMergeRequestNote: async () => note,
      listRecentMergeRequestNotes: async () => [
        { ...note, id: 81, project_id: 2 }, { ...note, id: 82, noteable_iid: 8 },
        { ...note, id: 83, author: { id: 10 } }, { ...note, id: 84, internal: true },
        { ...note, id: 85, body: note.body.replace(task.id, "different-task") },
        ...(mode === "foreign" ? [] : [note]), ...(mode === "ambiguous" ? [{ ...note, id: 92 }] : []),
      ],
    }, "https://ci.example.test");
    const queued = reporter.reportQueued(task);
    if (mode === "unique") await expect(queued).resolves.toBe("91");
    else await expect(queued).rejects.toThrow("lost create acknowledgement");
    const head = "c".repeat(40);
    const completed = await store.updateTask(task.id, { status: "COMPLETED", statusNoteState: "FAILED", reportableHeadSha: head,
      reportStatus: "SENDING", nextReportAt: "2100-01-01T00:00:00Z" });
    const recover = ensureSingleStatusNote(completed, store, reporter);
    if (mode === "unique") {
      const restored = await recover;
      expect(restored.statusNoteId).toBe("91");
      await reporter.reportSuccess(restored, []);
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ noteId: "91", body: expect.stringContaining(head) }));
    } else {
      await expect(recover).rejects.toThrow("not confirmed");
      expect(update).not.toHaveBeenCalled();
    }
    expect(create).toHaveBeenCalledOnce();
  });

  it("puts an ordinary MR question's answer before collapsed task details", async () => {
    const updateMergeRequestNote = vi.fn().mockResolvedValue(undefined);
    const reporter = new GitLabReporter({
      createMergeRequestNote: async () => { throw new Error("unexpected duplicate note"); },
      updateMergeRequestNote,
      createIssueNote: async () => { throw new Error("unexpected issue note"); },
    }, "https://bot.example/tasks");
    const task = baseTask({
      trigger: "SESSION_ASK", command: { kind: "ask", message: "Why is the cache scoped?" },
      statusNoteId: "1234", headSha: "a".repeat(40), payload: { runnerRoute: "docker" },
    });
    const logs = [
      agentLog("system", "Runner ready", 1),
      agentLog("stdout", JSON.stringify({
        type: "item.completed", item: { type: "agent_message", text: "Each tenant has its own cache.\n/label ~example" },
      }), 2),
      agentLog("stdout", JSON.stringify({
        type: "turn.completed", usage: { input_tokens: 12, output_tokens: 3 },
      }), 3),
    ];

    await reporter.reportSuccess(task, logs);

    expect(updateMergeRequestNote).toHaveBeenCalledTimes(1);
    const { body, noteId } = updateMergeRequestNote.mock.calls[0]![0] as { body: string; noteId: string };
    expect(noteId).toBe("1234");
    const [visible, details] = body.split("\n\n<details>\n<summary>任务详情</summary>\n\n");
    expect(visible).toBe("<!-- ci-agent:comment-kind=status trigger=SESSION_ASK -->\n\nEach tenant has its own cache.\n&#47;label ~example");
    expect(details).toContain("完整任务记录");
    expect(details).toContain("Token 消耗");
    expect(details).toContain("Runner ready");
    expect(details).not.toContain("Each tenant has its own cache.");
    expect(body).toMatch(/<\/details>$/u);
  });

  it("publishes only a recovered AX answer even when it contains review comments JSON", async () => {
    const notes: string[] = [];
    const discussions: string[] = [];
    const reporter = new GitLabReporter({
      createMergeRequestNote: async ({ body }) => { notes.push(body); },
      createMergeRequestDiscussion: async ({ body }) => { discussions.push(body); },
      createIssueNote: async () => { throw new Error("unexpected issue note"); },
    }, "https://bot.example/tasks");
    const answer = ["Use this JSON shape:", "```json", JSON.stringify({
      comments: [{ title: "Sample finding", body: "This is only an example", path: "a.ts", line: 1 }],
    }), "```"].join("\n");
    const logs = [agentLog("stderr", "internal diagnostics", 1), agentLog("stdout", JSON.stringify({
      type: "item.completed", item: { type: "agent_message", text: answer },
    }), 2)];
    const ask = baseTask({ trigger: "SESSION_ASK", payload: { runnerRoute: "ax" } });
    const review = baseTask({ payload: { runnerRoute: "ax" } });

    expect(reporter.reviewCommentsFor(ask, logs)).toBeUndefined();
    expect(reporter.reviewOutcomeFor(ask, logs)).toBeUndefined();
    await expect(reporter.reportSuccess(ask, logs)).resolves.toBeUndefined();
    expect(notes).toEqual([answer]);
    expect(discussions).toEqual([]);

    await reporter.reportSuccess(review, logs);
    expect(notes).toHaveLength(2);
    expect(discussions).toEqual([expect.stringContaining("This is only an example")]);
  });
  it.each(["create", "update"] as const)("keeps slash examples inert when publishing an AX answer (%s)", async mode => {
    const createMergeRequestNote = vi.fn<(request: unknown) => Promise<void>>().mockResolvedValue(undefined);
    const updateMergeRequestNote = vi.fn<(request: unknown) => Promise<void>>().mockResolvedValue(undefined);
    const reporter = new GitLabReporter({
      createMergeRequestNote: async (request) => { await createMergeRequestNote(request); },
      updateMergeRequestNote: async (request) => { await updateMergeRequestNote(request); },
      createIssueNote: async () => { throw new Error("unexpected issue note"); },
    }, "https://bot.example/tasks");
    const task = baseTask({ trigger: "SESSION_ASK", payload: { runnerRoute: "ax" },
      ...(mode === "update" ? { statusNoteId: "1234" } : {}) });
    const text = "Example only:\r\n/label ~example\r\n  /reopen\nUse /help for instructions.";
    const output = agentLog("stdout", JSON.stringify({
      type: "item.completed", item: { type: "agent_message", text },
    }), 1);

    await reporter.reportSuccess(task, [output]);

    const expected = mode === "update" ? updateMergeRequestNote : createMergeRequestNote;
    const other = mode === "update" ? createMergeRequestNote : updateMergeRequestNote;
    expect(expected).toHaveBeenCalledTimes(1);
    expect(expected).toHaveBeenCalledWith(expect.objectContaining({
      body: "Example only:\n&#47;label ~example\n  &#47;reopen\nUse /help for instructions.",
      ...(mode === "update" ? { noteId: "1234" } : {}),
    }));
    expect(other).not.toHaveBeenCalled();
  });

  it.each([
    ["ax", "persisted"], ["ax", "different author"], ["ax", "ambiguous"], ["ax", "rate limited"],
    ["docker", "persisted"],
  ] as const)(
    "recovers a %s question's original queued note only from one matching bot note (%s)", async (backend, mode) => {
      const mrNotes = "/api/v4/projects/1/merge_requests/7/notes";
      const recent = mrNotes + "?per_page=20&sort=desc&order_by=created_at";
      let persisted = "";
      let creates = 0;
      let reads = 0;
      const server = createServer(async (request, response) => {
        if (request.method === "POST" && request.url === mrNotes) {
          creates += 1;
          if (mode === "rate limited") return response.writeHead(429).end("retry later");
          let body = "";
          for await (const chunk of request) body += String(chunk);
          persisted = (JSON.parse(body).body as string).trimEnd();
          return response.destroy();
        }
        if (request.method === "GET" && request.url === "/api/v4/user") {
          return response.writeHead(200).end(JSON.stringify({ id: 22, username: "fixture-bot" }));
        }
        if (request.method !== "GET" || request.url !== recent) return response.writeHead(404).end();
        reads += 1;
        const note = { id: 1234, project_id: 1, noteable_iid: 7, noteable_type: "MergeRequest",
          system: false, internal: false, author: { id: mode === "different author" ? 42 : 22 }, body: persisted };
        return response.writeHead(200).end(JSON.stringify(mode === "ambiguous" ? [note, { ...note, id: 1235 }] : [note]));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Cannot bind synthetic GitLab HTTP server");
        const client = new GitLabClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: "synthetic", requestTimeoutMs: 2_000 });
        const reporter = new GitLabReporter(client, "https://bot.example/tasks");
        const approvalId = "10000000-0000-4000-8000-000000000001";
        const task = baseTask({
          status: "PENDING", trigger: "SESSION_ASK", command: { kind: "ask",
            message: backend === "docker" ? `approved-terminal-turn=${approvalId}\nExplain the change` : "Explain the change" },
          triggerActor: { gitlabUserId: 42, username: "fixture" },
          payload: backend === "docker" ? { runnerRoute: "docker", [DOCKER_LIVE_QUESTION_KEY]: {
            sourceTaskId: "original-review", sessionId: "owner-session", approvalId, digest: "a".repeat(64),
            gitlabUserId: 42, noteId: 21, noteDigest: "b".repeat(64), credentialId: "fixture-credential",
          } } : { runnerRoute: "ax", axPublicMrQuestion: {
            gitlabUserId: 42, noteId: 21, reviewTaskId: "original-review", credentialId: "fixture-credential",
          } },
        });
        const result = reporter.reportQueued(task);
        if (mode === "persisted") await expect(result).resolves.toBe("1234");
        else await expect(result).rejects.toThrow(mode === "rate limited" ? /429/u : /fetch failed/u);
        expect(creates).toBe(1);
        expect(reads).toBe(mode === "rate limited" ? 0 : 1);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    },
  );

  it("creates an initial queued status note and returns its GitLab id", async () => {
    const calls: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          calls.push(request);
          return { id: 1234 };
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await expect(reporter.reportQueued(baseTask({ status: "PENDING" }))).resolves.toBe("1234");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toContain("CI Agent 任务已排队");
    expect(calls[0]?.body).toContain("状态: `PENDING`");
  });

  it("replies to the source merge request discussion for the initial queued status note", async () => {
    const replies: Array<{ projectId: number | string; mergeRequestIid: number; discussionId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => {
          throw new Error("unexpected top-level note");
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussionNote: async (request) => {
          replies.push(request);
          return { id: 4321 };
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await expect(reporter.reportQueued(baseTask({
      status: "PENDING",
      payload: { webhook: { object_attributes: { discussion_id: "discussion-1" } } },
    }))).resolves.toBe("4321");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      projectId: 1,
      mergeRequestIid: 7,
      discussionId: "discussion-1",
    });
  });

  it("replies to the source issue discussion for the initial queued status note", async () => {
    const replies: Array<{ projectId: number | string; issueIid: number; discussionId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => {
          throw new Error("unexpected MR note");
        },
        createIssueNote: async () => {
          throw new Error("unexpected top-level issue note");
        },
        createIssueDiscussionNote: async (request) => {
          replies.push(request);
          return { id: 8765 };
        },
      },
      "https://bot.example/tasks/task-2",
    );

    await expect(reporter.reportQueued(baseTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      status: "PENDING",
      mergeRequest: undefined,
      issue: { iid: 22, title: "Need plan" },
      payload: { webhook: { object_attributes: { discussion_id: "issue-discussion-1" } } },
    }))).resolves.toBe("8765");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      projectId: 1,
      issueIid: 22,
      discussionId: "issue-discussion-1",
    });
  });

  it("formats GitLab-visible final note framing in Chinese", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({ headSha: "abc123", lastReviewedSha: "abc123" }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: [
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "assistant_message",
            text: "修复已完成，测试通过。",
          },
        }),
      ],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toContain("### CI Agent 任务已完成");
    expect(note).toContain("- 目标: MR !7");
    expect(note).toContain("- 触发器: `MR_ASSIGNED_REVIEW`");
    expect(note).toContain("- 状态: `COMPLETED`");
    expect(note).toContain("- 完整任务记录: https://bot.example/tasks/task-1");
    expect(note).toContain("#### 摘要");
    expect(note).not.toContain("### CI Agent task completed");
    expect(note).not.toContain("- Target:");
    expect(note).not.toContain("#### Summary");
  });

  it("returns a funnel for non-review MR triggers that reach the review-discussion path", async () => {
    // Pins current behaviour rather than changing it: SLASH_FIX is neither
    // MR_AUTO_FIX nor MR_REVIEW_FOLLOWUP, so it falls through to
    // writeReviewDiscussions and produces a funnel. Consumers computing review
    // parse-conversion rates must filter by trigger; the data is deliberately
    // recorded for all MR-scoped triggers so unexpected extraction behaviour on
    // non-review output stays visible.
    const discussions: CreateMergeRequestDiscussionRequest[] = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => undefined,
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussion: async (request: CreateMergeRequestDiscussionRequest) => {
          discussions.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    const outcome = await reporter.reportSuccess(
      baseTask({ trigger: "SLASH_FIX", headSha: "abc123" }),
      ["已修复该问题，无结构化评审输出。"],
    );

    expect(discussions).toHaveLength(0);
    expect(outcome?.funnel).toEqual({ candidateBlocks: 0, parsedBlocks: 0, extractedComments: 0 });
    expect(outcome?.parseFailure).toBeUndefined();
  });

  /**
   * Issue #58 review: the extraction diagnostics are derived purely from the
   * agent logs, so they must not be hostage to GitLab availability -- nor may
   * they consume the caller's GitLab writeback budget. `reviewOutcomeFor`
   * exposes them as a pure, GitLab-free computation the worker can persist on
   * its own time budget before the writeback window opens.
   */
  describe("reviewOutcomeFor exposes the diagnostics without touching GitLab", () => {
    const badReview = JSON.stringify({
      type: "item.completed",
      item: {
        type: "agent_message",
        // Missing `category`: still published, but recorded as a contract drift.
        text: ["```json", "{\"comments\":[{\"title\":\"x\",\"body\":\"y\"}]}", "```"].join("\n"),
      },
    }) + "\n";

    function reporterWith(seen: string[], failing: boolean): GitLabReporter {
      const fail = async () => {
        if (failing) {
          throw new Error("GitLab request failed 503: unavailable");
        }
        return undefined;
      };
      return new GitLabReporter(
        {
          createMergeRequestNote: async () => {
            seen.push("createMergeRequestNote");
            return fail();
          },
          createIssueNote: async () => {
            throw new Error("unexpected issue note");
          },
          createMergeRequestDiscussion: async () => {
            seen.push("createMergeRequestDiscussion");
            await fail();
          },
          createMergeRequestDiscussionNote: async () => {
            seen.push("createMergeRequestDiscussionNote");
            return fail();
          },
        },
        "https://bot.example/tasks/task-1",
      );
    }

    it("computes the diagnostics with zero GitLab calls", () => {
      const seen: string[] = [];
      const reporter = reporterWith(seen, true);

      const outcome = reporter.reviewOutcomeFor(baseTask({ headSha: "abc123" }), [badReview]);

      // No GitLab client method was touched at all.
      expect(seen).toEqual([]);
      expect(outcome?.parseFailure?.kind).toBe("schema");
      expect(outcome?.parseFailure?.details.map((detail) => detail.path)).toContain("comments.0.category");
      expect(outcome?.funnel.extractedComments).toBe(1);
    });

    it.each([
      { name: "a scheduled acknowledgement", wakeupSource: "loop_wakeup", followup: "Structured review already returned.", expected: 1 },
      { name: "consecutive scheduled acknowledgements", wakeupSource: "loop_wakeup", followup: "Structured review already returned.", expected: 1, repeatWakeup: true },
      { name: "an acknowledgement following a schema diagnostic", wakeupSource: "loop_wakeup", followup: "Review complete.", expected: 1, missingCategory: true },
      { name: "a replacement with no findings", wakeupSource: "loop_wakeup", followup: '{"changeSummary":"Updated","comments":[]}', expected: 0 },
      { name: "a malformed replacement", wakeupSource: "loop_wakeup", followup: '{"comments":', expected: 0 },
      { name: "an ordinary subsequent command", wakeupSource: undefined, followup: "No findings.", expected: 0 },
    ])("keeps the correct Claude review through $name", ({ wakeupSource, followup, expected, missingCategory, repeatWakeup }) => {
      const reporter = reporterWith([], false);
      const task = baseTask({ agent: "claude", headSha: "abc123" });
      const assistant = (text: string) => ({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text }] },
      });
      const result = JSON.stringify({
        changeSummary: "Synthetic review",
        comments: [{ category: missingCategory ? undefined : "issue", severity: "high", title: "Incorrect result", body: "The fixture returns a wrong result." }],
      });
      const wakeupFrames = [
        { type: "command_lifecycle", state: "started", wakeup_source: wakeupSource },
        { type: "system", subtype: "init" },
        assistant(followup),
        { type: "command_lifecycle", state: "completed" },
      ];
      const events = [assistant(result), ...wakeupFrames, ...(repeatWakeup ? wakeupFrames : [])];
      const logs = events.map((event, index) => agentLog("stdout", JSON.stringify(event) + "\n", index));

      const report = reporter.reviewOutcomeFor(task, logs);
      expect(report?.funnel.extractedComments).toBe(expected);
      if (missingCategory) expect(report?.parseFailure?.kind).toBe("schema");
      expect(reporter.reviewCommentsFor(task, logs)).toHaveLength(expected);
      const view = reviewResultOfLogs(logs);
      expect(view.findings).toHaveLength(expected);
      if (expected) {
        expect(view.changeSummary).toBe("Synthetic review");
        const note = formatGitLabTaskNote({ task, logs, status: "COMPLETED", title: "Task completed", taskUrl: "https://bot.example/task" });
        expect(note).toContain("Synthetic review");
        expect(note).not.toContain(followup);
      }
    });

    it("reads a structured review split across a stock OpenCode assistant message", () => {
      const review = JSON.stringify({
        changeSummary: "Checks empty inputs",
        comments: [{ category: "issue", severity: "High", title: "Missing guard", body: "Handle empty input." }],
      });
      const splitAt = review.indexOf("empty input");
      const sessionID = "ses_fixture";
      const logs = [review.slice(0, splitAt), review.slice(splitAt)].map((text, index) => agentLog("stdout", JSON.stringify({
        type: "text", timestamp: index, sessionID,
        part: { id: `prt_${index}`, sessionID, messageID: "msg_review", type: "text", text, time: { start: index, end: index } },
      }), index));
      const findings = [expect.objectContaining({ title: "Missing guard", body: "Handle empty input." })];

      expect(reporterWith([], false).reviewCommentsFor(baseTask({ agent: "opencode", headSha: "abc123" }), logs)).toEqual(findings);
      expect(reviewResultOfLogs(logs)).toEqual({ changeSummary: "Checks empty inputs", findings });
    });

    it("accepts a tolerant JSON suffix only for review triggers", () => {
      const reporter = reporterWith([], false);
      const output = JSON.stringify({
        type: "item.completed",
        item: {
          type: "agent_message",
          text: `Review complete.\n${JSON.stringify({ comments: [{ body: "真实问题", path: "a.ts", line: 1 }] })}`,
        },
      }) + "\n";

      expect(reporter.reviewOutcomeFor(baseTask({ headSha: "abc123" }), [output])?.funnel)
        .toEqual({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 });
      expect(reporter.reviewOutcomeFor(
        baseTask({ trigger: "SLASH_FIX", headSha: "abc123" }),
        [output],
      )?.funnel).toEqual({ candidateBlocks: 0, parsedBlocks: 0, extractedComments: 0 });
    });

    it("matches what reportSuccess returns once GitLab succeeds", async () => {
      const seen: string[] = [];
      const reporter = reporterWith(seen, false);
      const task = baseTask({ headSha: "abc123" });

      const precomputed = reporter.reviewOutcomeFor(task, [badReview]);
      const returned = await reporter.reportSuccess(task, [badReview]);

      expect(precomputed?.funnel).toEqual(returned?.funnel);
      expect(precomputed?.parseFailure?.kind).toBe(returned?.parseFailure?.kind);
      expect(precomputed?.parseFailure?.details).toEqual(returned?.parseFailure?.details);
    });

    it("is still available when every GitLab write fails", async () => {
      const seen: string[] = [];
      const reporter = reporterWith(seen, true);
      const task = baseTask({ headSha: "abc123" });

      // The diagnostics are obtainable up front...
      const precomputed = reporter.reviewOutcomeFor(task, [badReview]);
      expect(precomputed?.parseFailure?.kind).toBe("schema");

      // ...even though the actual report is doomed.
      await expect(reporter.reportSuccess(task, [badReview])).rejects.toThrow(/503/);
    });

    it("returns undefined for triggers that never reach the review path", () => {
      const seen: string[] = [];
      const reporter = reporterWith(seen, false);

      expect(reporter.reviewOutcomeFor(
        baseTask({
          trigger: "MR_REVIEW_FOLLOWUP",
          payload: { reviewFollowup: { discussionId: "d-1", noteBody: "请修复" } },
        }),
        ["已修复。"],
      )).toBeUndefined();
      expect(reporter.reviewOutcomeFor(baseTask({ mergeRequest: undefined, issue: { iid: 3, title: "x" } }), ["x"]))
        .toBeUndefined();
      expect(seen).toEqual([]);
    });

    /**
     * a previous review review: non-review triggers that fall through to the
     * review-discussion path are not under the review prompt contract. An
     * approved plan implementation is REQUIRED to end with a fenced
     * `{"result":"fixed"}` block, which has no `comments`/`changeSummary` --
     * recording that healthy completion as a schema parse failure poisons the
     * task API and any alerting built on it. The funnel is still recorded.
     */
    it("does not record a parseFailure for non-review triggers completing per their own contract", () => {
      const seen: string[] = [];
      const reporter = reporterWith(seen, false);
      const fixedResult = JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "已修复。\n\n```json\n{\"result\":\"fixed\"}\n```" },
      }) + "\n";

      const outcome = reporter.reviewOutcomeFor(
        baseTask({ trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", headSha: "abc123" }),
        [fixedResult],
      );

      expect(outcome).toBeDefined();
      expect(outcome?.parseFailure).toBeUndefined();
      // The funnel stays visible: one candidate block, parsed, zero comments.
      expect(outcome?.funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 0 });

      // The identical payload on a genuine review trigger still records drift.
      const reviewOutcome = reporter.reviewOutcomeFor(baseTask({ headSha: "abc123" }), [fixedResult]);
      expect(reviewOutcome?.parseFailure?.kind).toBe("schema");
    });
  });

  it("updates an existing status note when the task carries a note id", async () => {
    const updates: Array<{ projectId: number | string; mergeRequestIid: number; noteId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => {
          throw new Error("unexpected create");
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        updateMergeRequestNote: async (request) => {
          updates.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(baseTask({ headSha: "abc123", statusNoteId: "1234" }), ["review complete"]);

    expect(updates).toHaveLength(1);
    expect(updates[0]?.noteId).toBe("1234");
    expect(updates[0]?.body).toContain("CI Agent 任务已完成");
    expect(updates[0]?.body).toContain("review complete");
  });

  it.each(["lost ACK", "different note body", "different note id", "explicit rejection"] as const)(
    "checks the exact updated review note only after transport uncertainty (%s)", async mode => {
      const route = "/api/v4/projects/1/merge_requests/7/notes/1234";
      const requests: Array<{ method?: string; path?: string }> = [];
      let visibleBody = "review queued";
      const server = createServer(async (request, response) => {
        requests.push({ method: request.method, path: request.url });
        if (request.url !== route) return response.writeHead(404).end();
        if (request.method === "PUT") {
          if (mode === "explicit rejection") return response.writeHead(403).end("forbidden");
          let body = "";
          for await (const chunk of request) body += String(chunk);
          if (mode === "lost ACK" || mode === "different note id") visibleBody = JSON.parse(body).body;
          // Model a committed update whose HTTP response never reaches the caller.
          return response.destroy();
        }
        if (request.method !== "GET") return response.writeHead(405).end();
        return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          id: mode === "different note id" ? 1235 : 1234, project_id: 1,
          noteable_iid: 7, noteable_type: "MergeRequest", body: visibleBody,
        }));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Cannot bind synthetic GitLab HTTP server");
        const client = new GitLabClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: "synthetic", requestTimeoutMs: 2_000 });
        const reporter = new GitLabReporter(client, "https://bot.example/tasks");
        const task = baseTask({ trigger: "SLASH_REVIEW", statusNoteId: "1234", headSha: "a".repeat(40) });
        const report = reporter.reportSuccess(task, ["normal review complete"]);
        if (mode === "lost ACK") {
          await report;
          expect(visibleBody).toContain("normal review complete");
          expect(visibleBody).toContain("CI Agent 任务已完成");
        } else {
          await expect(report).rejects.toThrow(mode === "explicit rejection" ? /403/u : /fetch failed/u);
          if (mode !== "different note id") expect(visibleBody).toBe("review queued");
        }
        expect(requests).toEqual(mode === "explicit rejection" ? [{ method: "PUT", path: route }] :
          [{ method: "PUT", path: route }, { method: "GET", path: route }]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    },
  );

  it("updates an existing status note for a suppressed terminal task without creating a new note", async () => {
    const updates: Array<{ projectId: number | string; mergeRequestIid: number; noteId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => {
          throw new Error("unexpected create");
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        updateMergeRequestNote: async (request) => {
          updates.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuppressedStatus(
      baseTask({ status: "SUPERSEDED", statusNoteId: "1234" }),
      {
        status: "SUPERSEDED",
        title: "CI Agent task superseded",
        lines: ["Superseded by newer merge request head."],
      },
    );

    expect(updates).toHaveLength(1);
    expect(updates[0]?.noteId).toBe("1234");
    expect(updates[0]?.body).toContain("CI Agent 任务已被取代");
    expect(updates[0]?.body).toContain("状态: `SUPERSEDED`");
  });

  it("writes merge request notes and includes the reviewed head sha", async () => {
    const calls: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          calls.push(request);
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(baseTask({ headSha: "abc123", lastReviewedSha: "abc123" }), ["review complete"]);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.mergeRequestIid).toBe(7);
    expect(calls[0]?.body).toContain("COMPLETED");
    expect(calls[0]?.body).toContain("abc123");
    expect(calls[0]?.body).toContain("https://bot.example/tasks/task-1");
  });

  it("writes issue notes for issue plan tasks", async () => {
    const calls: Array<{ projectId: number | string; issueIid: number; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => {
          throw new Error("unexpected MR note");
        },
        createIssueNote: async (request) => {
          calls.push(request);
        },
      },
      "https://bot.example/tasks/task-2",
    );

    await reporter.reportSuccess(
      baseTask({
        trigger: "ISSUE_ASSIGNED_PLAN",
        mergeRequest: undefined,
        issue: { iid: 22, title: "Need plan" },
      }),
      ["plan ready"],
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.issueIid).toBe(22);
    expect(calls[0]?.body).toContain("ISSUE_ASSIGNED_PLAN");
    expect(calls[0]?.body).toContain("plan ready");
  });

  it("updates existing issue status notes for issue plan task results", async () => {
    const creates: Array<{ projectId: number | string; issueIid: number; body: string }> = [];
    const updates: Array<{ projectId: number | string; issueIid: number; noteId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => {
          throw new Error("unexpected MR note");
        },
        createIssueNote: async (request) => {
          creates.push(request);
        },
        updateIssueNote: async (request) => {
          updates.push(request);
        },
      },
      "https://bot.example/tasks/task-2",
    );

    await reporter.reportSuccess(
      baseTask({
        trigger: "ISSUE_ASSIGNED_PLAN",
        mergeRequest: undefined,
        issue: { iid: 22, title: "Need plan" },
        statusNoteId: "987654321012",
      }),
      ["plan ready"],
    );

    expect(creates).toEqual([]);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      projectId: 1,
      issueIid: 22,
      noteId: "987654321012",
    });
    expect(updates[0]?.body).toContain("plan ready");
  });

  it("updates an existing status note for failed task results without creating a second note", async () => {
    const creates: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const updates: Array<{ projectId: number | string; mergeRequestIid: number; noteId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          creates.push(request);
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        updateMergeRequestNote: async (request) => {
          updates.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportFailure(
      baseTask({ status: "FAILED", statusNoteId: "1234" }),
      "Runner exited with code 1",
    );

    expect(creates).toEqual([]);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.noteId).toBe("1234");
    expect(updates[0]?.body).toContain("CI Agent 任务失败");
    expect(updates[0]?.body).toContain("Runner exited with code 1");
  });

  it.each(["ISSUE_PLAN_APPROVED_IMPLEMENTATION", "MR_FIX_PLAN_APPROVED_IMPLEMENTATION"] as const)(
    "explains that retrying %s requires a new comment in the existing failure note", trigger => {
      const body = formatGitLabTaskNote({ task: baseTask({ trigger, status: "FAILED" }), status: "FAILED",
        title: "CI Agent 任务失败", lines: ["Validation failed"], taskUrl: "https://bot.example/tasks/1" });
      expect(body).toContain("Validation failed");
      expect(body).toContain("新评论发送 `/plan approve`");
    },
  );

  it.each(["PENDING", "RUNNING", "COMPLETED", "FAILED", "CANCELLED"])("keeps the approved version on %s", status => {
    const pin = { artifactId: "approved-v1", planHash: "a".repeat(64), publicSourceUrl: "https://example.org/source.md?token=secret" };
    const task = baseTask({ trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
      payload: { approvedPlan: pin, runnerContextReuse: { previous: { plannotatorUrl: pin.publicSourceUrl } } } });
    const note = formatGitLabTaskNote({ task, status, title: status, taskUrl: "https://example.org/agent/?task=a" });
    expect(note).toContain("[已批准计划 · aaaaaaaa](https://example.org/agent/web/plans/approved-v1)");
    expect(note).not.toContain("/plan approve");
    const visible = taskForOperatorApi(task);
    expect(visible.approvedMrPlan?.archivePath).toBe("/web/plans/approved-v1");
    expect(JSON.stringify([note, visible])).not.toContain("token=secret");
  });

  it.each(["PENDING", "RUNNING", "COMPLETED", "FAILED", "CANCELLED"] as const)(
    "keeps the approved Issue version in the status note and task detail on %s", status => {
      const pin = { artifactId: "issue-v1", planHash: "b".repeat(64), publicSourceUrl: "https://example.org/source.md?token=fixture" };
      const task = baseTask({ trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", issue: { iid: 7 }, mergeRequest: undefined,
        status, payload: { approvedPlan: pin } });
      const note = formatGitLabTaskNote({ task, status, title: status, taskUrl: "https://example.org/agent/?task=a" });
      expect.soft(note).toContain("[已批准计划 · bbbbbbbb](https://example.org/agent/web/plans/issue-v1)");
      expect(note).not.toContain("token=fixture");
      if (status === "FAILED") expect(note).toContain("新评论发送 `/plan approve`");
      const visible = taskForOperatorApi(task);
      expect(visible.approvedMrPlan).toBeUndefined();
      expect(visible.payload).toMatchObject({ approvedPlan: pin });
      expect(visible.approvedIssuePlan).toEqual({
        artifactId: pin.artifactId, planHash: pin.planHash, archivePath: "/web/plans/issue-v1",
      });
    },
  );

  it.each(["dockerIssuePublication", "substrateIssueBranchPublication"])(
    "does not suggest retrying a failed Issue after recording %s", publication => {
      const task = baseTask({ trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", issue: { iid: 7 }, mergeRequest: undefined,
        status: "FAILED", payload: { approvedPlan: { artifactId: "issue-v1", planHash: "b".repeat(64) },
          [publication]: { headSha: "d".repeat(40) } } });
      const note = formatGitLabTaskNote({ task, status: task.status, title: "Failed", taskUrl: "https://example.org/tasks/1" });
      expect(note).toContain("核对目标分支和 Draft MR");
      expect(note).toContain("/web/plans/issue-v1");
      expect(note).not.toContain("/plan approve");
    },
  );

  it("does not substitute a different Issue archive when the approved version is missing", () => {
    const task = baseTask({ trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", issue: { iid: 7 }, mergeRequest: undefined,
      payload: { approvedPlan: { artifactId: "issue-v1" } } });
    const note = formatGitLabTaskNote({ task, status: "COMPLETED", title: "Done", taskUrl: "https://example.org/",
      logs: [agentLog("system", "Plan archive ready: https://example.org/web/plans/other; annotation: https://example.org/web/plannotator/other", 1)] });
    expect(note).not.toMatch(/已批准计划|\/web\/plans|\/web\/plannotator/);
  });

  it("writes bounded failure and auth notes through the digest formatter", async () => {
    const calls: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          calls.push(request);
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportFailure(
      baseTask({ status: "BLOCKED_AUTH" }),
      "Codex auth preflight failed: missing runner credentials.",
    );

    const body = calls[0]?.body ?? "";
    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body).toContain("状态: `BLOCKED_AUTH`");
    expect(body).toContain("Codex auth preflight failed: missing runner credentials.");
    expect(body).toContain("完整任务记录: https://bot.example/tasks/task-1/?task=task-1");
    expect(body).not.toContain("```text");
  });

  it("writes a concise transcript digest instead of raw Codex JSON logs", async () => {
    const calls: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          calls.push(request);
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(
      baseTask({ headSha: "abc123", lastReviewedSha: "abc123" }),
      [
        agentLog("stdout", JSON.stringify({ type: "thread.started", thread_id: "thread-1" }), 0),
        agentLog(
          "stdout",
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "command_execution",
              command: "pnpm test -- tests/reporter.test.ts",
              exit_code: 0,
              output: "PASS tests/reporter.test.ts\n2 passed",
            },
          }),
          1,
        ),
        agentLog(
          "stdout",
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "assistant_message",
              text: "Reviewed MR and found no blocking issues.",
            },
          }),
          2,
        ),
      ],
    );

    const body = calls[0]?.body ?? "";
    expect(body).toContain("Reviewed MR and found no blocking issues.");
    expect(body).toContain("#### 摘要");
    expect(body).not.toContain("pnpm test -- tests/reporter.test.ts");
    expect(body).toContain("完整任务记录: https://bot.example/tasks/task-1/?task=task-1");
    expect(body).not.toContain("```text");
    expect(body).not.toContain("\"thread.started\"");
    expect(body).not.toContain("PASS tests/reporter.test.ts\\n2 passed");
  });

  it("points a review screenshot to the existing task record without rewriting source paths", () => {
    const path = "sessions/96166e61-b2ef-46cf-8454-67528fa144cf/screenshots/a55e66e2-5939-4ea7-9a85-aa0e8a9e42bb.png";
    const changeSummary = "核对服务列表。截图已保存至任务产物 `" + path + "`。其余检查通过。修改 src/" + path;
    const log = agentLog("stdout", JSON.stringify({
      type: "item.completed", item: { type: "assistant_message", text: JSON.stringify({ changeSummary, comments: [] }) },
    }), 0);
    const note = formatGitLabTaskNote({
      task: baseTask({}), logs: [log], status: "COMPLETED", title: "Task completed", taskUrl: "https://bot.example/task",
    });
    expect(note).toContain("完整任务记录: https://bot.example/task");
    expect(note).toContain("核对服务列表。其余检查通过。修改 src/" + path);
    expect(note).toContain("「完整任务记录」的「录制」中查看截图");
    expect(note).not.toContain("截图已保存");
    expect(log.message).toContain("截图已保存至任务产物");
  });

  it("links the recording once for split screenshot and video evidence without modifying logs", () => {
    const changeSummary = "保留核验结果。\n`sessions/96166e61-b2ef-46cf-8454-67528fa144cf/`\n" +
      "- `screenshots/a55e66e2-5939-4ea7-9a85-aa0e8a9e42bb.png`\n- `videos/session.webm`";
    const byId = changeSummary.replace(/`sessions\/([^/]+)\/`/, "会话 `$1` 内的产物为");
    for (const text of [changeSummary, byId, JSON.stringify({ changeSummary, comments: [] }),
      JSON.stringify({ changeSummary: byId, comments: [] })]) {
      const log = agentLog("stdout", JSON.stringify({ type: "item.completed", item: { type: "assistant_message", text } }), 0);
      const note = formatGitLabTaskNote({
        task: baseTask({}), logs: [log], status: "COMPLETED", title: "Task completed", taskUrl: "https://bot.example/task",
      });
      expect(note).toContain("保留核验结果。");
      expect(note).toContain("「完整任务记录」的「录制」中查看截图和视频");
      expect(note).not.toMatch(/sessions\/|screenshots\/|videos\//);
      expect(log.message).toContain("videos/session.webm");
    }
  });

  it("formats structured review success with a clear pass result", async () => {
    const calls: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          calls.push(request);
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(
      baseTask({ headSha: "abc123", lastReviewedSha: "abc123" }),
      [
        agentLog(
          "stdout",
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "assistant_message",
              text: JSON.stringify({
                changeSummary: "本次变更补充状态 note 的 review 结论文案。",
                comments: [],
              }),
            },
          }),
          0,
        ),
      ],
    );

    const body = calls[0]?.body ?? "";
    expect(body).toContain("#### 变更摘要\n本次变更补充状态 note 的 review 结论文案。");
    expect(body).toContain("#### 审查结果\n无明显问题，审查通过。");
    expect(body).not.toContain("#### 摘要");
    expect(body).not.toContain("审查完成，未返回结构化审查评论。");
  });

  it("places issue plan artifact links next to the task record instead of notable events", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({ trigger: "ISSUE_PLAN_REVISED" }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      logs: [
        agentLog(
          "stdout",
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "assistant_message",
              text: "计划已生成。",
            },
          }),
          0,
        ),
        agentLog(
          "system",
          "Plan archive ready: https://bot.example/web/plans/artifact-1; annotation: https://plannotator.example/a/plan (plan hash abc123)",
          1,
        ),
      ],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toContain([
      "- 完整任务记录: https://bot.example/tasks/task-1",
      "- 计划哈希: `abc123`",
      "- 计划归档: https://bot.example/web/plans/artifact-1",
      "- 批注链接: https://plannotator.example/a/plan",
    ].join("\n"));
    expect(note).not.toContain("#### 重要事件");
    expect(note).not.toContain("- system: Plan archive ready");
    expect(note).not.toContain("/plan approve");
  });

  it("links the read-only AGY Issue plan without offering annotation or approval", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({ trigger: "ISSUE_ASSIGNED_PLAN", agent: "addon-agy", mergeRequest: undefined,
        issue: { iid: 7, title: "Plan rollout" }, command: { kind: "issue-plan", agent: "addon-agy" } }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      logs: [agentLog("system", "Plan archive ready: https://bot.example/web/plans/first; annotation: https://example.test/review (plan hash abc123)", 0)],
      taskUrl: "https://bot.example/tasks/task-1",
    });
    expect(note).toContain("AGY 只读计划");
    expect(note).toContain("https://bot.example/web/plans/first");
    expect(note).not.toMatch(/\/plan approve|批注链接|example\.test\/review/);
  });

  it.each(["MR_FIX_PLAN", "MR_FIX_PLAN_REVISED"] as const)(
    "includes the approval next step for completed %s artifacts",
    (trigger) => {
      const note = formatGitLabTaskNote({
        task: baseTask({ trigger }),
        status: "COMPLETED",
        title: "CI Agent task completed",
        logs: [
          agentLog(
            "system",
            "Plan archive ready: https://bot.example/web/plans/artifact-1; annotation: https://plannotator.example/a/plan (plan hash abc123)",
            0,
          ),
        ],
        taskUrl: "https://bot.example/tasks/task-1",
      });

      expect(note).toContain([
        "- 完整任务记录: https://bot.example/tasks/task-1",
        "- 计划哈希: `abc123`",
        "- 计划归档: https://bot.example/web/plans/artifact-1",
        "- 批注链接: https://plannotator.example/a/plan",
        "- 下一步: 审阅计划后使用 `/plan approve` 审批。",
      ].join("\n"));
    },
  );

  it.each([
    ["failed plan", "MR_FIX_PLAN", "FAILED", [
      agentLog(
        "system",
        "Plan archive ready: https://bot.example/web/plans/artifact-1; annotation: https://plannotator.example/a/plan (plan hash abc123)",
        0,
      ),
    ]],
    ["plan without an artifact", "MR_FIX_PLAN", "COMPLETED", []],
    ["non-plan task", "MR_ASSIGNED_REVIEW", "COMPLETED", [
      agentLog(
        "system",
        "Plan archive ready: https://bot.example/web/plans/artifact-1; annotation: https://plannotator.example/a/plan (plan hash abc123)",
        0,
      ),
    ]],
  ] as const)("omits the approval next step for a %s", (_caseName, trigger, status, logs) => {
    const note = formatGitLabTaskNote({
      task: baseTask({ trigger }),
      status,
      title: "CI Agent task completed",
      logs: [...logs],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).not.toContain("/plan approve");
  });

  it.each(["", "/base"])("uses the recoverable Plannotator page for historical fallback annotation links with base path %s", (basePath) => {
    const publicBaseUrl = `https://bot.example${basePath}`;
    const note = formatGitLabTaskNote({
      task: baseTask({ trigger: "ISSUE_PLAN_REVISED" }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      logs: [
        agentLog(
          "system",
          `Plan archive ready: ${publicBaseUrl}/web/plans/artifact-1; annotation fallback to source URL: https://plans.example/source/artifact-1; reason: Plannotator annotate failed (plan hash abc123, artifact artifact-1)`,
          0,
        ),
      ],
      taskUrl: `${publicBaseUrl}/tasks/task-1`,
    });

    expect(note).toContain([
      `- 完整任务记录: ${publicBaseUrl}/tasks/task-1`,
      "- 计划哈希: `abc123`",
      `- 计划归档: ${publicBaseUrl}/web/plans/artifact-1`,
      `- 批注链接: ${publicBaseUrl}/web/plannotator/artifact-1/`,
    ].join("\n"));
    expect(note).not.toContain("#### 重要事件");
    expect(note).not.toContain("- system: Plan archive ready");
    expect(note).not.toContain("https://plans.example/source/artifact-1");
  });

  it("surfaces native resume fallback warnings in successful task notes", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({
        payload: {
          runnerContextReuse: {
            inheritContext: true,
            target: "mr_fix_plan",
            nativeResume: {
              attempted: true,
              succeeded: false,
              failedReason: "No Codex exec session found",
              fallbackUsed: true,
            },
          },
        },
      }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: ["done"],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toContain("- 警告: 原生 resume 失败，已回退为普通执行。原因: No Codex exec session found");
  });

  it("includes token usage totals in successful task notes", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({}),
      status: "COMPLETED",
      title: "CI Agent task completed",
      baselineLogs: [
        agentLog("stdout", JSON.stringify({
          type: "turn.completed",
          thread_id: "session-1",
          usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
        }), 0),
      ],
      logs: [
        agentLog("stdout", JSON.stringify({
          type: "turn.completed",
          thread_id: "session-1",
          usage: { input_tokens: 80, output_tokens: 35, cached_input_tokens: 10, total_tokens: 115 },
        }), 1),
      ],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toContain("#### Token 消耗");
    expect(note).toContain("- 合计: input 30 / output 15 / cached 10 / total 45");
    expect(note).toContain("- turn.completed: input 30 / output 15 / cached 10 / total 45");
  });

  it("does not surface native resume warnings after successful native resume", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({
        payload: {
          runnerContextReuse: {
            inheritContext: true,
            target: "mr_fix_plan",
            nativeResume: {
              attempted: true,
              succeeded: true,
              sessionId: "session-123",
              fallbackUsed: false,
            },
          },
        },
      }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: ["done"],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).not.toContain("原生 resume 失败");
  });

  it("keeps legacy fallback issue plan annotation events visible when no fallback URL can be extracted", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({ trigger: "ISSUE_PLAN_REVISED" }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      logs: [
        agentLog(
          "system",
          "Plan archive ready: https://bot.example/web/plans/artifact-1; annotation fallback to source URL: Plannotator annotate failed (plan hash abc123, artifact artifact-1)",
          0,
        ),
      ],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toContain("- 计划归档: https://bot.example/web/plans/artifact-1");
    expect(note).not.toContain("- 批注链接:");
    expect(note).toContain("#### 重要事件");
    expect(note).toContain("- system: Plan archive ready: https://bot.example/web/plans/artifact-1; annotation fallback to source URL: Plannotator annotate failed");
  });

  describe("重要事件 cleaning", () => {
    // Shapes copied from a real review note: CodeGraph's colour progress bar,
    // redrawn with "erase line", cut into log rows at arbitrary byte counts.
    const frame = "\u001b[38;2;160;100;9m\u001b[1m█\u001b[38;2;160;100;9m\u001b[1m█\u001b[0m\u001b[2m░░░░░░\u001b[0m  26%\u001b[K\u001b[2m│\u001b[0m  \u001b[38;2;184;124;16m\u001b[1m✶\u001b[0m Parsing code  ";

    it.each([
      ["a full screen of progress frames", frame.repeat(4)],
      ["a row cut inside a colour code", `38;2;160;100;9m${frame.repeat(2)}`],
      ["a row cut inside a UTF-8 glyph and an SGR suffix", `5m\u001b[1m\ufffd\ufffd░\u001b[0m  31%`],
      ["carriage-return spinner frames", "⠋ 12%\r⠙ 13%\r⠹ 14%\r"],
      ["a screen that ends on the spinner and phase", `${frame}\u001b[K\u001b[2m│\u001b[0m  \u001b[1m✻\u001b[0m Parsing code`],
    ])("drops %s", (_name, message) => {
      expect(notableEventText(message)).toBe("");
    });

    it("keeps readable text, without escape sequences or control bytes", () => {
      expect(notableEventText("\u001b[31merror:\u001b[0m index failed\u0007\r⠋ 26%")).toBe("error: index failed");
      expect(notableEventText("ci-agent runner: codegraph refresh failed in /work-1; continuing without refreshed index"))
        .toBe("ci-agent runner: codegraph refresh failed in /work-1; continuing without refreshed index");
      expect(notableEventText("5m elapsed")).toBe("5m elapsed");
      expect(notableEventText("released 2026-11-23")).toBe("released 2026-11-23");
      expect(notableEventText("same\nsame\nnext")).toBe("same\nnext");
    });

    it("fills 重要事件 with readable events only, leaving the selection rule itself alone", () => {
      const note = formatGitLabTaskNote({
        task: baseTask({}),
        status: "COMPLETED",
        title: "CI Agent task completed",
        logs: [
          agentLog("stderr", "warning: early readable event\n", 0),
          agentLog("stderr", frame.repeat(3), 1),
          agentLog("stderr", `38;2;160;100;9m${frame.repeat(3)}`, 2),
          agentLog("stderr", `\u001b[1m█\u001b[0m  31%`, 3),
          agentLog("stderr", "\nci-agent runner: codegraph refresh failed in /work-1001-mr-368; continuing without refreshed index\n", 4),
          agentLog("system", "Task completed", 5),
        ],
        taskUrl: "https://bot.example/tasks/task-1",
      });
      const events = note.slice(note.indexOf("#### 重要事件"));
      expect(events).toContain("warning: early readable event");
      expect(events).toContain("ci-agent runner: codegraph refresh failed in /work-1001-mr-368; continuing without refreshed index");
      expect(events).toContain("- system: Task completed");
      expect(events).not.toContain("\u001b");
      expect(events).not.toMatch(/[█░]|Parsing code|38;2;/);
      expect(events).not.toContain("前面还有");
    });
  });

  it("omits command execution lists and raw command output from GitLab notes", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({}),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: [
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "command_execution",
            command: "pnpm test -- tests/reporter.test.ts",
            exit_code: 0,
            output: "raw-output\n".repeat(80_000),
          },
        }),
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "assistant_message",
            text: "The test suite passed after transcript rendering was added.",
          },
        }),
      ],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note.length).toBeLessThanOrEqual(60_000);
    expect(note).toContain("完整任务记录: https://bot.example/tasks/task-1");
    expect(note).toContain("The test suite passed after transcript rendering was added.");
    expect(note).not.toContain("#### Commands");
    expect(note).not.toContain("pnpm test -- tests/reporter.test.ts");
    expect(note).not.toContain("raw-output\nraw-output\nraw-output");
    expect(note).not.toContain("raw-output\\nraw-output\\nraw-output");
  });

  it.each(["accepted", "position rejected", "other rejection", "lost acknowledgement"] as const)(
    "retries positioned findings only when GitLab explicitly rejects their position (%s)", async mode => {
      const mr = "/api/v4/projects/1/merge_requests/7";
      const requests: Array<{ body: string; position?: unknown }> = [];
      let visible = 0;
      const server = createServer(async (request, response) => {
        const reply = (status: number, body: unknown) =>
          response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
        if (request.method === "GET" && request.url === mr) {
          return reply(200, { diff_refs: { base_sha: "b", start_sha: "s", head_sha: "h" } });
        }
        if (request.method === "PUT" && request.url === `${mr}/notes/1234`) {
          request.resume();
          return reply(200, {});
        }
        if (request.method !== "POST" || request.url !== `${mr}/discussions`) return reply(404, {});
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const finding = JSON.parse(body);
        requests.push(finding);
        if (requests.length === 1 && mode === "position rejected") {
          return reply(400, { message: "Note {:line_code=>[\"can't be blank\"]}" });
        }
        if (requests.length === 1 && mode === "other rejection") {
          return reply(400, { message: { note: ["can't be blank"] } });
        }
        visible++;
        if (requests.length === 1 && mode === "lost acknowledgement") return response.destroy();
        return reply(201, { id: "synthetic-discussion", notes: [{ id: 42 }] });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Cannot bind synthetic GitLab HTTP server");
        const client = new GitLabClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: "synthetic", requestTimeoutMs: 2_000 });
        const reporter = new GitLabReporter(client, "https://bot.example/tasks");
        const message = JSON.stringify({ changeSummary: "summary", comments: [
          { category: "issue", severity: "High", title: "Synthetic finding", body: "finding", path: "src/a.ts", line: 3 },
        ] });
        const outcome = await reporter.reportSuccess(baseTask({ headSha: "h", statusNoteId: "1234" }), [
          agentLog("stdout", JSON.stringify({ type: "item.completed", item: { type: "assistant_message", text: message } }), 0),
        ]);
        expect(requests[0]?.position).toBeDefined();
        expect(requests).toHaveLength(mode === "position rejected" ? 2 : 1);
        if (mode === "position rejected") {
          expect(requests[1]?.position).toBeUndefined();
          expect(requests[1]?.body).toBe(requests[0]?.body);
        }
        expect(visible).toBe(mode === "other rejection" ? 0 : 1);
        expect(outcome?.findingDiscussions).toHaveLength(mode === "accepted" || mode === "position rejected" ? 1 : 0);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    },
  );

  it("records the GitLab discussion of every published comment for the review view", async () => {
    let next = 0;
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => undefined,
        createIssueNote: async () => undefined,
        createMergeRequestDiscussion: async (request) => {
          next += 1;
          if (request.position) {
            // An outdated position fails; the reporter retries without one.
            throw new GitLabRequestError(400, JSON.stringify({ message: { position: ["is invalid"] } }));
          }
          return next === 3 ? undefined : { id: `disc-${next}`, notes: [{ id: 100 + next }] };
        },
        getMergeRequest: async () => ({ diff_refs: { base_sha: "b", start_sha: "s", head_sha: "h" } }),
      },
      "https://bot.example",
    );
    const message = JSON.stringify({
      changeSummary: "摘要",
      comments: [
        { category: "issue", severity: "High", title: "A", body: "a", path: "src/a.ts", line: 3 },
        { category: "suggestion", severity: "Low", title: "B", body: "b" },
      ],
    });

    const outcome = await reporter.reportSuccess(
      baseTask({
        headSha: "h",
        mergeRequest: { iid: 7, sourceBranch: "f", targetBranch: "main", webUrl: "https://gitlab.example/g/p/-/merge_requests/7" },
      }),
      [agentLog("stdout", JSON.stringify({ type: "item.completed", item: { type: "assistant_message", text: message } }), 0)],
    );

    // Comment 0: positioned call fails (call 1), unpositioned retry succeeds (call 2).
    // Comment 1: call 3 returns nothing, so it has no recorded discussion.
    expect(outcome?.findingDiscussions).toEqual([
      { findingIndex: 0, discussionId: "disc-2", noteUrl: "https://gitlab.example/g/p/-/merge_requests/7#note_102" },
    ]);
  });

  it("renders the review view link right under the task record link", async () => {
    const notes: string[] = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          notes.push(request.body);
        },
        createIssueNote: async () => undefined,
      },
      "https://agent.example",
    );
    await reporter.reportSuccess(baseTask({ headSha: "h" }), ["done"], {
      reviewViewUrl: "https://agent.example/reviews/view-1",
    });
    expect(notes[0]).toContain(
      "- 完整任务记录: https://agent.example/?task=task-1\n- 审查视图: https://agent.example/reviews/view-1",
    );

    const withoutLink = formatGitLabTaskNote({
      task: baseTask({}),
      status: "COMPLETED",
      title: "CI Agent 任务已完成",
      lines: ["done"],
      taskUrl: "https://agent.example/?task=task-1",
    });
    expect(withoutLink).not.toContain("审查视图");
  });

  it("posts explicit JSON comments as inline MR discussions and global MR threads", async () => {
    const notes: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const discussions: CreateMergeRequestDiscussionRequest[] = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          notes.push(request);
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussion: async (request) => {
          discussions.push(request);
        },
        getMergeRequest: async () => ({
          diff_refs: {
            base_sha: "base-sha",
            start_sha: "start-sha",
            head_sha: "head-sha",
          },
        }),
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(
      baseTask({ headSha: "head-sha", lastReviewedSha: "head-sha" }),
      [
        agentLog(
          "stdout",
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "assistant_message",
              text: JSON.stringify({
                changeSummary: "本 MR 调整 Docker 镜像构建参数和发布说明文案。",
                comments: [
                  {
                    category: "issue",
                    severity: "Medium",
                    title: "APK_MIRROR_SOURCE values containing / break the Docker build",
                    body: "Dockerfile uses / as the sed delimiter while injecting a build arg.",
                    path: "Dockerfile",
                    line: 10,
                  },
                  {
                    category: "suggestion",
                    severity: "Low",
                    title: "Global release note is noisy",
                    body: "This applies to the whole MR and does not map to a diff line.",
                  },
                ],
              }),
            },
          }),
          0,
        ),
      ],
    );

    expect(notes).toHaveLength(1);
    expect(notes[0]?.body).toContain("#### 变更摘要\n本 MR 调整 Docker 镜像构建参数和发布说明文案。");
    expect(notes[0]?.body).toContain("#### 审查结果");
    expect(notes[0]?.body).toContain("审查完成，共 2 条结构化审查评论。");
    expect(notes[0]?.body).toContain("- 问题 · 中：APK_MIRROR_SOURCE");
    expect(notes[0]?.body).toContain("- 建议 · 低：Global release note is noisy");
    expect(notes[0]?.body).not.toContain("\"comments\"");
    expect(discussions).toHaveLength(2);
    expect(discussions[0]).toMatchObject({
      projectId: 1,
      mergeRequestIid: 7,
      position: {
        baseSha: "base-sha",
        startSha: "start-sha",
        headSha: "head-sha",
        oldPath: "Dockerfile",
        newPath: "Dockerfile",
        newLine: 10,
      },
    });
    expect(discussions[0]?.body).toContain("问题 · 中：APK_MIRROR_SOURCE");
    expect(discussions[0]?.body).toContain("ci-agent:comment-kind=review");
    expect(discussions[0]?.body).toContain("trigger=MR_ASSIGNED_REVIEW");
    expect(discussions[1]?.position).toBeUndefined();
    expect(discussions[1]?.body).toContain("建议 · 低：Global release note is noisy");
    expect(discussions[1]?.body).toContain("ci-agent:comment-kind=review");
  });

  it("replies in Chinese to the source review discussion after follow-up success", async () => {
    const replies: Array<{ projectId: number | string; mergeRequestIid: number; discussionId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => undefined,
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussionNote: async (request) => {
          replies.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(
      baseTask({
        trigger: "MR_REVIEW_FOLLOWUP",
        payload: {
          reviewFollowup: {
            discussionId: "discussion-1",
            noteId: "987",
            noteBody: "请处理这个边界情况。",
            authorUsername: "alice",
          },
        },
      }),
      ["已修改边界条件处理并通过测试。"],
    );

    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      projectId: 1,
      mergeRequestIid: 7,
      discussionId: "discussion-1",
    });
    expect(replies[0]?.body).toContain("CI Agent 已完成 review 建议跟进");
    expect(replies[0]?.body).toContain("ci-agent:comment-kind=followup-fix");
    expect(replies[0]?.body).toContain("result=fixed");
    expect(replies[0]?.body).toContain("已修改边界条件处理并通过测试。");
    expect(replies[0]?.body).toContain("完整任务记录");
    expect(replies[0]?.body).not.toContain("CI Agent 已处理 review 建议");
    expect(replies[0]?.body).not.toContain("Full task transcript");
  });

  it("replies with a Chinese no-handle reason when review follow-up fails", async () => {
    const replies: Array<{ projectId: number | string; mergeRequestIid: number; discussionId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => undefined,
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussionNote: async (request) => {
          replies.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportFailure(
      baseTask({
        trigger: "MR_REVIEW_FOLLOWUP",
        status: "FAILED",
        payload: {
          reviewFollowup: {
            discussionId: "discussion-1",
            noteId: "987",
            noteBody: "请处理这个边界情况。",
            authorUsername: "alice",
          },
        },
      }),
      "Runner exited with code 1",
    );

    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toContain("CI Agent 未能处理 review 建议");
    expect(replies[0]?.body).toContain("ci-agent:comment-kind=followup-fix");
    expect(replies[0]?.body).toContain("result=failed");
    expect(replies[0]?.body).toContain("Runner exited with code 1");
    expect(replies[0]?.body).toContain("完整任务记录");
  });

  it("marks a completed review follow-up as refused when the final summary refuses the fix", async () => {
    const replies: Array<{ projectId: number | string; mergeRequestIid: number; discussionId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => undefined,
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussionNote: async (request) => {
          replies.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(
      baseTask({
        trigger: "MR_REVIEW_FOLLOWUP",
        payload: {
          reviewFollowup: {
            discussionId: "discussion-1",
            noteBody: "请处理这个边界情况。",
          },
        },
      }),
      ["拒绝修复: 该建议会破坏兼容性。"],
    );

    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toContain("ci-agent:comment-kind=followup-fix");
    expect(replies[0]?.body).toContain("result=refused");
    expect(replies[0]?.body).toContain("拒绝修复");
  });

  it("replies only to the source discussion for MR auto-fix discussion triggers", async () => {
    const notes: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const replies: Array<{ projectId: number | string; mergeRequestIid: number; discussionId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          notes.push(request);
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussionNote: async (request) => {
          replies.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(
      baseTask({
        trigger: "MR_AUTO_FIX",
        payload: {
          autoFix: {
            source: {
              kind: "discussion",
              discussionId: "discussion-2",
              noteId: "654",
              noteBody: "请统一处理这些 review comments。",
              authorUsername: "alice",
            },
          },
        },
      }),
      ["已修复: 已综合处理评论并推送。"],
    );

    expect(notes).toEqual([]);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      projectId: 1,
      mergeRequestIid: 7,
      discussionId: "discussion-2",
    });
    expect(replies[0]?.body).toContain("CI Agent 已完成自动修复");
    expect(replies[0]?.body).toContain("ci-agent:comment-kind=auto-fix-result");
    expect(replies[0]?.body).toContain("trigger=MR_AUTO_FIX");
    expect(replies[0]?.body).toContain("result=fixed");
    expect(replies[0]?.body).toContain("请统一处理这些 review comments。");
  });

  it("replies to every aggregated MR auto-fix discussion source", async () => {
    const notes: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const replies: Array<{ projectId: number | string; mergeRequestIid: number; discussionId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          notes.push(request);
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussionNote: async (request) => {
          replies.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(
      baseTask({
        trigger: "MR_AUTO_FIX",
        payload: {
          autoFix: {
            source: {
              kind: "discussion",
              discussionId: "discussion-1",
              noteId: "745571",
              noteBody: "这里需要返回上一层吗",
              authorUsername: "alice",
            },
            sources: [
              {
                kind: "discussion",
                discussionId: "discussion-1",
                noteId: "745571",
                noteBody: "这里需要返回上一层吗",
                authorUsername: "alice",
              },
              {
                kind: "discussion",
                discussionId: "discussion-2",
                noteId: "745572",
                noteBody: "能这么`??`吗？",
                authorUsername: "bob",
              },
            ],
          },
        },
      }),
      ["已修复: 已综合处理两个评论。"],
    );

    expect(notes).toEqual([]);
    expect(replies.map((reply) => reply.discussionId)).toEqual(["discussion-1", "discussion-2"]);
    expect(replies[0]?.body).toContain("聚合评论数: 2");
    expect(replies[0]?.body).toContain("这里需要返回上一层吗");
    expect(replies[1]?.body).toContain("聚合评论数: 2");
    expect(replies[1]?.body).toContain("能这么`??`吗？");
  });

  it("uses the MR-level status note for MR auto-fix note triggers", async () => {
    const notes: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const replies: Array<{ projectId: number | string; mergeRequestIid: number; discussionId: number | string; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          notes.push(request);
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussionNote: async (request) => {
          replies.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(
      baseTask({
        trigger: "MR_AUTO_FIX",
        payload: {
          autoFix: {
            source: {
              kind: "note",
              noteId: "655",
              noteBody: "请处理 MR 评论。",
              authorUsername: "bob",
            },
          },
        },
      }),
      ["已修复: 已处理并推送。"],
    );

    expect(replies).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      projectId: 1,
      mergeRequestIid: 7,
    });
    expect(notes[0]?.body).toContain("CI Agent 任务已完成");
    expect(notes[0]?.body).toContain("trigger=MR_AUTO_FIX");
    expect(notes[0]?.body).toContain("已修复: 已处理并推送。");
  });

  it("surfaces review follow-up discussion reply failures for report retry", async () => {
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => undefined,
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussionNote: async () => {
          throw new Error("GitLab discussion reply failed");
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await expect(reporter.reportSuccess(
      baseTask({
        trigger: "MR_REVIEW_FOLLOWUP",
        payload: {
          reviewFollowup: {
            discussionId: "discussion-1",
            noteId: "987",
            noteBody: "请处理这个边界情况。",
            authorUsername: "alice",
          },
        },
      }),
      ["已修改边界条件处理并通过测试。"],
    )).rejects.toThrow("GitLab discussion reply failed");
  });

  it("uses Chinese controlled text for structured review discussion wrappers", async () => {
    const discussions: CreateMergeRequestDiscussionRequest[] = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => undefined,
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussion: async (request) => {
          discussions.push(request);
        },
        getMergeRequest: async () => ({
          diff_refs: {
            base_sha: "base-sha",
            start_sha: "start-sha",
            head_sha: "head-sha",
          },
        }),
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(
      baseTask({ headSha: "head-sha", lastReviewedSha: "head-sha" }),
      [
        agentLog(
          "stdout",
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "assistant_message",
              text: JSON.stringify({
                comments: [
                  {
                    severity: "Medium",
                    title: "空值处理缺失",
                    body: "这里会在空输入时抛出异常。",
                    path: "apps/server/src/reporter.ts",
                    line: 10,
                  },
                ],
              }),
            },
          }),
          0,
        ),
      ],
    );

    expect(discussions).toHaveLength(1);
    expect(discussions[0]?.body).toContain("中：空值处理缺失");
    expect(discussions[0]?.body).toContain("[完整任务记录]");
    expect(discussions[0]?.body).not.toContain("Medium:");
    expect(discussions[0]?.body).not.toContain("[Full task transcript]");
  });

  it("posts fenced JSON findings with location objects as inline MR discussions", async () => {
    const discussions: CreateMergeRequestDiscussionRequest[] = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => undefined,
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussion: async (request) => {
          discussions.push(request);
        },
        getMergeRequest: async () => ({
          diff_refs: {
            base_sha: "base-sha",
            start_sha: "start-sha",
            head_sha: "head-sha",
          },
        }),
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(
      baseTask({ headSha: "head-sha", lastReviewedSha: "head-sha" }),
      [
        agentLog(
          "stdout",
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "assistant_message",
              text: [
                "Review comments:",
                "",
                "```json",
                JSON.stringify({
                  findings: [
                    {
                      severity: "Bug",
                      title: "`resolveFiles` never receives the prompt answers it advertises.",
                      body: "`ResolveFilesContext` exposes `prompt`, but `processTemplates()` only forwards `mode`.",
                      location: {
                        path: "/work/src/utils/process-template.ts",
                        line: "179",
                      },
                    },
                    {
                      severity: "Nit",
                      title: "模板描述可以更准确",
                      body: "这条旧格式 nit 应该显示为分类，而不是影响程度。",
                      location: {
                        path: "/work/src/utils/process-template.ts",
                        line: "180",
                      },
                    },
                  ],
                }),
                "```",
              ].join("\n"),
            },
          }),
          0,
        ),
      ],
    );

    expect(discussions).toHaveLength(2);
    expect(discussions[0]).toMatchObject({
      projectId: 1,
      mergeRequestIid: 7,
      position: {
        baseSha: "base-sha",
        startSha: "start-sha",
        headSha: "head-sha",
        oldPath: "src/utils/process-template.ts",
        newPath: "src/utils/process-template.ts",
        newLine: 179,
      },
    });
    expect(discussions[0]?.body).toContain("问题：`resolveFiles` never receives");
    expect(discussions[1]?.body).toContain("细节：模板描述可以更准确");
  });

  it("keeps old structured review payloads compatible while using category when present", () => {
    const comments = extractReviewCommentsFromMessage([
      "```json",
      JSON.stringify({
        comments: [
          {
            category: "question",
            severity: "Low",
            title: "需要确认兼容策略",
            body: "这里依赖调用方继续传入旧字段。",
            path: "apps/server/src/reporter.ts",
            line: 12,
          },
          {
            severity: "Warning",
            body: "旧格式仍然只有 severity 和 body。",
            file: "apps/server/src/prompts.ts",
            new_line: "34",
          },
          {
            category: "bug",
            severity: "High",
            body: "bug 是分类别名，不是严重程度。",
          },
          {
            category: "nit",
            body: "nit 是分类别名，不是严重程度。",
          },
        ],
      }),
      "```",
    ].join("\n"));

    expect(comments).toEqual([
      expect.objectContaining({
        category: "question",
        severity: "Low",
        title: "需要确认兼容策略",
        location: { path: "apps/server/src/reporter.ts", line: 12 },
      }),
      expect.objectContaining({
        category: undefined,
        severity: "Warning",
        body: "旧格式仍然只有 severity 和 body。",
        location: { path: "apps/server/src/prompts.ts", line: 34 },
      }),
      expect.objectContaining({
        category: "issue",
        severity: "High",
        body: "bug 是分类别名，不是严重程度。",
      }),
      expect.objectContaining({
        category: "nitpick",
        severity: undefined,
        body: "nit 是分类别名，不是严重程度。",
      }),
    ]);
  });

  it("passes through unknown review categories and severities in summaries and discussions", async () => {
    const notes: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const discussions: CreateMergeRequestDiscussionRequest[] = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          notes.push(request);
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        createMergeRequestDiscussion: async (request) => {
          discussions.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuccess(
      baseTask({ headSha: "head-sha", lastReviewedSha: "head-sha" }),
      [
        agentLog(
          "stdout",
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "assistant_message",
              text: JSON.stringify({
                comments: [
                  {
                    category: "perf",
                    severity: "blocker",
                    title: "缓存失效范围过大",
                    body: "这个全局失效会拖慢所有 MR review。",
                  },
                ],
              }),
            },
          }),
          0,
        ),
      ],
    );

    expect(notes[0]?.body).toContain("perf · blocker：缓存失效范围过大");
    expect(discussions[0]?.body).toContain("perf · blocker：缓存失效范围过大");
  });

  it("summarizes empty structured review payloads instead of showing raw JSON", async () => {
    const notes: Array<{ projectId: number | string; mergeRequestIid: number; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          notes.push(request);
        },
        createMergeRequestDiscussion: async () => { throw new Error("unexpected finding"); },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
      },
      "https://bot.example/tasks/task-1",
    );

    const outcome = await reporter.reportSuccess(
      baseTask({ headSha: "a".repeat(40) }),
      [
        agentLog(
          "stdout",
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "assistant_message",
              text: JSON.stringify({ changeSummary: "本 MR 只调整文档说明，没有需要发起 discussion 的问题。", comments: [] }),
            },
          }),
          0,
        ),
      ],
    );

    expect(outcome?.findingDiscussions).toEqual([]);
    const body = notes[0]?.body ?? "";
    expect(body.split("\n")[1]).toBe(`<!-- ci-agent:review-result=empty task=task-1 head=${"a".repeat(40)} -->`);
    expect(body).toContain("#### 变更摘要\n本 MR 只调整文档说明，没有需要发起 discussion 的问题。");
    expect(body).toContain("#### 审查结果\n无明显问题，审查通过。");
    expect(body).not.toContain("审查完成，未返回结构化审查评论。");
    expect(body).not.toContain("{\"comments\":[]}");
  });

  it("does not semantically parse natural-language findings into comments", () => {
    expect(extractReviewCommentsFromMessage([
      "Findings",
      "",
      "Medium: direct Dockerfile builds now silently produce invalid APK repositories",
      "Dockerfile declares ARG APK_MIRROR_SOURCE without a default. With no arg, line 10 rewrites Alpine URLs.",
    ].join("\n"))).toEqual([]);
  });

  it("extracts review comments only from explicit JSON payloads", () => {
    const comments = extractReviewCommentsFromMessage([
      "### Warnings",
      "",
      "```json",
      JSON.stringify({
        comments: [
          {
            severity: "Warning",
            body: "The naming rule does not match this repo.",
            path: ".labmate/micro-frontend-agent-template.md",
            line: 200,
          },
          {
            severity: "Nit",
            body: "The template claims HTTP/2 support that nginx.conf does not configure.",
            file: ".labmate/micro-frontend-agent-template.md",
            new_line: "225",
          },
        ],
      }),
      "```",
    ].join("\n"));

    expect(comments).toEqual([
      expect.objectContaining({
        severity: "Warning",
        location: { path: ".labmate/micro-frontend-agent-template.md", line: 200 },
        body: "The naming rule does not match this repo.",
      }),
      expect.objectContaining({
        category: "nitpick",
        severity: undefined,
        location: { path: ".labmate/micro-frontend-agent-template.md", line: 225 },
        body: "The template claims HTTP/2 support that nginx.conf does not configure.",
      }),
    ]);
  });

  it("does not parse jsonc fences as explicit review comments", () => {
    expect(extractReviewCommentsFromMessage([
      "```jsonc",
      JSON.stringify({
        comments: [
          {
            body: "This should be ignored because JSONC is not supported.",
            path: "src/example.ts",
            line: 12,
          },
        ],
      }),
      "```",
    ].join("\n"))).toEqual([]);
  });

  it("keeps the truncation marker inside the GitLab note cap for near-limit digests", () => {
    for (const fillerLength of [60_000, 60_500, 60_999]) {
      const note = formatGitLabTaskNote({
        task: baseTask({}),
        status: "COMPLETED",
        title: "CI Agent task completed",
        lines: [
          JSON.stringify({
            type: "item.completed",
            item: {
              type: "command_execution",
              command: "pnpm test -- tests/reporter.test.ts",
              exit_code: 0,
              output: "raw-output\n".repeat(80_000),
            },
          }),
        ],
        taskUrl: `https://bot.example/tasks/task-1/${"x".repeat(fillerLength)}`,
      });

      expect(note.length).toBeLessThanOrEqual(60_000);
      expect(note).toContain("输出已截断");
    }
  });

  it("truncates long note bodies", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({}),
      status: "COMPLETED",
      title: "Result",
      lines: ["x".repeat(70_000)],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note.length).toBeLessThanOrEqual(60_000);
    expect(note).toContain("输出已截断");
  });

  it("formats policy violation status in task notes", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({
        trigger: "ISSUE_ASSIGNED_PLAN",
        status: "COMPLETED_WITH_POLICY_VIOLATION",
        mergeRequest: undefined,
        issue: { iid: 22, title: "Need plan" },
      }),
      status: "COMPLETED_WITH_POLICY_VIOLATION",
      title: "CI Agent task completed with policy warning",
      lines: ["Plan captured before workspace mutation was detected."],
      taskUrl: "https://bot.example/tasks/task-2",
    });

    expect(note).toContain("状态: `COMPLETED_WITH_POLICY_VIOLATION`");
    expect(note).toContain("Plan captured before workspace mutation was detected.");
  });

  it("formats issue plan workspace changes in success task notes", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({
        trigger: "ISSUE_PLAN_REVISED",
        status: "COMPLETED",
        mergeRequest: undefined,
        issue: { iid: 22, title: "Need plan" },
      }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      logs: [
        agentLog("stdout", JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "## Issue Plan: Keep generated files visible",
          },
        }) + "\n", 0),
        agentLog("system", formatIssuePlanWorkspaceChangesLog({
          entries: [
            {
              raw: "?? .codegraph/",
              status: "??",
              path: ".codegraph/",
            },
          ],
          headChanged: true,
          preparedHeadSha: "103dc322bb7092a56b1b853af3ef28b3f0384aa3",
          currentHeadSha: "changed-sha",
        }), 1),
      ],
      taskUrl: "https://bot.example/tasks/task-2",
    });

    expect(note).toContain("状态: `COMPLETED`");
    expect(note).toContain("#### 计划阶段工作区变更");
    expect(note).toContain("`?? .codegraph/`");
    expect(note).toContain("`103dc322bb70` -> `changed-sha`");
    expect(note).not.toContain("Issue plan workspace changes detected:");
  });

  it("writes policy violation status through the GitLab reporter", async () => {
    const calls: Array<{ projectId: number | string; issueIid: number; body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => {
          throw new Error("unexpected MR note");
        },
        createIssueNote: async (request) => {
          calls.push(request);
        },
      },
      "https://bot.example/tasks/task-2",
    );

    await reporter.reportSuccess(
      baseTask({
        trigger: "ISSUE_ASSIGNED_PLAN",
        status: "COMPLETED_WITH_POLICY_VIOLATION",
        mergeRequest: undefined,
        issue: { iid: 22, title: "Need plan" },
      }),
      ["Plan captured before workspace mutation was detected."],
    );

    expect(calls[0]?.body).toContain("状态: `COMPLETED_WITH_POLICY_VIOLATION`");
  });

  it("classifies retryable and terminal GitLab report failures", () => {
    expect(classifyGitLabReportError(new TypeError("fetch failed"))).toMatchObject({
      retryable: true,
    });
    expect(classifyGitLabReportError(new Error("GitLab request failed 429: rate limited"))).toMatchObject({
      retryable: true,
      statusCode: 429,
    });
    expect(classifyGitLabReportError(new Error("GitLab request failed 408: request timeout"))).toMatchObject({
      retryable: true,
      statusCode: 408,
    });
    expect(classifyGitLabReportError(new Error("GitLab request failed 503: unavailable"))).toMatchObject({
      retryable: true,
      statusCode: 503,
    });
    expect(classifyGitLabReportError(new Error("GitLab report writeback timed out after 45000ms"))).toMatchObject({
      retryable: true,
    });
    expect(classifyGitLabReportError(new Error("GitLab status note creation in progress"))).toMatchObject({
      retryable: true,
    });
    expect(classifyGitLabReportError(new Error("GitLab request failed 400: request timeout"))).toMatchObject({
      retryable: false,
      statusCode: 400,
    });
    expect(classifyGitLabReportError(Object.assign(new Error("request aborted"), { status: 403 }))).toMatchObject({
      retryable: false,
      statusCode: 403,
    });
    expect(classifyGitLabReportError(Object.assign(new TypeError("request aborted"), { status: 403 }))).toMatchObject({
      retryable: false,
      statusCode: 403,
    });
    expect(classifyGitLabReportError(new TypeError("GitLab request failed 400: timeout"))).toMatchObject({
      retryable: false,
      statusCode: 400,
    });
    expect(classifyGitLabReportError(new TypeError("connect ETIMEDOUT gitlab.example:443"))).toMatchObject({
      retryable: true,
    });
    expect(classifyGitLabReportError(new TypeError("fetch failed for 10.0.0.404"))).toMatchObject({
      retryable: true,
    });
    expect(classifyGitLabReportError(new Error("GitLab request failed 400: bad request"))).toMatchObject({
      retryable: false,
      statusCode: 400,
    });
    expect(classifyGitLabReportError(new Error("GitLab request failed 401: unauthorized"))).toMatchObject({
      retryable: false,
      statusCode: 401,
    });
    expect(classifyGitLabReportError(new Error("GitLab request failed 403: forbidden"))).toMatchObject({
      retryable: false,
      statusCode: 403,
    });
    expect(classifyGitLabReportError(new Error("GitLab request failed 404: missing"))).toMatchObject({
      retryable: false,
      statusCode: 404,
    });
  });

  it("uses bounded retry backoff for report failures", () => {
    expect(nextReportDelayMs(0)).toBe(60_000);
    expect(nextReportDelayMs(1)).toBe(5 * 60_000);
    expect(nextReportDelayMs(2)).toBe(15 * 60_000);
    expect(nextReportDelayMs(3)).toBeUndefined();
  });
});

describe("comment-level rejection counting (issue #66)", () => {
  it("records rejected comments when a parsed block drops one entry but keeps another", () => {
    // The exact review scenario: one valid comment plus one whose body was
    // written into an unsupported `text` field. Block counts read 1/1/1, so
    // only a same-unit rejection count can expose the dropped feedback.
    const message = [
      "```json",
      JSON.stringify({
        comments: [
          { path: "a.ts", line: 1, body: "有效评论" },
          { path: "a.ts", line: 2, text: "正文写错了字段" },
        ],
      }),
      "```",
    ].join("\n");

    const { comments, funnel, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

    expect(comments).toHaveLength(1);
    expect(funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 });
    expect(parseFailure?.rejectedComments).toBe(1);
  });

  it("counts shadowed alias lists as rejected comments (discussion 48e9b4b5)", () => {
    // The extractor resolves comment lists with `??`, taking the FIRST
    // non-nullish alias: `comments` wins and `findings` is dropped whole,
    // without a trace — the shadowed-alias loss #58's schema records as drift.
    // Counting candidates through the same `??` chain would report 1 candidate
    // / 1 extracted / 0 rejected and hide it, so candidates sum across every
    // present alias instead. Extractor behavior is unchanged.
    const message = [
      "```json",
      JSON.stringify({
        comments: [{ path: "a.ts", line: 1, body: "已发布" }],
        findings: [
          { path: "b.ts", line: 2, body: "被遮蔽 1" },
          { path: "c.ts", line: 3, body: "被遮蔽 2" },
        ],
      }),
      "```",
    ].join("\n");

    const { comments, funnel, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

    expect(comments).toHaveLength(1);
    expect(funnel.extractedComments).toBe(1);
    // 3 candidates offered, 1 published => 2 silently lost.
    expect(parseFailure?.rejectedComments).toBe(2);
  });

  it("counts non-object comment entries as rejected (discussion 002c6de2)", () => {
    // The extractor drops non-object entries (`comments: ["text"]`) exactly
    // like shadowed aliases — the feedback never publishes. Filtering
    // candidates to objects would report 0 rejected while everything was
    // lost, inverting the funnel's core alarm.
    const message = ["```json", JSON.stringify({ comments: ["应发布但格式错误的反馈"] }), "```"].join("\n");

    const { comments, funnel, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

    expect(comments).toHaveLength(0);
    expect(funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 0 });
    expect(parseFailure?.rejectedComments).toBe(1);
  });

  it("records no rejection when several blocks each publish every comment they carry", () => {
    // The false-positive direction: 3 blocks, 3 comments. parsedBlocks and
    // extractedComments are different units, so this must not read as loss.
    const message = ["a.ts", "b.ts", "c.ts"]
      .map((path) => ["```json", JSON.stringify({ comments: [{ path, line: 1, body: "评论" }] }), "```"].join("\n"))
      .join("\n\n");

    const { comments, funnel, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

    expect(comments).toHaveLength(3);
    expect(funnel).toEqual({ candidateBlocks: 3, parsedBlocks: 3, extractedComments: 3 });
    // Every offered comment was published, so nothing was rejected even though
    // the funnel's block and comment columns are numerically equal by accident.
    // The blocks omit `category`, so a (recovered) schema parseFailure IS
    // recorded — and it must carry an explicit 0, never an absent field
    // (discussion e47552e6): absence is reserved for pre-counting records and
    // sends the UI back to the misleading block-vs-comment heuristic.
    expect(parseFailure?.rejectedComments).toBe(0);
  });
});

describe("unfenced top-level JSON funnel candidacy (issue #67)", () => {
  it("counts an unfenced JSON object truncated mid-value as a failed candidate", () => {
    const { comments, funnel } = extractReviewCommentsFromMessageWithFunnel(
      '{"comments":[{"path":"a.ts","line":1,"body":"未处理',
    );

    expect(comments).toEqual([]);
    expect(funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 0, extractedComments: 0 });
  });

  it("counts an unfenced JSON object truncated right after the opening brace", () => {
    const { funnel } = extractReviewCommentsFromMessageWithFunnel('{"comments":');

    expect(funnel.candidateBlocks).toBe(1);
    expect(funnel.parsedBlocks).toBe(0);
  });

  it("counts an unfenced JSON array truncated before its closing bracket", () => {
    const { funnel } = extractReviewCommentsFromMessageWithFunnel(
      '[{"path":"a.ts","line":1,"body":"这里的空值判断',
    );

    expect(funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 0, extractedComments: 0 });
  });

  it("counts a truncated array of string elements", () => {
    const { funnel } = extractReviewCommentsFromMessageWithFunnel('["第一条评论", "第二条');

    expect(funnel.candidateBlocks).toBe(1);
  });

  it.each(["[]", "[  ]"])(
    "keeps the empty array %s as a cleanly parsed candidate (no funnel gap)",
    (message) => {
      // An empty array is a legitimate "reviewed, found nothing" payload. It
      // must stay a 1/1 candidate: dropping it would silently deflate
      // parsedBlocks, the funnel's success numerator, on a *successful* run.
      const { funnel } = extractReviewCommentsFromMessageWithFunnel(message);

      expect(funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 0 });
    },
  );

  it("counts a bare '[' as a candidate: it is the maximal array truncation", () => {
    const { funnel } = extractReviewCommentsFromMessageWithFunnel("[");

    expect(funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 0, extractedComments: 0 });
  });

  it("counts a pretty-printed multi-line array, matching fixture 07's real shape", () => {
    // Pins the trimStart() in arrayOpensWithJsonElement: the first element
    // character is separated from '[' by a newline and indentation.
    const message = ['[', '  {"path":"a.ts","line":1,"body":"空指针风险"}', "]"].join("\n");

    const { funnel } = extractReviewCommentsFromMessageWithFunnel(message);

    expect(funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 });
  });

  it("narrows recall for arrays of scalars, leaving the funnel gap unchanged", () => {
    // Accepted cost of the array heuristic (see reporter.ts): `[1,2,3]` used
    // to be admitted as a candidate under the old "ends with ']'" rule. It
    // produces no review comment either way, so both counters drop together
    // and the gap stays 0 — an unobservable case traded for keeping
    // bracket-leading prose out of the metric.
    for (const message of ["[1,2,3]", "[true]", "[[1],[2]]"]) {
      const { comments, funnel } = extractReviewCommentsFromMessageWithFunnel(message);

      expect(comments).toEqual([]);
      expect(funnel.candidateBlocks - funnel.parsedBlocks).toBe(0);
    }
  });

  it("records one phantom funnel gap for prose that happens to start with '{'", () => {
    // The accepted precision cost of relaxing the object branch. Pinned here
    // rather than only asserted in a comment.
    const { funnel } = extractReviewCommentsFromMessageWithFunnel(
      "{ 这是一段以花括号开头的中文散文，并非 JSON。",
    );

    expect(funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 0, extractedComments: 0 });
  });

  it("still parses a complete unfenced JSON object with no funnel gap", () => {
    const { comments, funnel } = extractReviewCommentsFromMessageWithFunnel(
      '{"comments":[{"path":"a.ts","line":1,"body":"空指针风险"}]}',
    );

    expect(comments).toHaveLength(1);
    expect(funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 });
  });

  it("does not treat prose starting with a markdown link as a JSON candidate", () => {
    const { funnel } = extractReviewCommentsFromMessageWithFunnel(
      "[查看详情](https://gitlab.example.com/x/-/merge_requests/1)\n\n本次改动审查通过。",
    );

    expect(funnel).toEqual({ candidateBlocks: 0, parsedBlocks: 0, extractedComments: 0 });
  });

  it.each([
    "[WARN] 有一处潜在问题，但不阻塞合并。",
    "[1] 参考文档见 README。",
    "[TODO] 后续补充测试。",
  ])("does not treat bracketed prose as a JSON candidate: %s", (message) => {
    const { funnel } = extractReviewCommentsFromMessageWithFunnel(message);

    expect(funnel.candidateBlocks).toBe(0);
  });

  it("keeps plain prose at zero candidates", () => {
    const { funnel } = extractReviewCommentsFromMessageWithFunnel("本次改动没有发现问题，无需修改。");

    expect(funnel).toEqual({ candidateBlocks: 0, parsedBlocks: 0, extractedComments: 0 });
  });

  it("still ignores the surrounding prose when fenced blocks are present", () => {
    const message = [
      "审查结果如下：",
      "```json",
      '{"comments":[{"path":"a.ts","line":1,"body":"空指针风险"}]}',
      "```",
    ].join("\n");

    const { funnel } = extractReviewCommentsFromMessageWithFunnel(message);

    expect(funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 });
  });
});


/**
 * #63 review: the failure mode a stale legacy-skill-pack checkout produces.
 *
 * A pre-!16 `/gl-review-mr` follows its Markdown contract instead of the
 * ci-agent output profile. This asserts what the reporter then sees -- no
 * extractable review comments at all -- which is why the prompt layer must not
 * suppress built-in mode 1 unless the probe confirmed the skill actually
 * advertises `emit-ci-agent` (see prompts.ts `reviewFeSkillsStatement`).
 */
describe("stale gl-review-mr Markdown output (issue #63)", () => {
  it("yields zero comments and a zero funnel, so the loss is visible in the record", () => {
    const message = [
      "## \u5ba1\u67e5\u7ed3\u8bba",
      "",
      "### 1. a.ts:12",
      "\u8c03\u7528\u524d\u672a\u5224\u7a7a\u3002",
      "",
      "### 2. b.ts:30",
      "\u65b0\u5206\u652f\u6ca1\u6709\u8986\u76d6\u3002",
    ].join("\n");

    const { comments, funnel } = extractReviewCommentsFromMessageWithFunnel(message);

    expect(comments).toHaveLength(0);
    expect(funnel).toEqual({ candidateBlocks: 0, parsedBlocks: 0, extractedComments: 0 });
  });
});

describe("credential attribution line in status notes", () => {
  const attributedTask = () => baseTask({
    triggerActor: { username: "bob" },
    payload: {
      providerResolved: {
        actual: "default",
        credentialId: "cred_abc",
        ownerUsername: "alice",
        label: "team-key-1",
        source: "project",
      },
    },
  });

  it("renders the credential label and layer between the trigger actor and the status", () => {
    const note = formatGitLabTaskNote({
      task: attributedTask(),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: ["review complete"],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toContain("- 凭证：team-key-1，来自 项目");
    expect(note.indexOf("- 由 @")).toBeLessThan(note.indexOf("- 凭证："));
    expect(note.indexOf("- 凭证：")).toBeLessThan(note.indexOf("- 状态:"));
  });

  it("never renders the owner or the credential id", () => {
    const note = formatGitLabTaskNote({
      task: attributedTask(),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: ["review complete"],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).not.toContain("alice");
    expect(note).not.toContain("cred_abc");
  });

  it("omits the line when only one of the two fields is stamped", () => {
    for (const providerResolved of [
      { actual: "default", label: "team-key-1" },
      { actual: "default", source: "project" },
    ]) {
      const note = formatGitLabTaskNote({
        task: baseTask({ payload: { providerResolved } }),
        status: "COMPLETED",
        title: "CI Agent task completed",
        lines: ["review complete"],
        taskUrl: "https://bot.example/tasks/task-1",
      });
      expect(note).not.toContain("- 凭证");
    }
  });

  it("keeps an unstamped task's note to the always-on baseline", () => {
    // Frozen shape of the note for this exact input, carried forward through
    // the run-config addition: the Agent line is always-on (`task.agent` is
    // required), while 凭证/模型/推理强度 stay strictly conditional on the
    // launch having stamped them. `not.toContain` alone would still pass if a
    // conditional line were rendered in some always-present form, which is
    // precisely the regression this locks down.
    const expectedFullBody = [
      "<!-- ci-agent:comment-kind=status trigger=MR_ASSIGNED_REVIEW -->",
      "",
      "### CI Agent 任务已完成",
      "",
      "- 目标: MR !7",
      "- 触发器: `MR_ASSIGNED_REVIEW`",
      "- 由 @bob 触发",
      "- Agent：codex",
      "- 状态: `COMPLETED`",
      "- 提交 SHA: `abc123`",
      "- 完整任务记录: https://bot.example/tasks/task-1",
      "",
      "",
      "#### 最近输出",
      "- review complete",
    ].join("\n");

    const note = formatGitLabTaskNote({
      task: baseTask({ triggerActor: { username: "bob" }, headSha: "abc123" }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: ["review complete"],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toBe(expectedFullBody);
    expect(note).not.toContain("- 凭证");
    expect(note).not.toContain("- 模型");
    expect(note).not.toContain("- 推理强度");
    expect(note).not.toContain("@undefined");
    expect(note).not.toContain("来自 undefined");
  });

  it("reaches the queued note path", async () => {
    const calls: Array<{ body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          calls.push(request);
          return { id: 1234 };
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportQueued({ ...attributedTask(), status: "PENDING" });

    expect(calls[0]?.body).toContain("- 凭证：team-key-1，来自 项目");
  });

  it("still writes a queued note for an unstamped task", async () => {
    const calls: Array<{ body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async (request) => {
          calls.push(request);
          return { id: 1234 };
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await expect(reporter.reportQueued(baseTask({ status: "PENDING" }))).resolves.toBe("1234");
    expect(calls[0]?.body).toContain("状态: `PENDING`");
    expect(calls[0]?.body).not.toContain("- 凭证");
  });

  it.each([
    ["RUNNING", "CI Agent 任务执行中", "Runner 正在执行 agent 任务。"],
    ["SUPERSEDED", "CI Agent task superseded", "Superseded by newer merge request head."],
  ] as const)("reaches the suppressed %s status note path alongside its body lines", async (status, title, line) => {
    const updates: Array<{ body: string }> = [];
    const reporter = new GitLabReporter(
      {
        createMergeRequestNote: async () => {
          throw new Error("unexpected create");
        },
        createIssueNote: async () => {
          throw new Error("unexpected issue note");
        },
        updateMergeRequestNote: async (request) => {
          updates.push(request);
        },
      },
      "https://bot.example/tasks/task-1",
    );

    await reporter.reportSuppressedStatus(
      { ...attributedTask(), status: status === "RUNNING" ? "RUNNING" : "SUPERSEDED", statusNoteId: "1234" },
      { status, title, lines: [line] },
    );

    expect(updates).toHaveLength(1);
    // The metadata block comes from formatGitLabTaskNote while `lines` only
    // feeds the body; asserting both keeps that split machine-checked.
    expect(updates[0]?.body).toContain("- 凭证：team-key-1，来自 项目");
    expect(updates[0]?.body).toContain(line);
  });
});

describe("run configuration lines in status notes", () => {
  const preferredTask = () => baseTask({
    triggerActor: { username: "bob" },
    payload: {
      providerResolved: {
        actual: "default",
        credentialId: "cred_abc",
        ownerUsername: "alice",
        label: "team-key-1",
        source: "project",
        model: "row-model",
        preference: {
          model: { value: "row-model", source: "project" },
          effort: { value: "high", source: "group", ref: "demo/frontend" },
        },
      },
    },
  });

  it("renders agent, model and effort with their origin layers", () => {
    const note = formatGitLabTaskNote({
      task: preferredTask(),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: ["review complete"],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toContain("- Agent：codex");
    expect(note).toContain("- 模型：row-model（来自 项目）");
    expect(note).toContain("- 推理强度：high（来自 群组 demo/frontend）");
    expect(note.indexOf("- 凭证：")).toBeLessThan(note.indexOf("- Agent："));
    expect(note.indexOf("- Agent：")).toBeLessThan(note.indexOf("- 模型："));
    expect(note.indexOf("- 模型：")).toBeLessThan(note.indexOf("- 推理强度："));
    expect(note.indexOf("- 推理强度：")).toBeLessThan(note.indexOf("- 状态:"));
  });

  it("renders a bare stamped model without claiming a layer", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({ payload: { providerResolved: { actual: "default", model: "console-model" } } }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: ["review complete"],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toContain("- Agent：codex");
    expect(note).toContain("- 模型：console-model");
    expect(note).not.toContain("来自");
  });

  it("omits the suffix for explicit and deployment layers", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({
        payload: {
          providerResolved: {
            actual: "default",
            preference: {
              model: { value: "arg-model", source: "explicit" },
              effort: { value: "medium", source: "deployment" },
            },
          },
        },
      }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: ["review complete"],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toContain("- 模型：arg-model");
    expect(note).toContain("- 推理强度：medium");
    expect(note).not.toContain("（来自");
  });

  it("skips the effort line for opencode", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({
        agent: "opencode",
        payload: {
          providerResolved: {
            actual: "default",
            preference: { effort: { value: "high", source: "system" } },
          },
        },
      }),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: ["review complete"],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toContain("- Agent：opencode");
    expect(note).not.toContain("- 模型");
    expect(note).not.toContain("- 推理强度");
    expect(note).not.toContain("（来自");
  });

  it("shows only the agent line for an unstamped task", () => {
    const note = formatGitLabTaskNote({
      task: baseTask({}),
      status: "COMPLETED",
      title: "CI Agent task completed",
      lines: ["review complete"],
      taskUrl: "https://bot.example/tasks/task-1",
    });

    expect(note).toContain("- Agent：codex");
    expect(note).not.toContain("- 模型");
    expect(note).not.toContain("- 推理强度");
  });
});
