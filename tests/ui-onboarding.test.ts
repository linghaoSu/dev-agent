import { describe, expect, it, vi } from "vitest";
import { confirmReviewReceipt, readReviewEvent, type CredentialView } from "../apps/web/src/api.ts";
import { suggestedCredential } from "../apps/web/src/components/onboarding/CredentialGuide.tsx";
import { exampleUrl, guidePath, guidePosition, readPosition } from "../apps/web/src/components/onboarding/Guide.tsx";
import { matchesReviewReceipt, receiptPath, receiptReference, reviewNoteId } from "../apps/web/src/components/onboarding/QueueGuide.tsx";
import { makeWebTask } from "./helpers/web-task.ts";

describe("console first-run guide", () => {
  it("accepts a project-local comment number or GitLab fragment only", () => {
    expect(reviewNoteId(" #note_741 ")).toBe(741);
    expect(reviewNoteId("741")).toBe(741);
    for (const value of ["", "0", "#note_0", "-1", "1.5", "9007199254740992", "/another/project#note_741"]) {
      expect(reviewNoteId(value)).toBeUndefined();
    }
  });

  it("requires one project, MR and task for a replayed review comment, including at finish", async () => {
    const task = makeWebTask({ trigger: "SLASH_REVIEW", statusNoteId: "91", headSha: "a".repeat(40),
      mergeRequest: { iid: 8, sourceBranch: "feature", targetBranch: "main" } });
    const event = { mergeRequestIid: 8, taskId: task.id };
    const trace = { projectId: 1, noteId: 741, tasks: [{ id: task.id }], events: [
      { result: "matched:review", mergeRequestIid: 8 }, { result: "queued", ...event }, { result: "duplicate", ...event },
    ] };
    const signal = new AbortController().signal;
    const read = vi.spyOn(globalThis, "fetch");
    try {
      read.mockResolvedValueOnce(Response.json(trace));
      const target = await readReviewEvent(1, 741, signal);
      expect(target).toEqual({ projectId: 1, noteId: 741, ...event });
      expect(read).toHaveBeenCalledWith("/api/projects/1/gitlab-notes/741", { credentials: "same-origin", cache: "no-store", signal });
      if (typeof target === "string") throw Error("Missing review target");
      for (const mismatch of [
        { projectId: 2 }, { noteId: 742 }, { tasks: [{ id: task.id }, { id: "other" }] },
        { events: [...trace.events, { result: "duplicate", mergeRequestIid: 8 }] },
        { events: [{ result: "matched:review", issueIid: 8 }, { result: "queued", issueIid: 8, taskId: task.id }] },
        { events: [{ result: "matched:review", mergeRequestIid: 8 }, { result: "queued", ...event, mergeRequestIid: 9 }] },
        { events: [{ result: "matched:fix", mergeRequestIid: 8 }, { result: "queued", ...event }] },
        { tasks: [{ id: "other" }], events: [{ result: "matched:review", mergeRequestIid: 8 },
          { result: "duplicate", ...event, taskId: "other" }] },
      ]) {
        read.mockResolvedValueOnce(Response.json({ ...trace, ...mismatch }));
        expect(await confirmReviewReceipt(task, signal, target)).toBe(false);
      }
      read.mockResolvedValueOnce(Response.json({ ...trace, tasks: [], events: [{ result: "blocked:credential_scope_denied" }] }));
      expect(await readReviewEvent(1, 741, signal)).toBe("blocked");
      expect(read.mock.calls.every(([path]) => path === "/api/projects/1/gitlab-notes/741")).toBe(true);
    } finally { read.mockRestore(); }
  });

  it("confirms the selected task against a fresh GitLab receipt and rejects a different commit", async () => {
    const task = makeWebTask({ generation: 2, statusNoteId: "91", headSha: "a".repeat(40), mergeRequest: { iid: 8, sourceBranch: "feature", targetBranch: "main" } });
    const receipt = { taskId: task.id, projectId: task.project.id, mergeRequestIid: 8, headSha: task.headSha, generation: 2, noteId: "91" };
    const signal = new AbortController().signal;
    const read = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ ...receipt, headSha: "b".repeat(40) }))
      .mockResolvedValueOnce(Response.json({ ...receipt, generation: 1 }))
      .mockResolvedValueOnce(Response.json({ ...receipt, noteId: "92" }))
      .mockResolvedValueOnce(Response.json({ ...receipt, noteId: undefined, generation: undefined }))
      .mockResolvedValueOnce(new Response("", { status: 409 }))
      .mockResolvedValueOnce(Response.json(receipt));
    try {
      for (let i = 0; i < 5; i++) expect(await confirmReviewReceipt(task, signal)).toBe(false);
      expect(await confirmReviewReceipt(task, signal)).toBe(true);
      expect(read).toHaveBeenCalledWith("/api/tasks/" + task.id + "/review-receipt", { credentials: "same-origin", cache: "no-store", signal });
    } finally { read.mockRestore(); }
  });

  it("keeps only a validated project route and installed Agent across reloads", () => {
    const saved = JSON.stringify({ page: "credentials", projectId: "71", credentialId: "c", agent: "addon-agy", label: "sample" });
    expect(readPosition(saved, ["codex", "addon-agy"])).toEqual({ page: "credentials", projectId: "71", agent: "addon-agy" });
    expect(readPosition(saved, ["codex"])?.agent).toBeUndefined();
    expect(readPosition('{"page":"credentials","verify":true}', ["codex"])?.verify).toBe(true);
    expect(readPosition("bad json", [])).toBeUndefined();
    expect(readPosition('{"page":"binding","projectId":"71/../../settings"}', [])).toBeUndefined();
    expect(readPosition('{"page":"other"}', [])).toBeUndefined();
  });

  it("resumes at the original binding and forgets the selection when changing projects", () => {
    const progress = guidePosition("/settings/credentials", null, {
      page: "binding", projectId: "71", agent: "addon-agy", credentialId: "mine",
    })!;
    const back = guidePosition("/profile/71/settings", null, progress)!;
    expect(guidePath(back)).toBe("/profile/71/settings#credentials");
    expect(back).toMatchObject({ agent: "addon-agy", credentialId: "mine" });
    expect(guidePosition("/profile/12/settings", null, back)).toEqual({ projectId: "12", page: "binding" });
    expect(guidePosition("/profile/71/connection", null, back)).toEqual({ projectId: "71", page: "connection" });
    expect(guidePosition("/projects", null, back)).toEqual({ page: "projects" });
    expect(guidePosition("/settings/system", null, back)).toBeUndefined();
    expect(guidePath(guidePosition("/tasks", "71")!)).toBe("/tasks?project=71");
  });

  it("links to an independent localized example without forwarding private parameters", () => {
    expect(exampleUrl("https://github.com/linghaoSu/dev-agent", "zh-CN"))
      .toBe("https://linghaosu.github.io/dev-agent/zh/guide/onboarding.html");
    expect(exampleUrl("https://linghaosu.github.io/dev-agent/", "en"))
      .toBe("https://linghaosu.github.io/dev-agent/guide/onboarding.html");
    for (const invalid of ["", "javascript:alert()", "https://docs.example/console?project=71#alice", "https://github.com/other/project"]) {
      expect(exampleUrl(invalid, "en")).toBeUndefined();
    }
  });

  it("distinguishes verified compatible credentials from pending and failed logins", () => {
    const credential: CredentialView = {
      id: "default", agent: "codex", label: "demo", method: "apikey", verifiedOk: true,
      ownerGitlabUserId: 42, ownerUsername: "operator", createdAt: "2026-12-01", updatedAt: "2026-12-01",
    };
    const rows: CredentialView[] = [
      { ...credential, id: "failed", verifiedOk: false },
      { ...credential, id: "missing", disabledReason: "disabled" },
      { ...credential, id: "pending", method: "copilot", copilotPending: true, verifiedOk: undefined },
      credential,
      { ...credential, id: "gemini", agent: "addon-agy" },
      { ...credential, id: "mapped", method: "openai_chat_as_anthropic" },
    ];
    expect(suggestedCredential(rows, "codex")?.id).toBe("default");
    expect(suggestedCredential(rows, "addon-agy")?.id).toBe("gemini");
    expect(suggestedCredential(rows, "claude")?.id).toBe("mapped");
    expect(suggestedCredential(rows, "opencode")?.id).toBe("mapped");
    expect(suggestedCredential(rows, "codex", "failed")?.verifiedOk).toBe(false);
    expect(suggestedCredential(rows, "codex", "pending")?.copilotPending).toBe(true);
    expect(suggestedCredential(rows, "codex", "removed")).toBeUndefined();
    expect(suggestedCredential(rows, "codex", undefined, true)).toBeUndefined();
  });

  it("requires a read-back of the selected MR review and a report for this generation and head", () => {
    const review = makeWebTask({
      status: "COMPLETED", trigger: "SLASH_REVIEW", reportStatus: "REPORTED", statusNoteId: "91",
      mergeRequest: { iid: 8, sourceBranch: "feature", targetBranch: "main" },
      headSha: "a".repeat(40), reportableHeadSha: "a".repeat(40), generation: 2, reportableGeneration: 2,
    });
    expect(receiptPath(review)).toBe("/tasks?project=1&task=task-1&receipt=task-1.2." + "a".repeat(40) + ".91");
    expect(receiptReference({ ...review, id: "task-2" })).not.toBe(receiptReference(review));
    expect(receiptReference({ ...review, statusNoteId: "opaque-value" })).toBeUndefined();
    expect(receiptReference({ ...review, headSha: "abc" })).toBeUndefined();
    expect(receiptPath({ ...review, reportStatus: undefined })).toBeUndefined();
    expect(matchesReviewReceipt(review, "1")).toBe(true);
    expect(matchesReviewReceipt(review, "2")).toBe(false);
    const invalid: Partial<typeof review>[] = [
      { status: "PENDING" }, { trigger: "SLASH_FIX" }, { mergeRequest: undefined }, { reportStatus: undefined },
      { reportableGeneration: 1 }, { reportableHeadSha: "b".repeat(40) }, { reportableHeadSha: undefined },
    ];
    for (const patch of invalid) expect(matchesReviewReceipt({ ...review, ...patch }, "1")).toBe(false);
  });
});
