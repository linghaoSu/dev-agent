import { describe, expect, it } from "vitest";

import { legacySettingsLink, localSettingsReturn, scopeSettingsLink } from "../apps/web/src/views/settings/scope-links.ts";

describe("project settings bookmarks", () => {
  it("uses just the project ID, preserving the requested slot and draft", () => {
    const params = new URLSearchParams({ scope: "project:43", label: "wrong/group", slot: "review", skill: "p:s" });
    expect(legacySettingsLink(params, "#skill-binding")).toBe("/profile/43/settings?slot=review&skill=p%3As#skill-binding");
    expect(legacySettingsLink(params, "#project-connection")).toBe("/projects/manage?slot=review&skill=p%3As#project-connection");
  });

  it("places group scopes on their own page and keeps first-selection intent", () => {
    const params = new URLSearchParams({ slot: "extra", skill: "team:tool" });
    expect(legacySettingsLink(params, "#skill-binding")).toBe("/projects/manage?slot=extra&skill=team%3Atool#skill-binding");
    expect(scopeSettingsLink({ kind: "group", ref: "team/ui" }, params, "#skill-binding"))
      .toBe("/settings/group?slot=extra&skill=team%3Atool&scope=group%3Ateam%2Fui#skill-binding");
    const oldGroup = new URLSearchParams("scope=group%3Ateam%2Fui&label=untrusted");
    expect(legacySettingsLink(oldGroup, "")).toBe("/settings/group?scope=group%3Ateam%2Fui");
  });

  it.each(["", "project:0", "project:2147483648", "project:4/../5", "group:", "group:a/../b", "system:abc"])(
    "leaves invalid scope %s unselected", scope => {
      expect(legacySettingsLink(new URLSearchParams({ scope }), "")).toBe("/projects/manage");
    });

  it("only restores local app destinations, including query and fragment", () => {
    const task = { pathname: "/tasks", search: "?task=run&scope=all", hash: "#queue" };
    expect(localSettingsReturn(task)).toEqual(task);
    for (const pathname of ["https://example.org", "//example.org", "/\\example.org", "/api/logout", "/settings/project", "/tasks/../settings/project"]) {
      expect(localSettingsReturn({ pathname })).toBeNull();
    }
  });
});
