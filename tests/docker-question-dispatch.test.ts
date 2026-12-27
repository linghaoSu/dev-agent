import { afterEach, describe, expect, it, vi } from "vitest";

import { dispatchDockerPrivateQuestion } from "../apps/server/src/modules/review-view/docker-question-dispatch.ts";
import type { DockerPrivateQuestionAdmission } from "../apps/server/src/ports/review-view-question.ts";

const admission: DockerPrivateQuestionAdmission = {
  taskId: "private", questionId: "question", gitlabUserId: 31, credentialId: "pinned", model: "fixture",
  selection: { scope: "review", viewId: "view", viewTaskId: "producer", projectId: 7, iid: 3, generation: 1,
    review: { title: "Test", summary: "Synthetic" }, position: { headSha: "a", startSha: "b", baseSha: "c" } },
};

function fixture(limit = 1_800_000) {
  const admissions = {
    readPendingDockerAdmission: vi.fn(async () => admission),
    claimPendingDockerAdmission: vi.fn(async (): Promise<boolean | "deferred"> => true),
  };
  return { admissions, onUnclaimed: vi.fn(async () => {}), taskId: admission.taskId,
    runOwner: "worker", claimUntil: new Date(Date.now() + limit) };
}

describe("private Docker question dispatch", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("keeps a capacity wait separate from the one-shot Docker authorization retry", async () => {
    const task = fixture();
    const execute = vi.fn(async () => "done");
    task.admissions.claimPendingDockerAdmission.mockResolvedValueOnce("deferred");
    expect(await dispatchDockerPrivateQuestion({ ...task, authorize: async () => execute })).toBe("deferred");
    expect(task.onUnclaimed).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([60_000, 300_000])("bounds authorization and execution within a %i ms worker lease", async limit => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const task = fixture(limit);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const execute = vi.fn(async () => "done");
    expect(await dispatchDockerPrivateQuestion({ ...task, authorize: async () => execute })).toBe("done");
    const claim = Math.min(limit, 220_000);
    expect(task.admissions.claimPendingDockerAdmission).toHaveBeenCalledWith(admission, task.runOwner, new Date(now + claim));
    expect(timeout).toHaveBeenCalledWith(claim - 20_000);
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each(["timeout", "cancel", "error"])("never launches after authorization %s", async mode => {
    const task = fixture();
    const timeout = new AbortController();
    const caller = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const execute = vi.fn(async () => "late");
    let authorize!: (value: typeof execute) => void;
    const delayed = new Promise<typeof execute>(resolve => { authorize = resolve; });
    const result = await dispatchDockerPrivateQuestion({ ...task, signal: caller.signal, async authorize() {
      if (mode === "error") throw new Error("synthetic GitLab outage");
      (mode === "timeout" ? timeout : caller).abort();
      return delayed;
    } });
    expect(result).toBeUndefined();
    authorize(execute);
    await delayed;
    expect(task.onUnclaimed).toHaveBeenCalledTimes(mode === "cancel" ? 0 : 1);
    expect(task.admissions.claimPendingDockerAdmission).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
});
