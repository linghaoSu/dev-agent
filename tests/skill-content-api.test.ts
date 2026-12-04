import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { SkillFrontmatter, SkillSnapshot } from "../packages/shared/src/index.ts";

interface SkillSummaryResponse {
  id: string;
  name: string;
  source: string;
  frontmatter?: SkillFrontmatter;
  bodyPreview: string;
  contentBytes: number;
}

/**
 * A real skill file, long enough that the 240-character summary cut lands
 * inside the frontmatter block — which is the case that made browser-side
 * parsing impossible and forced the parse onto the server.
 */
const SKILL_CONTENT = [
  "---",
  "name: gl-fetch",
  "description: Read-only fetch of private GitLab content (files, trees, commits, diffs, issues/MRs, releases, searches) and Modao/Sketch/API-doc resource evidence. Any repo, not just the current one.",
  "argument-hint: <natural language request>",
  "allowed-tools: Bash, Read",
  "disable-model-invocation: true",
  "---",
  "",
  "# GitLab Fetch",
  "",
  "Follow the resolution order below.",
].join("\n");

describe("skill content API", () => {
  it("parses frontmatter from the full file, not from the truncated preview", async () => {
    const store = new InMemoryStore();
    const task = await createTask(store);
    await store.setSkills(task.id, [skillSnapshot(task.id)]);
    const app = await createApp(store);

    try {
      const body = (await app.inject({ method: "GET", url: `/api/tasks/${task.id}` }))
        .json<{ skills: SkillSummaryResponse[] }>();
      const skill = body.skills[0]!;

      // The cut would have landed mid-block, so a browser-side parse of the
      // preview would have found no frontmatter at all.
      expect(skill.bodyPreview.length).toBeLessThanOrEqual(240);
      expect(skill.frontmatter).toMatchObject({
        name: "gl-fetch",
        argumentHint: "<natural language request>",
        allowedTools: ["Bash", "Read"],
        disableModelInvocation: true,
      });
      expect(skill.frontmatter?.description).toContain("Read-only fetch of private GitLab content");
      // The preview is the prose now, with the frontmatter delimiters gone.
      expect(skill.bodyPreview).toContain("# GitLab Fetch");
      expect(skill.bodyPreview).not.toContain("---");
      expect(skill.contentBytes).toBe(Buffer.byteLength(SKILL_CONTENT, "utf8"));
    } finally {
      await app.close();
    }
  });

  it("serves the whole file on demand, which the summary deliberately omits", async () => {
    const store = new InMemoryStore();
    const task = await createTask(store);
    const snapshot = skillSnapshot(task.id);
    await store.setSkills(task.id, [snapshot]);
    const app = await createApp(store);

    try {
      const detail = (await app.inject({
        method: "GET",
        url: `/api/tasks/${task.id}/skills/${encodeURIComponent(snapshot.id)}`,
      })).json<{ body: string; content: string; frontmatter?: SkillFrontmatter }>();

      expect(detail.content).toBe(SKILL_CONTENT);
      expect(detail.body).toBe("# GitLab Fetch\n\nFollow the resolution order below.");
      expect(detail.frontmatter?.name).toBe("gl-fetch");
    } finally {
      await app.close();
    }
  });

  it("404s an unknown skill and one belonging to another task", async () => {
    const store = new InMemoryStore();
    const task = await createTask(store);
    const other = await createTask(store, "other");
    const otherSkill = skillSnapshot(other.id);
    await store.setSkills(other.id, [otherSkill]);
    const app = await createApp(store);

    try {
      expect((await app.inject({ method: "GET", url: `/api/tasks/${task.id}/skills/nope` })).statusCode)
        .toBe(404);
      // Looked up inside the task's own skills, so a skill id cannot be read
      // through a different task the caller happens to have access to.
      expect((await app.inject({
        method: "GET",
        url: `/api/tasks/${task.id}/skills/${encodeURIComponent(otherSkill.id)}`,
      })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

function skillSnapshot(taskId: string): SkillSnapshot {
  return {
    id: `${taskId}:project:gl-fetch:0:abc123`,
    taskId,
    name: "gl-fetch",
    source: "project",
    contentHash: "abc123".repeat(10).slice(0, 64),
    content: SKILL_CONTENT,
    createdAt: "2026-08-27T00:00:00.000Z",
  };
}

let counter = 0;

async function createTask(store: InMemoryStore, suffix = "main") {
  counter += 1;
  return store.createTask({
    trigger: "MR_UPDATED_REVIEW",
    project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha: `sha-${suffix}-${counter}`,
    rerunReason: `skill-${suffix}-${counter}`,
  });
}

async function createApp(store: InMemoryStore) {
  return createEnforceServerApp({
    config: {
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
      retention: {
        workspaceTtlDays: 30,
        terminalTaskTtlDays: 30,
        closedLifecycleTtlDays: 30,
        closedSessionTtlDays: 7,
        maxLogsPerTask: 1000,
        promptTextTtlDays: 7,
        sweepIntervalMs: 21_600_000,
        browserArtifactTtlDays: 30,
        browserVideoTtlDays: 7,
        workspaceDeletesPerSweep: 5,
        workspaceDeletePauseMs: 5_000,
      },
    } as AppConfig,
    store,
    queue: {
      enqueue: vi.fn(async () => undefined),
      enqueueReportRetry: vi.fn(async () => undefined),
      start: vi.fn(),
      close: vi.fn(async () => undefined),
    } satisfies TaskQueueAdapter,
    runner: {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      stopPersistentContainer: vi.fn(async () => undefined),
    } as unknown as DockerAgentRunner,
  });
}
