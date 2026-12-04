import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  buildPublicPlanSourceUrl,
  extractPlanOutput,
  extractPlannotatorUrl,
  extractPlannotatorUrlFromText,
  getPlanArtifactPublishBlocker,
  getPlanArtifactPublishDecision,
  hashArtifactAccessToken,
  planReviewUrl,
  runPlannotatorAnnotate,
  validatePublicPlanUrl,
  writePlanArtifactSource,
} from "../apps/server/src/plan-artifacts.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { formatIssuePlanWorkspaceChangesLog } from "../apps/server/src/workspace-changes.ts";
import { issueImplementationDraftDescription } from "../apps/server/src/worker-support/issue-plan.ts";
import type { Task } from "../packages/shared/src/index.ts";

describe("plan artifact publication", () => {
  it("builds tokenized public source urls from PUBLIC_BASE_URL", () => {
    expect(buildPublicPlanSourceUrl("https://robot.example/base/", "artifact-1", "secret-token")).toBe(
      "https://robot.example/base/web/plans/artifact-1/source.md?token=secret-token",
    );
  });

  it("uses the recoverable Plannotator page for fallback review links without changing source URLs", () => {
    const publicBaseUrl = "https://robot.example/base";
    const archiveUrl = `${publicBaseUrl}/web/plans/artifact-1`;
    const reviewUrl = `${publicBaseUrl}/web/plannotator/artifact-1/`;
    const publicSourceUrl = `${archiveUrl}/source.md?token=secret-token`;
    const artifact = { id: "artifact-1", plannotatorUrl: publicSourceUrl, publicSourceUrl, plannotatorJson: { fallback: true } };
    expect(planReviewUrl(artifact, publicBaseUrl)).toBe(reviewUrl);
    expect(planReviewUrl({ ...artifact, plannotatorJson: undefined }, publicBaseUrl)).toBe(reviewUrl);
    expect(planReviewUrl({ ...artifact, plannotatorUrl: "https://old.example/source", plannotatorJson: { fallback: true } }, publicBaseUrl)).toBe(reviewUrl);
    expect(planReviewUrl({ ...artifact, plannotatorJson: { pending: true, fallback: true } }, publicBaseUrl)).toBeUndefined();
    expect(planReviewUrl({ ...artifact, plannotatorUrl: "https://plannotator.example/a/1", plannotatorJson: {} }, publicBaseUrl))
      .toBe("https://plannotator.example/a/1");
    expect(artifact.publicSourceUrl).toBe(publicSourceUrl);

    const description = issueImplementationDraftDescription(
      { issue: { iid: 7 }, id: "task-1" } as Task,
      { planHash: "plan-sha", approvalNoteId: "note-1" },
      undefined,
      planReviewUrl(artifact, publicBaseUrl),
    );
    expect(description).toContain(`Plan annotation: ${reviewUrl}`);
    expect(description).not.toContain("secret-token");
  });

  it("rejects local or internal URLs before they are posted to GitLab", () => {
    expect(() => validatePublicPlanUrl("http://localhost:8787/web/plans/a/source.md?token=t"))
      .toThrow("PUBLIC_BASE_URL must be externally reachable");
    expect(() => validatePublicPlanUrl("http://127.0.0.1:8787/web/plans/a/source.md?token=t"))
      .toThrow("PUBLIC_BASE_URL must be externally reachable");
    expect(() => validatePublicPlanUrl("http://server:8787/web/plans/a/source.md?token=t"))
      .toThrow("PUBLIC_BASE_URL must be externally reachable");
  });

  it("hashes artifact access tokens without storing the raw token", () => {
    expect(hashArtifactAccessToken("secret")).toHaveLength(64);
    expect(hashArtifactAccessToken("secret")).toBe(hashArtifactAccessToken("secret"));
    expect(hashArtifactAccessToken("secret")).not.toBe("secret");
  });

  it("extracts the public annotation URL from Plannotator JSON", () => {
    expect(extractPlannotatorUrl({ url: "https://plannotator.example/a/1" })).toBe("https://plannotator.example/a/1");
    expect(extractPlannotatorUrl({ annotationUrl: "https://plannotator.example/a/2" })).toBe(
      "https://plannotator.example/a/2",
    );
  });

  it("extracts the public annotation URL from Plannotator stderr text", () => {
    expect(extractPlannotatorUrlFromText([
      "Open this link on your local machine to annotate:",
      "https://share.plannotator.ai/#abc123",
    ].join("\n"))).toBe("https://share.plannotator.ai/#abc123");
  });

  it("runs plannotator annotate with the public source URL", async () => {
    const execFile = vi.fn(async () => ({
      stdout: JSON.stringify({ url: "https://plannotator.example/a/1" }),
      stderr: "",
    }));

    await expect(runPlannotatorAnnotate({
      executable: "plannotator",
      sourceUrl: "https://robot.example/web/plans/a/source.md?token=t",
      execFile,
    })).resolves.toEqual({
      url: "https://plannotator.example/a/1",
      json: { url: "https://plannotator.example/a/1" },
    });

    expect(execFile).toHaveBeenCalledWith("plannotator", [
      "annotate",
      "https://robot.example/web/plans/a/source.md?token=t",
      "--gate",
      "--json",
      "--no-jina",
    ], expect.objectContaining({
      timeout: 15_000,
      env: expect.objectContaining({
        PLANNOTATOR_REMOTE: "1",
        PLANNOTATOR_SHARE: "enabled",
      }),
    }));
  });

  it("uses the Plannotator share URL emitted before the interactive command times out", async () => {
    const error = Object.assign(new Error("Command timed out"), {
      stdout: "",
      stderr: [
        "Fetching: https://robot.example/web/plans/a/source.md?token=t (via fetch+Turndown)",
        "Open this link on your local machine to annotate:",
        "https://share.plannotator.ai/#abc123",
      ].join("\n"),
    });
    const execFile = vi.fn(async () => {
      throw error;
    });

    await expect(runPlannotatorAnnotate({
      executable: "plannotator",
      sourceUrl: "https://robot.example/web/plans/a/source.md?token=t",
      execFile,
    })).resolves.toEqual({
      url: "https://share.plannotator.ai/#abc123",
      json: {
        url: "https://share.plannotator.ai/#abc123",
        sourceUrl: "https://robot.example/web/plans/a/source.md?token=t",
        mode: "share-url",
      },
    });
  });

  it("writes the structured assistant plan into the artifact source when a later summary exists", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plan-artifact-"));
    const task = createTask();
    const logs = [
      {
        stream: "stdout" as const,
        message: "Logged in using ChatGPT\n",
        timestamp: "2026-06-16T00:00:00.000Z",
      },
      {
        stream: "stdout" as const,
        message: JSON.stringify({
          type: "item.completed",
          item: {
            type: "command_execution",
            command: "rg --files",
            aggregated_output: "src/a.ts\nsrc/b.ts\nvery noisy command output",
            exit_code: 0,
            status: "completed",
          },
        }) + "\n",
        timestamp: "2026-06-16T00:00:01.000Z",
      },
      {
        stream: "stdout" as const,
        message: JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "## Issue Plan: Fix labels\n\n### Atomic Tasks\n- PLAN-1: Update status label i18n.",
          },
        }) + "\n",
        timestamp: "2026-06-16T00:00:02.000Z",
      },
      {
        stream: "stdout" as const,
        message: JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: [
              "已收到子代理补充结果。它们与上面的修订计划一致，补充确认了两点：",
              "",
              "- 详情路由清单覆盖完整。",
              "- 测试基础很薄。",
              "",
              "无需调整已给出的计划结论。",
            ].join("\n"),
          },
        }) + "\n",
        timestamp: "2026-06-16T00:00:03.000Z",
      },
    ];

    try {
      const source = await writePlanArtifactSource({
        config: { ...createConfig(), plannotatorArtifactDir: tempDir },
        task,
        artifactId: "artifact-1",
        logs,
      });

      const markdown = await readFile(source.sourcePath, "utf8");
      expect(markdown).toContain("## Issue Plan: Fix labels");
      expect(markdown).toContain("PLAN-1: Update status label i18n");
      expect(markdown).not.toContain("已收到子代理补充结果");
      expect(markdown).not.toContain("rg --files");
      expect(markdown).not.toContain("very noisy command output");
      expect(markdown).not.toContain("Logged in using ChatGPT");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back to the final assistant message when no structured plan exists", () => {
    expect(extractPlanOutput([
      {
        stream: "stdout",
        message: JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "First assistant message.",
          },
        }) + "\n",
      },
      {
        stream: "stdout",
        message: JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "Final assistant message.",
          },
        }) + "\n",
      },
    ])).toBe("Final assistant message.");
  });

  it("appends issue plan workspace changes to the artifact source", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ci-agent-plan-artifact-changes-"));
    const task = createTask();
    const logs = [
      {
        stream: "stdout" as const,
        message: JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "## Issue Plan: Keep generated files visible\n\n### Atomic Tasks\n- PLAN-1: Review output.",
          },
        }) + "\n",
      },
      {
        stream: "system" as const,
        message: formatIssuePlanWorkspaceChangesLog({
          entries: [
            {
              raw: "?? .codegraph/",
              status: "??",
              path: ".codegraph/",
            },
          ],
          headChanged: false,
          preparedHeadSha: "issue-sha",
          currentHeadSha: "issue-sha",
        }),
      },
    ];

    try {
      const source = await writePlanArtifactSource({
        config: { ...createConfig(), plannotatorArtifactDir: tempDir },
        task,
        artifactId: "artifact-1",
        logs,
      });

      const markdown = await readFile(source.sourcePath, "utf8");
      expect(markdown).toContain("## Issue Plan: Keep generated files visible");
      expect(markdown).toContain("## 计划阶段工作区变更");
      expect(markdown).toContain("`?? .codegraph/`");
      expect(markdown).toContain("CI Agent 未提交或推送这些变化");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks plan artifact publication while subagent threads are unfinished", () => {
    const blocker = getPlanArtifactPublishBlocker([
      stdoutEvent({
        type: "item.completed",
        item: {
          type: "collab_tool_call",
          tool: "spawn_agent",
          receiver_thread_ids: ["thread-child"],
          status: "completed",
          agents_states: {
            "thread-child": {
              status: "running",
              message: "Collecting references",
              nickname: "Scout",
            },
          },
        },
      }),
    ]);

    expect(blocker).toEqual({
      reason: "unfinished_subagent",
      subagents: [
        expect.objectContaining({
          action: "spawn_agent",
          threadId: "thread-child",
          status: "running",
          message: "Collecting references",
          nickname: "Scout",
        }),
      ],
    });
  });

  it("allows plan artifact publication and reports unfinished subagent status before the final plan", () => {
    const decision = getPlanArtifactPublishDecision([
      stdoutEvent({
        type: "item.completed",
        item: {
          type: "collab_tool_call",
          tool: "spawn_agent",
          receiver_thread_ids: ["thread-child"],
          status: "completed",
          agents_states: {
            "thread-child": {
              status: "running",
              message: "Collecting references",
              nickname: "Scout",
            },
          },
        },
      }, 0),
      stdoutEvent({
        type: "item.completed",
        item: {
          type: "agent_message",
          text: "## Issue Plan: Rollout\n\n### Atomic Tasks\n- PLAN-1: Update rollout.",
        },
      }, 1),
    ]);

    expect(decision.ok).toBe(true);
    expect(decision.unfinishedSubagents).toEqual([
      expect.objectContaining({
        action: "spawn_agent",
        threadId: "thread-child",
        status: "running",
        message: "Collecting references",
        nickname: "Scout",
      }),
    ]);
  });

  it("allows plan artifact publication and reports unfinished subagent status after the final structured plan", () => {
    const decision = getPlanArtifactPublishDecision([
      stdoutEvent({
        type: "item.completed",
        item: {
          type: "agent_message",
          text: "## Issue Plan: Rollout\n\n### Atomic Tasks\n- PLAN-1: Update rollout.",
        },
      }, 0),
      stdoutEvent({
        type: "item.started",
        item: {
          type: "collab_tool_call",
          tool: "spawn_agent",
          receiver_thread_ids: ["thread-child"],
        },
      }, 1),
    ]);

    expect(decision.ok).toBe(true);
    expect(decision.unfinishedSubagents[0]).toMatchObject({
      action: "spawn_agent",
      threadId: "thread-child",
      status: "running",
    });
  });

  it("allows plan artifact publication and reports unfinished subagent status for assistant fallback output", () => {
    const decision = getPlanArtifactPublishDecision([
      stdoutEvent({
        type: "item.started",
        item: {
          type: "collab_tool_call",
          tool: "spawn_agent",
          receiver_thread_ids: ["thread-child"],
        },
      }, 0),
      stdoutEvent({
        type: "item.completed",
        item: {
          type: "agent_message",
          text: "I found enough context and would update the rollout.",
        },
      }, 1),
    ]);

    expect(decision.ok).toBe(true);
    expect(decision.unfinishedSubagents[0]).toMatchObject({
      action: "spawn_agent",
      threadId: "thread-child",
      status: "running",
    });
  });

  it.each(["pending", "in_progress", "running"] as const)(
    "treats %s subagent status as unfinished",
    (status) => {
      expect(getPlanArtifactPublishBlocker([
        stdoutEvent({
          type: "item.completed",
          item: {
            type: "subagent_tool_call",
            tool: "spawn_agent",
            status: "completed",
            agents_states: {
              "thread-child": { status },
            },
          },
        }),
      ])?.subagents[0]).toMatchObject({ threadId: "thread-child", status });
    },
  );

  it("uses the latest subagent thread status when deciding whether to publish", () => {
    const blocker = getPlanArtifactPublishBlocker([
      stdoutEvent({
        type: "item.completed",
        item: {
          type: "collab_tool_call",
          tool: "spawn_agent",
          status: "completed",
          agents_states: {
            "thread-child": { status: "running" },
          },
        },
      }, 0),
      stdoutEvent({
        type: "item.completed",
        item: {
          type: "collab_tool_call",
          tool: "spawn_agent",
          status: "completed",
          agents_states: {
            "thread-child": { status: "completed" },
          },
        },
      }, 1),
    ]);

    expect(blocker).toBeUndefined();
  });

  it("blocks on a running subagent item even when no child state is present", () => {
    const blocker = getPlanArtifactPublishBlocker([
      stdoutEvent({
        type: "item.started",
        item: {
          type: "collab_tool_call",
          tool: "spawn_agent",
          receiver_thread_ids: ["thread-child"],
        },
      }),
    ]);

    expect(blocker?.subagents[0]).toMatchObject({
      action: "spawn_agent",
      threadId: "thread-child",
      status: "running",
    });
  });

  it("does not block on ordinary running command or tool transcript items", () => {
    const blocker = getPlanArtifactPublishBlocker([
      stdoutEvent({
        type: "item.started",
        item: {
          type: "command_execution",
          command: "pnpm test",
        },
      }, 0),
      stdoutEvent({
        type: "item.started",
        item: {
          type: "tool_call",
          tool: "search",
          status: "running",
        },
      }, 1),
    ]);

    expect(blocker).toBeUndefined();
  });
});

function stdoutEvent(event: unknown, offsetMs = 0) {
  return {
    stream: "stdout" as const,
    message: `${JSON.stringify(event)}\n`,
    timestamp: new Date(offsetMs).toISOString(),
  };
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}

function createTask(): Task {
  return {
    id: "task-1",
    trigger: "ISSUE_ASSIGNED_PLAN",
    status: "COMPLETED",
    project: { id: 123, pathWithNamespace: "group/project" },
    issue: { iid: 7, title: "Fix labels", state: "opened" },
    agent: "codex",
    dedupeKey: "issue-plan:123:7",
    payload: { object_kind: "issue" },
    createdAt: "2026-06-16T00:00:00.000Z",
  };
}
