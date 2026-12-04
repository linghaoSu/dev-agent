import { describe, expect, it } from "vitest";

import { reviewViewCapabilities, type ReviewViewCapabilityInput, type ReviewViewStatus } from "../packages/shared/src/index.ts";

/** docs/design/review-view-design.md §6.1 `ReviewViewCapabilities`. */

const everything: ReviewViewCapabilityInput = {
  lifecycleOpen: true,
  isDeveloper: true,
  hasWriteOAuth: true,
  isLoggedIn: true,
  hasSuggestionItems: true,
  actionsAvailable: true,
  hasDiff: true,
};

type Expected = { regenerate: boolean; approve: boolean; adopt: boolean; editViewer: boolean; comment: boolean; reply: boolean };

describe("reviewViewCapabilities", () => {
  it.each<[ReviewViewStatus, Expected]>([
    ["READY", { regenerate: true, approve: true, adopt: true, editViewer: true, comment: true, reply: true }],
    ["FAILED", { regenerate: true, approve: false, adopt: false, editViewer: true, comment: true, reply: true }],
    ["SUPERSEDED", { regenerate: true, approve: false, adopt: false, editViewer: true, comment: false, reply: true }],
    ["GENERATING", { regenerate: false, approve: false, adopt: false, editViewer: true, comment: true, reply: true }],
    ["SKIPPED", { regenerate: false, approve: false, adopt: false, editViewer: true, comment: true, reply: true }],
    ["CLOSED", { regenerate: false, approve: false, adopt: false, editViewer: false, comment: false, reply: false }],
  ])("for a fully privileged user on a %s view", (status, expected) => {
    expect(reviewViewCapabilities(status, everything)).toEqual(expected);
  });

  it("regenerate needs Developer access and an open lifecycle", () => {
    expect(reviewViewCapabilities("FAILED", { ...everything, isDeveloper: false }).regenerate).toBe(false);
    expect(reviewViewCapabilities("FAILED", { ...everything, lifecycleOpen: false }).regenerate).toBe(false);
  });

  it("approve and adopt need write OAuth; adopt also needs at least one suggestion item", () => {
    expect(reviewViewCapabilities("READY", { ...everything, hasWriteOAuth: false })).toMatchObject({ approve: false, adopt: false });
    expect(reviewViewCapabilities("READY", { ...everything, hasSuggestionItems: false })).toMatchObject({ approve: true, adopt: false });
  });

  it("approve and adopt are off while the lifecycle is no longer open", () => {
    expect(reviewViewCapabilities("READY", { ...everything, lifecycleOpen: false })).toMatchObject({ approve: false, adopt: false });
  });

  it.each<ReviewViewStatus>(["READY", "FAILED", "SUPERSEDED", "GENERATING", "SKIPPED", "CLOSED"])(
    "approve and adopt stay off on a %s view while the actions API does not exist",
    (status) => {
      const withActions = reviewViewCapabilities(status, everything);
      const withoutActions = reviewViewCapabilities(status, { ...everything, actionsAvailable: false });
      expect(withoutActions).toEqual({ ...withActions, approve: false, adopt: false });
    },
  );

  it("editViewer only needs a signed-in user", () => {
    const anonymous = {
      lifecycleOpen: true, isDeveloper: false, hasWriteOAuth: false, isLoggedIn: false, hasSuggestionItems: true, actionsAvailable: true, hasDiff: true,
    };
    expect(reviewViewCapabilities("READY", anonymous)).toEqual({
      regenerate: false, approve: false, adopt: false, editViewer: false, comment: false, reply: false,
    });
    expect(reviewViewCapabilities("READY", { ...anonymous, isLoggedIn: true }).editViewer).toBe(true);
  });

  describe("comment and reply (§13.5)", () => {
    it("both need write OAuth and an open lifecycle", () => {
      expect(reviewViewCapabilities("READY", { ...everything, hasWriteOAuth: false })).toMatchObject({ comment: false, reply: false });
      expect(reviewViewCapabilities("READY", { ...everything, lifecycleOpen: false })).toMatchObject({ comment: false, reply: false });
      // A read-only (Reporter, read_api) login can still mark hunks viewed but not comment.
      expect(reviewViewCapabilities("READY", { ...everything, hasWriteOAuth: false })).toMatchObject({ editViewer: true });
    });

    it("comment needs a diff to anchor on; reply does not", () => {
      expect(reviewViewCapabilities("FAILED", { ...everything, hasDiff: false })).toMatchObject({ comment: false, reply: true });
    });

    it("a superseded view still takes replies but no new comments", () => {
      expect(reviewViewCapabilities("SUPERSEDED", everything)).toMatchObject({ comment: false, reply: true });
    });

    it("do not depend on the P3 actions API or Developer access", () => {
      expect(reviewViewCapabilities("READY", { ...everything, actionsAvailable: false, isDeveloper: false }))
        .toMatchObject({ comment: true, reply: true });
    });
  });
});
