import { expect, it } from "vitest";
import { taskForOperatorApi } from "../apps/server/src/http/operator-api.ts";
import { payloadWithoutProviderPreResolved } from "../apps/server/src/provider-config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { taskExecutionEvidence } from "../apps/server/src/task-execution-evidence.ts";
import { recordTaskBranch } from "../apps/server/src/worker-support/branch-readback.ts";

const before = "a".repeat(40), headSha = "b".repeat(40), other = "c".repeat(40);
const actor = { gitlabUserId: 17, username: "test", email: "test@example.test" };
const mr = { iid: 31, sourceBranch: "repair", targetBranch: "main" };
const project = { id: 101, pathWithNamespace: "fixture/project" };

it.each(["confirmed", "wrong branch", "other parent", "other author", "empty diff", "actor", "lost claim", "unavailable"])(
  "projects only a branch readback bound to this write (%s)", async mode => {
    const store = new InMemoryStore();
    const task = await store.createTask({ project, agent: "codex", trigger: "SLASH_FIX", mergeRequest: mr,
      command: { kind: "fix", instruction: "repair", noPlan: true }, headSha: before, generation: 1, triggerActor: actor, approvalActor: actor,
      payload: { noPlan: { headSha: before, generation: 1, noteId: "42" }, taskBranchReadback: { headSha } } });
    expect(task.payload).not.toHaveProperty("taskBranchReadback");
    await store.updateTask(task.id, { status: "RUNNING", runOwner: "worker", runClaimUntil: new Date(Date.now() + 60_000).toISOString() });
    const gitlab = {
      getMergeRequest: async () => ({ iid: mr.iid, state: "opened", source_project_id: project.id, target_project_id: project.id,
        source_branch: mr.sourceBranch, target_branch: mr.targetBranch, sha: headSha }),
      getCommit: async () => ({ id: headSha, parent_ids: [mode === "other parent" ? other : before],
        author_email: mode === "other author" ? "other@example.test" : actor.email, committer_email: actor.email }),
      compareRefs: async () => ({ diffs: mode === "empty diff" ? [] : [{ old_path: "demo", new_path: "demo" }] }),
      getBranchHeadSha: async () => {
        if (mode === "unavailable") throw new Error("private fixture error");
        return mode === "wrong branch" ? other : headSha;
      },
    };
    await recordTaskBranch(store, gitlab, task, mode === "lost claim" ? "other" : "worker",
      { ...mr, headSha }, { id: mode === "actor" ? 99 : actor.gitlabUserId, email: actor.email });
    const saved = (await store.getTask(task.id))!;
    expect(saved.status).toBe("RUNNING");
    if (mode !== "confirmed") {
      expect(taskExecutionEvidence(saved, []).effect).toBeUndefined();
      expect(JSON.stringify(await store.getLogs(saved.id))).not.toContain("private fixture error");
      return;
    }
    expect(taskExecutionEvidence(saved, []).effect).toEqual({ stage: "pushed", source: "source-branch", headSha });
    expect(taskForOperatorApi(saved).payload).not.toHaveProperty("taskBranchReadback");
    expect(payloadWithoutProviderPreResolved(saved.payload)).not.toHaveProperty("taskBranchReadback");
    for (const changed of [{ id: "other" }, { generation: 2 }, { mergeRequest: { ...mr, iid: 33 } },
      { project: { ...project, id: 102 } }, { triggerActor: { ...actor, gitlabUserId: 88 } }]) {
      expect(taskExecutionEvidence({ ...saved, ...changed }, []).effect).toBeUndefined();
    }
  });
