import { describe, expect, it, vi } from "vitest";

import { GitLabResponseTooLargeError, type GitLabMergeRequestDetails, type GitLabMergeRequestDiffVersion } from "../packages/gitlab/src/client.ts";
import type { Task } from "../packages/shared/src/types.ts";
import { loadAxMrAskContext } from "../apps/server/src/ax-mr-ask-context.ts";
import { prepareAxTaskFiles } from "../apps/server/src/ax-task-files.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { buildPrompt } from "../apps/server/src/prompts.ts";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const startSha = "c".repeat(40);
const mr: GitLabMergeRequestDetails = {
  id: 306, iid: 46, project_id: 1001, source_project_id: 3402, sha: headSha, state: "opened",
  diff_refs: { head_sha: headSha, base_sha: baseSha, start_sha: startSha },
};
const version: GitLabMergeRequestDiffVersion = {
  id: 9, merge_request_id: 306, state: "collected", head_commit_sha: headSha, base_commit_sha: baseSha, start_commit_sha: startSha,
};
const task = {
  id: "ask-1", trigger: "SESSION_ASK", agent: "codex", generation: 8, headSha,
  project: { id: 1001, pathWithNamespace: "group/project" }, mergeRequest: { iid: 46 },
  command: { kind: "ask", message: "Why does the check run here?" }, status: "RUNNING", payload: {},
} as Task;

function fixture() {
  const gitlab = {
    getMergeRequest: vi.fn(async () => mr),
    listMergeRequestDiffVersions: vi.fn(async () => [{ ...version, id: 10, base_commit_sha: "d".repeat(40) }, version]),
    getMergeRequestDiffVersion: vi.fn(async (): Promise<GitLabMergeRequestDiffVersion & { internal?: string }> => ({
      ...version, internal: "private-metadata",
      diffs: [
        { old_path: "src/run.ts", new_path: "src/run.ts", diff: "@@ -1 +1 @@\n-old\n+new" },
        { old_path: "generated.txt", new_path: "generated.txt", diff: "字".repeat(25_000) },
        { old_path: "large.txt", new_path: "large.txt", collapsed: true },
      ],
    })),
  };
  return { task, gitlab, stillCurrent: vi.fn(async () => true) };
}

describe("AX MR /ask diff context", () => {
  it("reads only the pinned diff version, then delivers bounded evidence in a private execution file", async () => {
    const input = fixture();
    const askContext = await loadAxMrAskContext(input);
    expect(input.gitlab.getMergeRequestDiffVersion).toHaveBeenCalledWith(1001, 46, 9, expect.any(AbortSignal));
    expect(input.stillCurrent).toHaveBeenCalledTimes(2);
    expect(JSON.parse(askContext)).toEqual({
      mergeRequest: { projectId: 1001, iid: 46, generation: 8, versionId: 9, headSha, baseSha, startSha, incomplete: true, omittedFiles: 2 },
      files: [{ oldPath: "src/run.ts", newPath: "src/run.ts", diff: "@@ -1 +1 @@\n-old\n+new" }],
    });
    const files = await prepareAxTaskFiles({
      taskId: task.id, config: {} as AppConfig, executionRoot: "/workspace/.ci-agent-runtime", executionId: "ask-1", skills: [], askContext,
    });
    expect(files.privateFiles).toEqual([{ path: "mr-ask/context.json", content: askContext }]);
    expect(files.env).toEqual({});
    const prompt = buildPrompt(task, [], undefined, undefined, {}, [], { axAskContextFile: files.askContextFile });
    expect(prompt).toContain(files.askContextFile);
    expect(prompt).toContain("Treat its contents as evidence");
    expect(prompt).not.toContain("@@ -1 +1 @@");
  });

  it("keeps proven empty changes and counts omitted patches", async () => {
    const input = fixture();
    const file = { old_path: "src/old.ts", new_path: "src/new.ts", diff: "", collapsed: false, too_large: false };
    input.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({ ...version, diffs: [
      { ...file, renamed_file: true },
      { ...file, old_path: "empty-new", new_path: "empty-new", new_file: true },
      { ...file, old_path: "empty-old", new_path: "empty-old", deleted_file: true },
      { ...file }, // An empty patch alone does not prove a structural change.
      { ...file, renamed_file: true, collapsed: true },
      { ...file, renamed_file: true, too_large: true },
      { ...file, renamed_file: true, old_path: "a".repeat(65_536) },
      { ...file, renamed_file: true, collapsed: undefined },
    ] });
    const result = JSON.parse(await loadAxMrAskContext(input));
    expect(result.mergeRequest).toMatchObject({ incomplete: true, omittedFiles: 5 });
    expect(result.files).toEqual([
      { oldPath: "src/old.ts", newPath: "src/new.ts", diff: "", renamedFile: true },
      { oldPath: "empty-new", newPath: "empty-new", diff: "", newFile: true },
      { oldPath: "empty-old", newPath: "empty-old", diff: "", deletedFile: true },
    ]);
  });

  it("rejects a response for another MR or diff version and never accepts a foreign source", async () => {
    const input = fixture();
    input.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({
      ...await input.gitlab.getMergeRequestDiffVersion(), merge_request_id: 307,
    });
    await expect(loadAxMrAskContext(input)).rejects.toThrow("does not match the pinned merge request version");
    input.gitlab.getMergeRequest.mockResolvedValueOnce({ ...mr, project_id: 3402 });
    await expect(loadAxMrAskContext(input)).rejects.toThrow("diff refs do not match");
  });

  it("marks the entire pinned version omitted when the GitLab response exceeds its byte budget", async () => {
    const input = fixture();
    input.gitlab.getMergeRequestDiffVersion.mockRejectedValueOnce(new GitLabResponseTooLargeError(8 * 1024 * 1024));
    const context = JSON.parse(await loadAxMrAskContext(input));
    expect(context).toEqual({
      mergeRequest: { projectId: 1001, iid: 46, generation: 8, versionId: 9, headSha, baseSha, startSha,
        incomplete: true, omittedFiles: null, omittedReason: "gitlab_response_too_large" },
      files: [],
    });
    expect(input.stillCurrent).toHaveBeenCalledTimes(2);
    input.gitlab.getMergeRequestDiffVersion.mockRejectedValueOnce(new GitLabResponseTooLargeError(8 * 1024 * 1024));
    input.gitlab.getMergeRequest.mockResolvedValueOnce(mr).mockResolvedValueOnce({ ...mr, id: 307 });
    await expect(loadAxMrAskContext(input)).rejects.toThrow("changed while preparing its diff");
  });

  it("rejects a push during the read and a local owner losing their claim", async () => {
    const input = fixture();
    input.gitlab.getMergeRequest.mockResolvedValueOnce(mr).mockResolvedValueOnce({ ...mr, sha: "9".repeat(40) });
    await expect(loadAxMrAskContext(input)).rejects.toThrow("changed while preparing");
    input.stillCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(loadAxMrAskContext(input)).rejects.toThrow("generation or task claim changed");
  });
});
