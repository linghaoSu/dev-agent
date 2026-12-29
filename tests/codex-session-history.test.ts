import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  findCodexExecSession,
  promoteLatestCodexExecSession,
  updateCodexExecSessionBinding,
} from "../apps/server/src/agents/codex/session-history.ts";

describe("Codex session history promotion", () => {
  it("uses the final counter of the selected rollout and skips incomplete usage without interrupting resume", async () => {
    const codexHome = await mkdtemp(path.join(os.tmpdir(), "ci-agent-resume-counters-"));
    const sessions = path.join(codexHome, "sessions");
    const filePath = path.join(sessions, "thread-one.jsonl");
    const binding = { taskId: "task-one", sessionId: "thread-one", credentialId: "credential-one",
      projectId: 17, mergeRequestIid: 2, generation: 1, target: "mr_fix_plan" };
    const input = { codexHome, cwd: "/work-17-mr-2", binding };
    const counter = async () => {
      const result = await findCodexExecSession(input);
      expect(result.status).toBe("found");
      return result.status === "found" ? result.usage : undefined;
    };
    const usage = { input_tokens: 80, cached_input_tokens: 20, output_tokens: 10, reasoning_output_tokens: 3, total_tokens: 90 };
    const frame = (total_token_usage: unknown) => JSON.stringify({ type: "event_msg", payload: { type: "token_count",
      info: { total_token_usage } } });
    const header = JSON.stringify({ type: "session_meta", payload: { id: binding.sessionId, cwd: input.cwd, ciAgent: binding } });
    try {
      await mkdir(sessions);
      const body = header + "\n" + frame(usage) + "\n";
      await writeFile(filePath, body);
      expect(await counter()).toEqual({ inputTokens: 80, cachedInputTokens: 20, outputTokens: 10,
        reasoningOutputTokens: 3, totalTokens: 90 });
      await appendFile(filePath, frame(usage).slice(0, 40));
      expect(await counter()).toBeUndefined();
      for (const invalid of [{ ...usage, total_tokens: 105 }, { ...usage, cached_input_tokens: 81 }, null]) {
        await writeFile(filePath, body + frame(invalid) + "\n");
        expect(await counter()).toBeUndefined();
      }
    } finally {
      await rm(codexHome, { recursive: true, force: true });
    }
  });

  it("promotes the latest matching Codex exec session so TUI resume can see it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-history-"));
    const sessionDir = path.join(root, "sessions", "2026", "06", "18");
    await mkdir(sessionDir, { recursive: true });
    const older = path.join(sessionDir, "rollout-old.jsonl");
    const latest = path.join(sessionDir, "rollout-latest.jsonl");
    await writeFile(
      older,
      `${JSON.stringify(sessionMeta({ cwd: "/work-123-mr-45", id: "old" }))}\n{"type":"event"}\n`,
      "utf8",
    );
    await writeFile(
      latest,
      [
        JSON.stringify(sessionMeta({ cwd: "/work-123-mr-45", id: "latest" })),
        '{"type":"event"}',
        // Shape from codex-cli 0.153.4: the model lives on turn_context, not
        // on any stdout frame. A later turn wins over an earlier one.
        '{"type":"turn_context","payload":{"cwd":"/work-123-mr-45","model":"gpt-5.4"}}',
        '{"type":"response_item","payload":{"type":"message"}}',
        '{"type":"turn_context","payload":{"cwd":"/work-123-mr-45","model":"gpt-6-astra"}}',
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(older, new Date("2026-06-18T00:00:00.000Z"), new Date("2026-06-18T00:00:00.000Z"));
    await utimes(latest, new Date("2026-06-18T00:01:00.000Z"), new Date("2026-06-18T00:01:00.000Z"));

    const result = await promoteLatestCodexExecSession({
      codexHome: root,
      cwd: "/work-123-mr-45",
    });

    expect(result).toEqual({ status: "promoted", filePath: latest, sessionId: "latest", model: "gpt-6-astra" });
    const [firstLine, secondLine] = (await readFile(latest, "utf8")).split("\n");
    expect(JSON.parse(firstLine ?? "")).toMatchObject({
      type: "session_meta",
      payload: {
        cwd: "/work-123-mr-45",
        originator: "codex-tui",
        source: "cli",
      },
    });
    expect(secondLine).toBe('{"type":"event"}');
    await expect(readFile(older, "utf8")).resolves.toContain('"source":"exec"');
  });

  it("copies only the matching native rollout into an isolated terminal home without modifying its source", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-migrate-"));
    const nativeHome = path.join(root, "native");
    const terminalHome = path.join(root, "terminal");
    const dateDir = path.join("sessions", "2026", "06", "18");
    const fileName = "rollout-native.jsonl";
    const source = path.join(nativeHome, dateDir, fileName);
    const destination = path.join(terminalHome, dateDir, fileName);
    const cwd = "/work-123-mr-45";
    const binding = { taskId: "review", projectId: 123, mergeRequestIid: 45, credentialId: "existing-codex" };
    try {
      await mkdir(path.dirname(source), { recursive: true });
      const history = JSON.stringify(sessionMeta({ cwd, id: "legacy", ciAgent: binding })) + "\n";
      await writeFile(source, history);
      await expect(promoteLatestCodexExecSession({
        codexHome: nativeHome, destinationHome: terminalHome, cwd,
        scope: { binding: { ...binding, credentialId: "wrong-codex" } },
      })).resolves.toMatchObject({ status: "skipped" });
      await expect(promoteLatestCodexExecSession({
        codexHome: nativeHome, destinationHome: terminalHome, cwd, scope: { binding },
      })).resolves.toMatchObject({ status: "promoted", filePath: destination, sessionId: "legacy" });
      await expect(readFile(source, "utf8")).resolves.toBe(history);
      await expect(readFile(destination, "utf8")).resolves.toContain('"source":"cli"');
      await writeFile(destination, "existing terminal rollout");
      await promoteLatestCodexExecSession({
        codexHome: nativeHome, destinationHome: terminalHome, cwd, scope: { binding },
      });
      await expect(readFile(destination, "utf8")).resolves.toBe("existing terminal rollout");
      const interrupted = path.join(nativeHome, dateDir, "rollout-interrupted.jsonl");
      const interruptedHistory = JSON.stringify(sessionMeta({ cwd, id: "exact-interrupted-thread" })) + "\n";
      await writeFile(interrupted, interruptedHistory);
      await expect(promoteLatestCodexExecSession({
        codexHome: nativeHome, destinationHome: terminalHome, cwd,
        scope: { binding: { ...binding, taskId: "interrupted-review" }, unboundSessionId: "exact-interrupted-thread" },
      })).resolves.toMatchObject({ status: "promoted", sessionId: "exact-interrupted-thread" });
      await expect(readFile(interrupted, "utf8")).resolves.toBe(interruptedHistory);
      await expect(readFile(path.join(terminalHome, dateDir, path.basename(interrupted)), "utf8"))
        .resolves.toContain('"taskId":"interrupted-review"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips non-matching or already interactive sessions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-history-"));
    const sessionDir = path.join(root, "sessions", "2026", "06", "18");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      path.join(sessionDir, "rollout-cli.jsonl"),
      `${JSON.stringify(sessionMeta({
        cwd: "/work-123-mr-45",
        id: "cli",
        originator: "codex-tui",
        source: "cli",
      }))}\n`,
      "utf8",
    );
    await writeFile(
      path.join(sessionDir, "rollout-other.jsonl"),
      `${JSON.stringify(sessionMeta({ cwd: "/work-123-mr-46", id: "other" }))}\n`,
      "utf8",
    );

    await expect(promoteLatestCodexExecSession({
      codexHome: root,
      cwd: "/work-123-mr-45",
    })).resolves.toEqual({
      status: "skipped",
      reason: "No Codex exec session found for /work-123-mr-45",
    });
  });

  it("finds only sessions whose CI binding matches the previous context", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-history-"));
    const sessionDir = path.join(root, "sessions", "2026", "06", "18");
    await mkdir(sessionDir, { recursive: true });
    const matching = path.join(sessionDir, "matching.jsonl");
    await writeFile(
      matching,
      `${JSON.stringify(sessionMeta({
        cwd: "/work-123-mr-45",
        id: "session-123",
        ciAgent: {
          taskId: "previous-task",
          trigger: "MR_FIX_PLAN",
          target: "mr_fix_plan",
          headSha: "head-1",
          generation: 2,
          projectId: 123,
          mergeRequestIid: 45,
        },
      }))}\n`,
      "utf8",
    );

    await expect(findCodexExecSession({
      codexHome: root,
      cwd: "/work-123-mr-45",
      binding: {
        taskId: "previous-task",
        trigger: "MR_FIX_PLAN",
        target: "mr_fix_plan",
        headSha: "head-1",
        generation: 2,
        projectId: 123,
        mergeRequestIid: 45,
      },
    })).resolves.toEqual({ status: "found", filePath: matching, sessionId: "session-123" });

    await expect(findCodexExecSession({
      codexHome: root,
      cwd: "/work-123-mr-45",
      binding: {
        taskId: "previous-task",
        trigger: "MR_FIX_PLAN",
        target: "mr_fix_plan",
        headSha: "other-head",
        generation: 2,
        projectId: 123,
        mergeRequestIid: 45,
      },
    })).resolves.toMatchObject({
      status: "skipped",
      reason: expect.stringContaining("No matching Codex exec session"),
    });
  });

  it("annotates promoted sessions with CI binding metadata for future native resume", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-history-"));
    const sessionDir = path.join(root, "sessions", "2026", "06", "18");
    await mkdir(sessionDir, { recursive: true });
    const latest = path.join(sessionDir, "rollout-latest.jsonl");
    await writeFile(
      latest,
      `${JSON.stringify(sessionMeta({ cwd: "/work-123-issue-7", id: "session-issue" }))}\n`,
      "utf8",
    );

    await expect(promoteLatestCodexExecSession({
      codexHome: root,
      cwd: "/work-123-issue-7",
      binding: {
        taskId: "task-issue",
        trigger: "ISSUE_ASSIGNED_PLAN",
        target: "issue_plan",
        projectId: 123,
        issueIid: 7,
      },
    })).resolves.toMatchObject({ status: "promoted", filePath: latest, sessionId: "session-issue" });

    const [firstLine] = (await readFile(latest, "utf8")).split("\n");
    expect(JSON.parse(firstLine ?? "")).toMatchObject({
      payload: {
        id: "session-issue",
        ciAgent: {
          sessionId: "session-issue",
          taskId: "task-issue",
          trigger: "ISSUE_ASSIGNED_PLAN",
          target: "issue_plan",
          projectId: 123,
          issueIid: 7,
        },
      },
    });
  });

  it("updates existing resumed session binding while preserving events", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-history-"));
    const sessionDir = path.join(root, "sessions", "2026", "06", "18");
    await mkdir(sessionDir, { recursive: true });
    const sessionPath = path.join(sessionDir, "rollout-latest.jsonl");
    await writeFile(
      sessionPath,
      `${JSON.stringify(sessionMeta({
        cwd: "/work-123-issue-7",
        id: "session-issue",
        originator: "codex-tui",
        source: "cli",
        ciAgent: {
          sessionId: "session-issue",
          taskId: "previous-task",
          trigger: "ISSUE_ASSIGNED_PLAN",
          target: "issue_plan",
          projectId: 123,
          issueIid: 7,
        },
      }))}\n{"type":"event"}\n`,
      "utf8",
    );

    await expect(updateCodexExecSessionBinding({
      filePath: sessionPath,
      binding: {
        taskId: "current-task",
        trigger: "ISSUE_PLAN_REVISED",
        target: "issue_plan",
        projectId: 123,
        issueIid: 7,
      },
    })).resolves.toEqual({ status: "updated", filePath: sessionPath, sessionId: "session-issue" });

    const [firstLine, secondLine] = (await readFile(sessionPath, "utf8")).split("\n");
    expect(JSON.parse(firstLine ?? "")).toMatchObject({
      payload: {
        id: "session-issue",
        ciAgent: {
          sessionId: "session-issue",
          taskId: "current-task",
          trigger: "ISSUE_PLAN_REVISED",
          target: "issue_plan",
          projectId: 123,
          issueIid: 7,
        },
      },
    });
    expect(secondLine).toBe('{"type":"event"}');
  });

  it("round-trips credentialId through the rollout and matches it under the double-non-empty rule", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-history-"));
    const sessionDir = path.join(root, "sessions", "2026", "06", "18");
    await mkdir(sessionDir, { recursive: true });
    const filePath = path.join(sessionDir, "rollout-cred.jsonl");
    await writeFile(
      filePath,
      `${JSON.stringify(sessionMeta({ cwd: "/work-cred", id: "session-cred" }))}\n{"type":"event"}\n`,
      "utf8",
    );

    await updateCodexExecSessionBinding({
      filePath,
      binding: { taskId: "t-1", trigger: "ISSUE_PLAN", target: "issue_plan", projectId: 9, issueIid: 3, credentialId: "cred-a" },
    });
    const written = JSON.parse((await readFile(filePath, "utf8")).split("\n")[0]!) as {
      payload: { ciAgent: Record<string, unknown> };
    };
    expect(written.payload.ciAgent["credentialId"]).toBe("cred-a");

    const find = (credentialId?: string) =>
      findCodexExecSession({
        codexHome: root,
        cwd: "/work-cred",
        binding: { taskId: "t-1", trigger: "ISSUE_PLAN", target: "issue_plan", projectId: 9, issueIid: 3, ...(credentialId ? { credentialId } : {}) },
      });

    // 双非空才比较：切 enforce 前写下的 rollout 没有这个键，严格相等会让既有上下文永久失联。
    await expect(find("cred-a")).resolves.toMatchObject({ status: "found" });
    await expect(find()).resolves.toMatchObject({ status: "found" });
    await expect(find("cred-b")).resolves.toMatchObject({ status: "skipped" });
  });

  it("matches a rollout written before enforce against a task that now carries a credential", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-codex-history-"));
    const sessionDir = path.join(root, "sessions", "2026", "06", "18");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      path.join(sessionDir, "rollout-legacy.jsonl"),
      `${
        JSON.stringify(sessionMeta({
          cwd: "/work-legacy",
          id: "session-legacy",
          ciAgent: { taskId: "t-0", trigger: "ISSUE_PLAN", target: "issue_plan", projectId: 9, issueIid: 3 },
        }))
      }\n`,
      "utf8",
    );

    await expect(findCodexExecSession({
      codexHome: root,
      cwd: "/work-legacy",
      binding: { taskId: "t-0", trigger: "ISSUE_PLAN", target: "issue_plan", projectId: 9, issueIid: 3, credentialId: "cred-a" },
    })).resolves.toMatchObject({ status: "found" });
  });
});

function sessionMeta({
  cwd,
  id,
  originator = "codex_exec",
  source = "exec",
  ciAgent,
}: {
  cwd: string;
  id: string;
  originator?: string;
  source?: string;
  ciAgent?: Record<string, unknown>;
}) {
  return {
    timestamp: "2026-06-18T00:00:00.000Z",
    type: "session_meta",
    payload: {
      id,
      timestamp: "2026-06-18T00:00:00.000Z",
      cwd,
      originator,
      source,
      thread_source: "user",
      ...(ciAgent ? { ciAgent } : {}),
    },
  };
}
