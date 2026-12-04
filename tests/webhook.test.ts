import { describe, expect, it } from "vitest";

import {
  headShaFromMergeRequestPayload,
  issueAutomationIntentFromPayload,
  issueLabelNamesFromPayload,
  issueFromPayload,
  mergeRequestFromPayload,
  shouldCloseMergeRequestLifecycle,
  shouldCreateAssignedReviewTask,
  shouldCreateIssuePlanTask,
  shouldAutoAssignBotReviewer,
  shouldConsiderBotSelfReviewTask,
  shouldConsiderMergeRequestAutoFixTask,
  shouldConsiderMergeRequestPipelineFailedTask,
  shouldCreateMergeRequestReviewFollowupTask,
  shouldProcessSlashCommand,
  shouldRerunMergeRequestReview,
  isMergeRequestReviewReRequested,
  shouldStopMergeRequestLifecycle,
} from "../packages/gitlab/src/index.ts";
import type { GitLabWebhookPayload } from "../packages/shared/src/index.ts";

const config = { botUsername: "labmate", ignoredUsers: ["ci-bot"], mergeRequestReviewTrigger: "assignee" as const };
const reviewerConfig = { ...config, mergeRequestReviewTrigger: "reviewer" as const };
const autoFixConfig = { ...config, mrAutoFixEnabled: true };

describe("GitLab webhook decisions", () => {
  it("creates a review task when an opened MR is assigned to the bot", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "merge_request",
      user: { username: "alice" },
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 7,
        state: "opened",
        action: "update",
        source_branch: "feature",
        target_branch: "main",
      },
      changes: {
        assignees: { current: [{ username: "labmate" }] },
      },
    };

    expect(shouldCreateAssignedReviewTask(payload, config)).toBe(true);
  });

  it("creates a review task when an opened MR requests the bot as reviewer", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "merge_request",
      user: { username: "alice" },
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 7,
        state: "opened",
        action: "update",
        source_branch: "feature",
        target_branch: "main",
      },
      changes: {
        reviewers: { current: [{ username: "labmate" }] },
      },
    };

    expect(shouldCreateAssignedReviewTask(payload, reviewerConfig)).toBe(true);
    expect(shouldCreateAssignedReviewTask(payload, config)).toBe(false);
  });

  it("creates a review task when GitLab sends tuple reviewer changes", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "merge_request",
      user: { username: "alice" },
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 7,
        state: "opened",
        action: "update",
        source_branch: "feature",
        target_branch: "main",
      },
      changes: {
        reviewers: [
          [{ username: "alice" }],
          [{ username: "alice" }, { username: "labmate" }],
        ],
      },
    };

    expect(shouldCreateAssignedReviewTask(payload, reviewerConfig)).toBe(true);
  });

  it("creates a review task when GitLab sends tuple assignee changes", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "merge_request",
      user: { username: "alice" },
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 7,
        state: "opened",
        action: "update",
        source_branch: "feature",
        target_branch: "main",
      },
      changes: {
        assignees: [
          [{ username: "alice" }],
          [{ username: "alice" }, { username: "labmate" }],
        ],
      },
    };

    expect(shouldCreateAssignedReviewTask(payload, config)).toBe(true);
  });

  it("creates a review task when a newly opened MR already lists the bot reviewer", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "merge_request",
      user: { username: "alice" },
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 7,
        state: "opened",
        action: "open",
        source_branch: "feature",
        target_branch: "main",
      },
      reviewers: [{ username: "labmate" }],
    };

    expect(shouldCreateAssignedReviewTask(payload, reviewerConfig)).toBe(true);
  });

  it("allows bot self-review only for bot reviewer events in reviewer mode", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "merge_request",
      user: { username: "labmate" },
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 7,
        state: "opened",
        action: "update",
        source_branch: "feature",
        target_branch: "main",
      },
      changes: {
        reviewers: { current: [{ username: "labmate" }] },
      },
    };

    expect(shouldCreateAssignedReviewTask(payload, reviewerConfig)).toBe(false);
    expect(shouldConsiderBotSelfReviewTask(payload, reviewerConfig)).toBe(true);
    expect(shouldConsiderBotSelfReviewTask(payload, config)).toBe(false);
    expect(shouldConsiderBotSelfReviewTask({
      ...payload,
      changes: undefined,
      reviewers: [{ username: "labmate" }],
    }, reviewerConfig)).toBe(false);
  });

  it("allows bot self-review for newly opened bot reviewer MRs but ignores generic bot updates", () => {
    const openedPayload: GitLabWebhookPayload = {
      object_kind: "merge_request",
      user: { username: "labmate" },
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 7,
        state: "opened",
        action: "open",
        source_branch: "feature",
        target_branch: "main",
      },
      reviewers: [{ username: "labmate" }],
    };

    expect(shouldConsiderBotSelfReviewTask(openedPayload, reviewerConfig)).toBe(true);
    expect(shouldConsiderBotSelfReviewTask({
      ...openedPayload,
      object_attributes: {
        ...openedPayload.object_attributes,
        action: "update",
      },
    }, reviewerConfig)).toBe(false);
  });

  it("auto-assigns the bot as reviewer only for newly opened MRs in enabled reviewer mode", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "merge_request",
      user: { username: "alice" },
      project: { id: 123, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 7,
        state: "opened",
        action: "open",
        source_branch: "feature",
        target_branch: "main",
      },
    };

    expect(shouldAutoAssignBotReviewer(payload, {
      ...reviewerConfig,
      autoAssignBotReviewer: true,
    })).toBe(true);
    expect(shouldAutoAssignBotReviewer(payload, {
      ...reviewerConfig,
      autoAssignBotReviewer: false,
    })).toBe(false);
    expect(shouldAutoAssignBotReviewer(payload, {
      ...config,
      autoAssignBotReviewer: true,
    })).toBe(false);
    expect(shouldAutoAssignBotReviewer({
      ...payload,
      object_attributes: {
        ...payload.object_attributes,
        action: "update",
      },
    }, {
      ...reviewerConfig,
      autoAssignBotReviewer: true,
    })).toBe(false);
    expect(shouldAutoAssignBotReviewer({
      ...payload,
      user: { username: "labmate" },
    }, {
      ...reviewerConfig,
      autoAssignBotReviewer: true,
    })).toBe(false);
  });

  it("honors the optional auto-reviewer project allowlist by id or path", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "merge_request",
      user: { username: "alice" },
      project: { id: 123, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 7,
        state: "opened",
        action: "open",
        source_branch: "feature",
        target_branch: "main",
      },
    };

    expect(shouldAutoAssignBotReviewer(payload, {
      ...reviewerConfig,
      autoAssignBotReviewer: true,
      autoAssignBotReviewerProjects: ["123"],
    })).toBe(true);
    expect(shouldAutoAssignBotReviewer(payload, {
      ...reviewerConfig,
      autoAssignBotReviewer: true,
      autoAssignBotReviewerProjects: ["group/project"],
    })).toBe(true);
    expect(shouldAutoAssignBotReviewer(payload, {
      ...reviewerConfig,
      autoAssignBotReviewer: true,
      autoAssignBotReviewerProjects: ["other/project"],
    })).toBe(false);
  });

  it("extracts source and target projects from merge request object attributes", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "merge_request",
      user: { username: "alice" },
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 7,
        title: "Fork contribution",
        state: "opened",
        action: "update",
        source_branch: "feature",
        target_branch: "main",
        source_project_id: 2,
        target_project_id: 1,
        source: {
          id: 2,
          path_with_namespace: "fork/project",
          web_url: "https://gitlab.example/fork/project",
          default_branch: "main",
        },
        target: {
          id: 1,
          path_with_namespace: "group/project",
          web_url: "https://gitlab.example/group/project",
          default_branch: "main",
        },
      },
    };

    expect(mergeRequestFromPayload(payload)).toMatchObject({
      iid: 7,
      title: "Fork contribution",
      sourceBranch: "feature",
      targetBranch: "main",
      sourceProject: {
        id: 2,
        pathWithNamespace: "fork/project",
        webUrl: "https://gitlab.example/fork/project",
        defaultBranch: "main",
      },
      targetProject: {
        id: 1,
        pathWithNamespace: "group/project",
        webUrl: "https://gitlab.example/group/project",
        defaultBranch: "main",
      },
    });
  });

  it("ignores bot-authored assigned events", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "merge_request",
      user: { username: "labmate" },
      object_attributes: {
        iid: 7,
        state: "opened",
        source_branch: "feature",
        target_branch: "main",
      },
      assignees: [{ username: "labmate" }],
    };

    expect(shouldCreateAssignedReviewTask(payload, config)).toBe(false);
  });

  it("accepts slash commands from normal users", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "note",
      user: { username: "alice" },
      object_attributes: { note: "/review --scope full" },
    };

    expect(shouldProcessSlashCommand(payload, config)).toBe(true);
  });

  it("keeps /fix and /batch slash commands enabled when MR auto-fix is disabled", () => {
    for (const note of ["/fix implement the requested change", "/batch\n- fix the first issue"]) {
      const payload: GitLabWebhookPayload = {
        object_kind: "note",
        user: { username: "alice" },
        object_attributes: { note },
      };

      expect(shouldProcessSlashCommand(payload, { ...config, mrAutoFixEnabled: false })).toBe(true);
    }
  });

  it("detects relevant MR auto-fix comments and filters CI Agent noise", () => {
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({ resolvable: false }), autoFixConfig)).toBe(true);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({
      username: "labmate",
      note: "<!-- ci-agent:comment-kind=review -->\nReview finding",
    }), autoFixConfig)).toBe(true);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({ note: "/fix please" }), autoFixConfig)).toBe(false);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({ note: "/lgtm" }), autoFixConfig)).toBe(false);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({
      username: "sample-bot",
      note: "PR Preview: http://preview.example.invalid/sample-ui-mr-1433",
      noteType: "Note",
      resolvable: false,
    }), autoFixConfig)).toBe(false);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({ note: "[Image #1]" }), autoFixConfig)).toBe(true);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({
      note: "![Image #1](/uploads/preview.png)",
    }), autoFixConfig)).toBe(true);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({
      note: "这个截图里的按钮位置需要调整。\n\n[Image #1]",
    }), autoFixConfig)).toBe(true);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({
      username: "labmate",
      note: "<!-- ci-agent:comment-kind=status -->\n### CI Agent 任务已排队",
    }), autoFixConfig)).toBe(false);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({
      username: "labmate",
      note: "<!-- ci-agent:comment-kind=plan-action -->\n### CI Agent MR 修复计划修订已入队",
    }), autoFixConfig)).toBe(false);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({
      username: "labmate",
      note: [
        "<!-- ci-agent:comment-kind=plan-action -->",
        "反馈：",
        "",
        "<!-- ci-agent:comment-kind=review -->",
        "Please revise the plan.",
      ].join("\n"),
    }), autoFixConfig)).toBe(false);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({ username: "ci-bot" }), autoFixConfig)).toBe(false);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({ action: "update" }), autoFixConfig)).toBe(false);
    expect(shouldConsiderMergeRequestAutoFixTask(reviewSuggestionPayload({ mrState: "closed" }), autoFixConfig)).toBe(false);
  });

  it("ignores automatic MR auto-fix comments unless MR auto-fix is explicitly enabled", () => {
    expect(shouldConsiderMergeRequestAutoFixTask(
      reviewSuggestionPayload({ resolvable: false }),
      config,
    )).toBe(false);
    expect(shouldConsiderMergeRequestAutoFixTask(
      reviewSuggestionPayload({ resolvable: false }),
      { ...config, mrAutoFixEnabled: false },
    )).toBe(false);
  });

  it("detects failed pipeline webhooks for MR auto-fix handling", () => {
    expect(shouldConsiderMergeRequestPipelineFailedTask({
      object_kind: "pipeline",
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        id: 111,
        status: "failed",
      },
    }, { mrAutoFixEnabled: true })).toBe(true);
    expect(shouldConsiderMergeRequestPipelineFailedTask({
      object_kind: "pipeline",
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        id: 111,
        status: "success",
      },
    })).toBe(false);
    expect(shouldConsiderMergeRequestPipelineFailedTask({
      object_kind: "note",
      object_attributes: {
        status: "failed",
      },
    })).toBe(false);
  });

  it("ignores failed pipeline webhooks unless MR auto-fix is explicitly enabled", () => {
    expect(shouldConsiderMergeRequestPipelineFailedTask({
      object_kind: "pipeline",
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        id: 111,
        status: "failed",
      },
    })).toBe(false);
    expect(shouldConsiderMergeRequestPipelineFailedTask({
      object_kind: "pipeline",
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        id: 111,
        status: "failed",
      },
    }, { mrAutoFixEnabled: false })).toBe(false);
  });

  it("detects issue assignment to the bot for handoff", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "issue",
      user: { username: "alice" },
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 11,
        title: "Plan the rollout",
        description: "Need a staged implementation plan.",
        state: "opened",
        action: "update",
      },
      changes: {
        assignees: { current: [{ username: "labmate" }] },
      },
    };

    expect(shouldCreateIssuePlanTask(payload, config)).toBe(true);
    expect(issueFromPayload(payload)).toEqual({
      iid: 11,
      title: "Plan the rollout",
      description: "Need a staged implementation plan.",
      state: "opened",
    });
  });

  it("extracts issue labels from supported webhook payload locations", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "issue",
      object_attributes: {
        iid: 11,
        labels: [{ title: "kind/bug" }],
      },
      labels: [{ name: "team/frontend" }],
      changes: {
        labels: { current: [{ title: "copilot/planned" }] },
      },
      issue: {
        iid: 11,
        labels: [{ title: "priority/high" }],
      },
    };

    expect(issueLabelNamesFromPayload(payload)).toEqual([
      "kind/bug",
      "team/frontend",
      "copilot/planned",
      "priority/high",
    ]);
    expect(issueFromPayload(payload)).toMatchObject({
      iid: 11,
      labels: ["kind/bug", "team/frontend", "copilot/planned", "priority/high"],
    });
  });

  it("detects issue label automation intent with planned implementation taking priority", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "issue",
      user: { username: "alice" },
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 11,
        title: "Fix rollout",
        state: "opened",
        action: "update",
        labels: [{ title: "kind/bug" }, { title: "copilot/planned" }],
      },
      changes: {
        assignees: { previous: [], current: [{ username: "labmate" }] },
      },
    };

    expect(issueAutomationIntentFromPayload(payload, {
      ...config,
      issuePlanTriggerLabels: ["kind/bug"],
      issuePlannedImplementationLabels: ["copilot/planned"],
    })).toBe("implementation");
  });

  it("detects bug label automation and avoids generic assigned issue updates", () => {
    const payload: GitLabWebhookPayload = {
      object_kind: "issue",
      user: { username: "alice" },
      project: { id: 1, path_with_namespace: "group/project" },
      object_attributes: {
        iid: 11,
        title: "Fix rollout",
        state: "opened",
        action: "update",
        labels: [{ title: "kind/bug" }],
      },
      changes: {
        labels: { previous: [], current: [{ title: "kind/bug" }] },
      },
      assignees: [{ username: "labmate" }],
    };

    expect(issueAutomationIntentFromPayload(payload, {
      ...config,
      issuePlanTriggerLabels: ["kind/bug"],
      issuePlannedImplementationLabels: ["copilot/planned"],
    })).toBe("plan");
    expect(issueAutomationIntentFromPayload({
      ...payload,
      changes: undefined,
    }, {
      ...config,
      issuePlanTriggerLabels: ["kind/bug"],
      issuePlannedImplementationLabels: ["copilot/planned"],
    })).toBeUndefined();
    expect(issueAutomationIntentFromPayload({
      ...payload,
      assignees: [],
    }, {
      ...config,
      issuePlanTriggerLabels: ["kind/bug"],
      issuePlannedImplementationLabels: ["copilot/planned"],
    })).toBeUndefined();
  });

  describe("shouldRerunMergeRequestReview: which MR update events rerun an automatic review", () => {
    function update(patch: Partial<GitLabWebhookPayload> & { oldrev?: string } = {}): GitLabWebhookPayload {
      const { oldrev, ...rest } = patch;
      return {
        object_kind: "merge_request",
        user: { username: "alice" },
        object_attributes: {
          iid: 7,
          state: "opened",
          action: "update",
          source_branch: "feature",
          target_branch: "main",
          last_commit: { id: "new-sha" },
          ...(oldrev ? { oldrev } : {}),
        },
        reviewers: [{ username: "labmate" }],
        ...rest,
      } as GitLabWebhookPayload;
    }

    it.each([
      ["assignee", { changes: { assignees: { previous: [], current: [{ username: "alice" }] } } }],
      ["title", { changes: { title: { previous: "a", current: "b" } } }],
      ["labels", { changes: { labels: { previous: [], current: [{ title: "kind/bug" }] } } }],
      ["description", { changes: { description: { previous: "a", current: "b" } } }],
      ["reviewer list edited while the bot stays", { changes: { reviewers: { previous: [{ username: "labmate" }], current: [{ username: "labmate" }, { username: "bob" }] } } }],
    ] as const)("does not rerun for an update that only changes the %s", (_name, patch) => {
      expect(shouldRerunMergeRequestReview(update(patch as Partial<GitLabWebhookPayload>), reviewerConfig)).toBe(false);
    });

    it("reruns for an update that pushed new commits", () => {
      expect(shouldRerunMergeRequestReview(update({ oldrev: "old-sha", changes: { title: { previous: "a", current: "b" } } } as never), reviewerConfig)).toBe(true);
    });

    it.each([
      ["object shape", { reviewers: { previous: [{ username: "alice" }], current: [{ username: "alice" }, { username: "labmate" }] } }],
      ["tuple shape", { reviewers: [[], [{ username: "labmate" }]] }],
    ])("reruns when the bot is (re)added as reviewer (%s)", (_name, changes) => {
      expect(shouldRerunMergeRequestReview(update({ changes } as never), reviewerConfig)).toBe(true);
    });

    // Shapes from GitLab's webhook docs ("Re-request review events" / "Submit review events").
    const reviewerEntry = (state: string, reRequested: boolean) => ({ id: 1126, username: "labmate", state, re_requested: reRequested });

    // The delivery GitLab 18.11.9 sent for "Re-request review" on the bot (captured on a previous review, email redacted):
    // the bot never submits a review, so its state stays "unreviewed"; only re_requested flips.
    const reRequestChanges = {
      updated_at: { previous: "2026-11-23 17:20:00 +0800", current: "2026-11-23 17:21:00 +0800" },
      reviewers: {
        previous: [{ id: 1126, name: "dev-agent-bot", username: "labmate", email: "[REDACTED]", state: "unreviewed", re_requested: false }],
        current: [{ id: 1126, name: "dev-agent-bot", username: "labmate", email: "[REDACTED]", state: "unreviewed", re_requested: true }],
      },
    };

    it("reruns when the bot's review is re-requested (captured GitLab 18.11.9 delivery)", () => {
      const payload = update({ changes: reRequestChanges, reviewers: [{ username: "labmate", state: "unreviewed", re_requested: true }] } as never);
      expect(shouldRerunMergeRequestReview(payload, reviewerConfig)).toBe(true);
      expect(isMergeRequestReviewReRequested(payload, reviewerConfig)).toBe(true);
    });

    it("reruns for the docs' tuple shape of a re-request too", () => {
      const changes = { reviewers: [[reviewerEntry("approved", false)], [reviewerEntry("unreviewed", true)]] };
      expect(shouldRerunMergeRequestReview(update({ changes } as never), reviewerConfig)).toBe(true);
    });

    it("does not rerun for a submitted review, where re_requested stays false", () => {
      const changes = { reviewers: [[reviewerEntry("review_started", false)], [reviewerEntry("requested_changes", false)]] };
      expect(shouldRerunMergeRequestReview(update({ changes } as never), reviewerConfig)).toBe(false);
    });

    it("cannot recognise a re-request on a GitLab without the re_requested field, the bot's entries being identical", () => {
      const changes = { reviewers: { previous: [{ username: "labmate", state: "unreviewed" }], current: [{ username: "labmate", state: "unreviewed" }] } };
      expect(shouldRerunMergeRequestReview(update({ changes } as never), reviewerConfig)).toBe(false);
      expect(isMergeRequestReviewReRequested(update({ changes } as never), reviewerConfig)).toBe(false);
    });

    it.each([
      ["with re_requested", { previous: [reviewerEntry("approved", false), { username: "bob", state: "unreviewed", re_requested: false }], current: [reviewerEntry("approved", false)] }],
      ["without re_requested", { previous: [{ username: "labmate", state: "approved" }, { username: "bob", state: "unreviewed" }], current: [{ username: "labmate", state: "approved" }] }],
      ["adding another reviewer", { previous: [{ username: "labmate", state: "unreviewed" }], current: [{ username: "labmate", state: "unreviewed" }, { username: "bob", state: "unreviewed" }] }],
    ])("does not rerun when only another reviewer changes, the bot's entry staying identical (%s)", (_name, reviewers) => {
      expect(shouldRerunMergeRequestReview(update({ changes: { reviewers } } as never), reviewerConfig)).toBe(false);
    });

    it("does not treat a re-request as a trigger in assignee mode", () => {
      const changes = { reviewers: [[reviewerEntry("approved", false)], [reviewerEntry("unreviewed", true)]], assignees: { previous: [{ username: "alice" }], current: [{ username: "alice" }] } };
      expect(shouldRerunMergeRequestReview(update({ changes } as never), config)).toBe(false);
    });

    it("follows the configured trigger field", () => {
      const assigned = update({ changes: { assignees: { previous: [], current: [{ username: "labmate" }] } } } as never);
      expect(shouldRerunMergeRequestReview(assigned, config)).toBe(true);
      expect(shouldRerunMergeRequestReview(assigned, reviewerConfig)).toBe(false);
    });

    it("keeps the previous behaviour for non-update actions and for deliveries without trigger-field data", () => {
      for (const action of ["open", "reopen"]) {
        const payload = update();
        (payload.object_attributes as Record<string, unknown>).action = action;
        expect(shouldRerunMergeRequestReview(payload, reviewerConfig), action).toBe(true);
      }
      // Self-hosted CE deliveries without `reviewers` / `changes.reviewers`: whether the bot was just added is unknowable.
      const { reviewers: _omitted, ...withoutReviewers } = update({ changes: { title: { previous: "a", current: "b" } } } as never);
      expect(shouldRerunMergeRequestReview(withoutReviewers as GitLabWebhookPayload, reviewerConfig)).toBe(true);
    });

    it("still reads the payload head for the reservation", () => {
      expect(headShaFromMergeRequestPayload(update())).toBe("new-sha");
    });
  });

  it("detects merge request lifecycle close events", () => {
    expect(
      shouldCloseMergeRequestLifecycle({
        object_kind: "merge_request",
        object_attributes: {
          iid: 7,
          state: "merged",
          action: "merge",
          source_branch: "feature",
          target_branch: "main",
        },
      }),
    ).toBe(true);
  });

  it("detects bot unassignment as a lifecycle stop event", () => {
    expect(
      shouldStopMergeRequestLifecycle(
        {
          object_kind: "merge_request",
          object_attributes: {
            iid: 7,
            state: "opened",
            action: "update",
            source_branch: "feature",
            target_branch: "main",
          },
          changes: {
            assignees: {
              previous: [{ username: "labmate" }],
              current: [{ username: "alice" }],
            },
          },
        },
        config,
      ),
    ).toBe(true);
  });

  it("detects bot reviewer removal as a lifecycle stop event in reviewer mode", () => {
    expect(
      shouldStopMergeRequestLifecycle(
        {
          object_kind: "merge_request",
          object_attributes: {
            iid: 7,
            state: "opened",
            action: "update",
            source_branch: "feature",
            target_branch: "main",
          },
          changes: {
            reviewers: {
              previous: [{ username: "labmate" }],
              current: [{ username: "alice" }],
            },
          },
        },
        reviewerConfig,
      ),
    ).toBe(true);
  });

  it("detects bot reviewer removal from tuple reviewer changes", () => {
    expect(
      shouldStopMergeRequestLifecycle(
        {
          object_kind: "merge_request",
          object_attributes: {
            iid: 7,
            state: "opened",
            action: "update",
            source_branch: "feature",
            target_branch: "main",
          },
          changes: {
            reviewers: [
              [{ username: "labmate" }, { username: "alice" }],
              [{ username: "alice" }],
            ],
          },
        },
        reviewerConfig,
      ),
    ).toBe(true);
  });

  it("detects unresolved human review suggestions on bot-authored merge requests", () => {
    expect(shouldCreateMergeRequestReviewFollowupTask(reviewSuggestionPayload(), config, {
      author: { username: "labmate" },
      sha: "sha-1",
    })).toBe(true);
  });

  it("detects unresolved discussion-note replies on bot-authored merge requests", () => {
    expect(shouldCreateMergeRequestReviewFollowupTask(reviewSuggestionPayload({ noteType: "DiscussionNote" }), config, {
      author: { username: "labmate" },
      sha: "sha-1",
    })).toBe(true);
  });

  it.each([
    ["resolved suggestion", reviewSuggestionPayload({ resolved: true }), { author: { username: "labmate" } }],
    ["bot-authored note", reviewSuggestionPayload({ username: "labmate" }), { author: { username: "labmate" } }],
    ["ignored-user note", reviewSuggestionPayload({ username: "ci-bot" }), { author: { username: "labmate" } }],
    ["slash command", reviewSuggestionPayload({ note: "/fix please" }), { author: { username: "labmate" } }],
    ["lgtm slash command", reviewSuggestionPayload({ note: "/lgtm" }), { author: { username: "labmate" } }],
    ["preview link reply", reviewSuggestionPayload({
      note: "PR Preview: http://preview.example.invalid/sample-ui-mr-1433",
    }), { author: { username: "labmate" } }],
    ["ordinary non-resolvable note", reviewSuggestionPayload({ resolvable: false }), { author: { username: "labmate" } }],
    ["missing discussion id", reviewSuggestionPayload({ discussionId: null }), { author: { username: "labmate" } }],
    ["missing resolved state", reviewSuggestionPayload({ resolved: null }), { author: { username: "labmate" } }],
    ["missing resolvable state", reviewSuggestionPayload({ resolvable: null }), { author: { username: "labmate" } }],
    ["edited review note", reviewSuggestionPayload({ action: "update" }), { author: { username: "labmate" } }],
    ["closed MR", reviewSuggestionPayload({ mrState: "closed" }), { author: { username: "labmate" } }],
    ["non-bot-authored MR", reviewSuggestionPayload(), { author: { username: "alice" } }],
  ] satisfies Array<[string, GitLabWebhookPayload, { author?: { username?: string } }]>)(
    "ignores %s for review follow-up",
    (_label, payload, details) => {
      expect(shouldCreateMergeRequestReviewFollowupTask(payload, { ...config, ignoredUsers: ["ci-bot"] }, details)).toBe(false);
    },
  );
});

function reviewSuggestionPayload(options: {
  username?: string;
  note?: string;
  resolved?: boolean | null;
  resolvable?: boolean | null;
  discussionId?: string | null;
  action?: string;
  mrState?: string;
  noteType?: string;
} = {}): GitLabWebhookPayload {
  const objectAttributes: Record<string, unknown> = {
    id: 987,
    note: options.note ?? "请处理这个边界情况。",
    noteable_type: "MergeRequest",
    type: options.noteType ?? "DiffNote",
  };
  if (options.discussionId !== null) {
    objectAttributes["discussion_id"] = options.discussionId ?? "discussion-1";
  }
  if (options.resolvable !== null) {
    objectAttributes["resolvable"] = options.resolvable ?? true;
  }
  if (options.resolved !== null) {
    objectAttributes["resolved"] = options.resolved ?? false;
  }
  if (options.action) {
    objectAttributes["action"] = options.action;
  }

  return {
    object_kind: "note",
    event_type: "note",
    user: { username: options.username ?? "alice" },
    project: { id: 1, path_with_namespace: "group/project" },
    object_attributes: objectAttributes,
    merge_request: {
      iid: 7,
      title: "Bot draft MR",
      state: options.mrState ?? "opened",
      source_branch: "ci-agent/issue-7-task-abcd1234",
      target_branch: "main",
    },
  };
}
