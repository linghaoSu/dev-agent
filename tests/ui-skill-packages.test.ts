import { readdirSync, readFileSync } from "node:fs";

import {
  compactLocation,
  listRows,
  matchesOwner,
  needsAttention,
  packageState,
  settingsLink,
  skillPackagePath,
  sourceFieldValue,
  sourcePatch,
} from "../apps/web/src/views/skills/model.ts";
import { detectSource, nameStatusText } from "../apps/web/src/views/skills/RegisterWizard.tsx";
import { prefillExtraDraft, skillBindingFocus } from "../apps/web/src/components/SkillBindingSection.tsx";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  fetchSkillBinding,
  fetchSkillPackage,
  fetchSkillPackageReferences,
  fetchSkillPackages,
  importSkillPackageInto,
  inspectSkillSource,
  deleteSkillPackage,
  fetchDeletedSkillPackages,
  fetchSkillRoles,
  importSkillPackage,
  isMarketplaceRegistration,
  isSlotText,
  purgeSkillPackage,
  registerSkillPackage,
  saveSkillBinding,
  SLOT_TEXT_MAX_LENGTH,
  searchSkills,
  SkillPurgeBlockedError,
  syncSkillPackage,
  updateSkillPackage,
  type SkillPackage,
} from "../apps/web/src/api.ts";

const appSource = readFileSync(new URL("../apps/web/src/App.tsx", import.meta.url), "utf8");
// The packages pages live in views/skills/; source checks read all of them.
const skillsDir = new URL("../apps/web/src/views/skills/", import.meta.url);
const viewSource = readdirSync(skillsDir).filter((file) => /\.tsx?$/.test(file)).sort()
  .map((file) => readFileSync(new URL(file, skillsDir), "utf8")).join("\n");
const bindingSource = readFileSync(new URL("../apps/web/src/components/SkillBindingSection.tsx", import.meta.url), "utf8");
const rulesSource = readFileSync(new URL("../apps/web/src/components/SlotPromptRules.tsx", import.meta.url), "utf8");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("skill package API client", () => {
  it("lists packages with the session cookie", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ sources: [] }));
    await expect(fetchSkillPackages()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledWith("/api/skills/v1/sources", { credentials: "same-origin" });
  });

  it("registers, syncs, searches and imports through the skill endpoints", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ name: "go-skills" }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ name: "go-skills", currentSha: "a".repeat(40) }))
      .mockResolvedValueOnce(Response.json({ hits: [] }))
      .mockResolvedValueOnce(Response.json({ imported: true }));

    await registerSkillPackage({ name: "go-skills", scope: "group", groupPath: "sample-infra", kind: "git", location: "https://g/s.git" });
    await syncSkillPackage("go-skills");
    await searchSkills("review");
    await importSkillPackage("bob-tools", 42);

    expect(fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).method ?? "GET"])).toEqual([
      ["/api/skills/v1/sources", "POST"],
      ["/api/skills/v1/sources/go-skills/sync", "POST"],
      ["/api/skills/v1/search?q=review", "GET"],
      ["/api/skills/v1/imports/user/42/bob-tools", "PUT"],
    ]);
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toMatchObject({ scope: "group", groupPath: "sample-infra" });
  });

  it("surfaces the server's error message", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ message: "包名 go-skills 已被占用" }, { status: 409 }));
    await expect(registerSkillPackage({ name: "go-skills", scope: "personal", kind: "git", location: "https://g/s.git" }))
      .rejects.toMatchObject({ status: 409, message: "包名 go-skills 已被占用" });
  });
});

describe("skill package view wiring", () => {
  it("routes /skills only when the registry is enabled", () => {
    expect(appSource).toContain('{ to: "/skills", label: "技能包", icon: Package, primary: true }');
    expect(appSource).toContain('(item.to !== "/skills" || auth.skillRegistryEnabled)');
    expect(appSource).toContain("auth.skillRegistryEnabled ? (");
  });

  it("tells users GitHub sources must be public repositories", () => {
    expect(viewSource).toContain("本 GitLab 或 GitHub 的 https 地址（GitHub 匿名拉取，只支持公开仓库）");
  });

  it("only offers global registration and delisting to admins", () => {
    expect(viewSource).toContain('...(canAdmin ? [["global", "全局", "对所有项目可见，由系统管理员管理。"] as const] : [])');
    expect(viewSource).toMatch(/\.\.\.\(canAdmin \? \[\{\s*label: item\.status === "active" \? "下架…"/);
    expect(viewSource).toMatch(/\{canAdmin \? \(\s*<div className="skill-danger-row">/);
  });

  it("offers personal and group ownership, and asks for a group path checked against Maintainer", () => {
    expect(viewSource).toContain('["personal", "个人", ');
    expect(viewSource).toContain('["group", "group", ');
    expect(viewSource).toContain('{scope === "group" ? (');
    expect(viewSource).toContain("onBlur={(event) => void checkGroup(event.target.value)}");
    // The group binding endpoint answers "Maintainer on this group" via canManagePackages, not canWrite (Developer).
    expect(viewSource).toContain('const view = await fetchSkillBinding({ kind: "group", ref: path });');
    expect(viewSource).toContain("setGroupCheck(view.canManagePackages");
    expect(viewSource).toContain('...(forOwner.scope === "group" ? { groupPath: forOwner.groupPath } : {}),');
  });

  it("offers git and npm sources with kind-specific location and version hints", () => {
    expect(detectSource("https://gitlab.example/fe/skills.git")).toEqual({ kind: "git", location: "https://gitlab.example/fe/skills.git" });
    expect(detectSource("git@gitlab.example:fe/skills.git")).toMatchObject({ kind: "git", location: "https://gitlab.example/fe/skills.git", hint: expect.any(String) });
    expect(detectSource("@demo/legacy-skill-pack")).toEqual({ kind: "npm", location: "@demo/legacy-skill-pack" });
    expect(detectSource("npm:legacy-skill-pack")).toEqual({ kind: "npm", location: "legacy-skill-pack" });
    expect(detectSource("https://www.npmjs.com/package/@demo/legacy-skill-pack")).toEqual({ kind: "npm", location: "@demo/legacy-skill-pack" });
    expect(detectSource("  ")).toBeNull();
    expect(viewSource).toContain('{kind === "npm" ? "dist-tag 或版本" : "分支或标签"}');
    expect(viewSource).toContain('placeholder={kind === "npm" ? "latest" : "main"}');
  });

  it("shows each package's owner in the list and search results", () => {
    expect(viewSource).toContain("{skillOwnerLabel(group.first)}</span>");
    expect(viewSource).toContain("{skillOwnerLabel(item)}</span>");
    expect(viewSource).toContain('if (item.scope === "group") return `group ${item.ownerGroupPath ?? ""}`;');
  });
});

describe("skill binding client and settings wiring (stage 4b)", () => {
  it("addresses system, project and group scopes; the project's group is server-derived", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ own: null, slots: [], extraSkills: [] }));
    await fetchSkillBinding({ kind: "system" });
    await fetchSkillBinding({ kind: "project", ref: "7" });
    await saveSkillBinding({ kind: "group", ref: "fe/infra" }, { roles: { review: "go-skills:go-review" }, extraSkills: [] });
    expect(fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).method ?? "GET"])).toEqual([
      ["/api/skills/v1/bindings/system", "GET"],
      ["/api/skills/v1/bindings/project/7", "GET"],
      ["/api/skills/v1/bindings/group/fe%2Finfra", "PUT"],
    ]);
  });

  it("mounts the slot binding section only when the registry is enabled", () => {
    const projectPage = readFileSync(new URL("../apps/web/src/views/profile/ProjectProfileTabs.tsx", import.meta.url), "utf8");
    const systemPage = readFileSync(new URL("../apps/web/src/views/settings/SystemSettingsPage.tsx", import.meta.url), "utf8");
    expect(projectPage).toContain("skillRegistryEnabled && <SkillBindingSection");
    expect(projectPage).toContain('const scope = { kind: "project", ref: projectId }');
    expect(systemPage).toContain('{skillRegistryEnabled ? <div id="system-skills"');
    expect(systemPage).toContain('<SkillBindingSection scope={{ kind: "system" }}');
    expect(systemPage).toContain('openBinding={hash === "#skill-binding"}');
    expect(systemPage).toContain("skillBindingFocus(searchParams)");
    expect(appSource).toContain("skillRegistryEnabled={Boolean(auth.skillRegistryEnabled)}");
  });

  it("offers an upgrade only on the layer that pinned the version", () => {
    const section = readFileSync(new URL("../apps/web/src/components/SkillBindingSection.tsx", import.meta.url), "utf8");
    expect(section).toContain("slotView?.upgradeAvailable && slotView.own && !isSlotText(slotView.own) ? (");
    expect(section).toContain("需在该层升级");
  });
});

describe("slot text methodology (D17)", () => {
  it("sends a slot's text as { text } and tells text from skill values", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ own: null, slots: [], extraSkills: [] }));
    await saveSkillBinding({ kind: "project", ref: "7" }, { roles: { review: { text: "line 1\nline 2" } }, extraSkills: [] });
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string)).toEqual({
      roles: { review: { text: "line 1\nline 2" } },
      extraSkills: [],
    });
    expect(isSlotText({ text: "x" })).toBe(true);
    expect(isSlotText({ skill: "a:b" })).toBe(false);
    expect(isSlotText({ skill: "a:b", text: "more" })).toBe(false);
    expect(isSlotText(null)).toBe(false);
  });

  it("caps the text at the server's limit", async () => {
    const { SLOT_TEXT_PROMPT_MAX_LENGTH } = await import("../apps/server/src/skills/types.ts");
    expect(SLOT_TEXT_MAX_LENGTH).toBe(SLOT_TEXT_PROMPT_MAX_LENGTH);
  });

  it("offers a custom text after the skill candidates and edits it in a textarea with the remaining count", () => {
    expect(bindingSource).toContain("<option value={TEXT}>自定义文本…</option>");
    expect(bindingSource.indexOf("<option value={TEXT}>自定义文本…</option>"))
      .toBeGreaterThan(bindingSource.indexOf("{options.map((option) => <option key={option.value}"));
    expect(bindingSource).toContain("data-testid={`skill-binding-${slot.id}-text`}");
    expect(bindingSource).toContain("`还可输入 ${SLOT_TEXT_MAX_LENGTH - text.length} 字`");
    expect(bindingSource).toContain("disabled={disabled || textInvalid}");
  });

  it("round-trips a stored text through the draft and back to the save payload", () => {
    expect(bindingSource).toContain("draft[slot.id] = TEXT;");
    expect(bindingSource).toContain("texts[slot.id] = own.text;");
    expect(bindingSource).toContain("roles[role] = { text: textDraft[role] ?? \"\" };");
  });

  it("shows an effective text with its layer and a 200-character preview, never an upgrade", () => {
    expect(bindingSource).toContain("`生效：自定义文本（${layerLabel(effective.scopeKind, effective.scopeRef)}）`");
    expect(bindingSource).toContain("const TEXT_PREVIEW_LENGTH = 200;");
    expect(bindingSource).toContain("text.slice(0, TEXT_PREVIEW_LENGTH)");
  });
});

describe("skill with supplementary text (D19)", () => {
  it("offers a collapsible supplement under a chosen skill, with the remaining count", () => {
    expect(bindingSource).toContain("{isSkillDraft(current) ? (");
    expect(bindingSource).toContain("<summary>补充说明（可选）</summary>");
    expect(bindingSource).toContain("data-testid={`skill-binding-${slot.id}-supplement-text`}");
    expect(bindingSource).toContain("{supplementProblem(supplement) ?? `还可输入 ${SLOT_TEXT_MAX_LENGTH - supplement.length} 字`}");
    expect(bindingSource).toContain(": isSkillDraft(draft[slot.id] ?? INHERIT) && supplementProblem(supplementDraft[slot.id]) !== undefined);");
  });

  it("round-trips the supplement and keeps it on an untouched save and on an upgrade", () => {
    expect(bindingSource).toContain("if (own?.text) supplements[slot.id] = own.text;");
    expect(bindingSource).toContain("roles[role] = { skill: value, pinnedSha: override.pinnedSha, ...withText };");
    expect(bindingSource).toContain("roles[role] = { ...reference, ...withText };");
    expect(bindingSource).toContain("roles[role] = supplement ? { skill: value, ...withText } : value;");
  });

  it("marks an effective skill that carries a supplement and previews it", () => {
    expect(bindingSource).toContain("`生效：${slotValueLabel(effective)}（${layerLabel(effective.scopeKind, effective.scopeRef)}）+ 补充说明`");
    expect(bindingSource).toContain("{textPreview(effective.text)}");
  });

  it("sends a skill with its text", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ own: null, slots: [], extraSkills: [] }));
    await saveSkillBinding({ kind: "project", ref: "7" }, { roles: { review: { skill: "a:b", text: "x\ny" } }, extraSkills: [] });
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string).roles.review).toEqual({ skill: "a:b", text: "x\ny" });
  });
});

describe("binding write permission (D19)", () => {
  it("tells read-only viewers that Developer can edit a project or group binding", () => {
    expect(bindingSource).toContain("修改需要该范围的 Developer 及以上权限，这里仅供查看。");
    expect(bindingSource).not.toContain("Maintainer");
  });
});

describe("binding candidates", () => {
  it("labels each candidate with its package's owner", () => {
    expect(bindingSource).toContain("if (item.scope === \"group\" && item.ownerGroupPath) return `${item.ownerGroupPath}/${qualified}`;");
    expect(bindingSource).toContain("if (item.scope === \"personal\") return `@${item.owner}/${qualified}`;");
    expect(bindingSource).toContain("<option key={option.value} value={option.value}>{option.label}</option>");
  });
});

describe("stale extra skills", () => {
  it("drops a stale own extra as a remove tombstone so an upper layer's same-named extra is not inherited", () => {
    expect(bindingSource).toContain("!isRemoval(entry) && stale.has(extraName(entry)) ? { remove: extraName(entry) } : entry");
  });
});

describe("extra skill editing", () => {
  it("saves the edited extra list, not the one loaded from the server", () => {
    expect(bindingSource).toContain("const extraSkills = extraDraft.map((entry) =>");
    expect(bindingSource).not.toContain("view.own?.extraSkills ?? []).map(");
  });

  it("adds a chosen skill by name and removes an inherited one with a tombstone", () => {
    expect(bindingSource).toContain("setExtraDraft([...extraDraft, extraChoice]);");
    expect(bindingSource).toContain("setExtraDraft([...extraDraft, { remove: ref.skill }])");
    expect(bindingSource).toContain('data-testid="skill-binding-extra-add"');
  });

});

describe("slot catalog from the server", () => {
  it("reads the slots from GET /api/skills/v1/roles", async () => {
    const roles = [{ id: "review", label: "评审", description: "d", triggers: ["SLASH_REVIEW"], genericMethodology: "Review methodology:", contract: ["c"] }];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ roles }));
    expect(await fetchSkillRoles()).toEqual(roles);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/skills/v1/roles");
    fetchMock.mockImplementation(async () => Response.json({}));
    await expect(fetchSkillRoles()).rejects.toThrow("槽位列表响应无效");
  });

  it("keeps no hard-coded slot table and renders the server's slots", () => {
    expect(bindingSource).not.toContain("const SLOTS");
    expect(bindingSource).toContain("fetchSkillRoles()");
    expect(bindingSource).toContain("{slotRoles.map((slot) => {");
    expect(bindingSource).toContain("<span>{slot.description}</span>");
  });

  it("expands each slot's injection rules, keeping the generic methodology verbatim and the contract", () => {
    expect(rulesSource).toContain('{replaced ? "查看注入规则（通用方法已被替换）" : "查看注入规则"}');
    expect(rulesSource).toContain('<pre className="skill-slot-text-preview">{slot.genericMethodology}</pre>');
    expect(rulesSource).toContain("以下内容由 CI Agent 固定，技能或文本不能改：");
    expect(bindingSource).toContain("<SlotPromptRules");
  });
});

describe("permanent delete (D10 purge)", () => {
  it("echoes the name in the body, adds force only when asked, and lists soft-deleted packages", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ purged: ["go-skills"], references: [] }))
      .mockResolvedValueOnce(Response.json({ purged: ["go-skills"], references: [] }))
      .mockResolvedValueOnce(Response.json({ sources: [] }));
    await purgeSkillPackage("go-skills", "go-skills");
    await purgeSkillPackage("go-skills", "go-skills", { force: true });
    await fetchDeletedSkillPackages();
    expect(fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).method ?? "GET"])).toEqual([
      ["/api/skills/v1/sources/go-skills?purge=1", "DELETE"],
      ["/api/skills/v1/sources/go-skills?purge=1&force=1", "DELETE"],
      ["/api/skills/v1/sources?deleted=1", "GET"],
    ]);
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({ confirmName: "go-skills" });
  });

  it("turns a 409 with references into SkillPurgeBlockedError", async () => {
    const references = [{ scopeKind: "project", scopeRef: "7", slots: ["review"], extraSkills: [] }];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ code: "referenced", message: "仍被引用", references }, { status: 409 }));
    const error = await purgeSkillPackage("go-skills", "go-skills").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillPurgeBlockedError);
    expect((error as SkillPurgeBlockedError).references).toEqual(references);
  });

  it("puts 永久删除 next to delete and in the deleted list, confirmed by typing the name", () => {
    expect(viewSource).toContain("aria-label={`永久删除 ${item.name}`}");
    expect(viewSource).toContain("deleted.map((item) => (");
    expect(viewSource).toContain('const confirmed = target.action !== "purge" || typed.trim() === confirmName;');
    expect(viewSource).toContain("const canSubmit = !busy && confirmed && (!needsForce || force);");
  });

  it("lists the referencing scopes before offering to force", () => {
    expect(viewSource).toContain("if (caught instanceof SkillPurgeBlockedError) {");
    expect(viewSource).toContain('data-testid="skill-impact-list"');
    expect(viewSource).toContain('data-testid="skill-purge-force"');
    expect(viewSource).toContain("force: needsForce && force,");
  });
});

describe("marketplace registrations (D18)", () => {
  const pkg = (name: string, groupId?: string): SkillPackage => ({
    name, owner: "alice", scope: "personal", ownerGroupPath: null,
    marketplace: groupId ? { name: "sample-marketplace", plugin: name.replace(/^demo-/, ""), groupId } : null,
    kind: "git", location: "https://g/s.git", ref: "main", subdir: null, description: null, status: "active",
    currentSha: null, skills: [], warnings: [], lastSyncedAt: null, lastError: null, deletedAt: null,
    createdAt: "", updatedAt: "", canManage: true,
  });

  it("folds each registration's packages into one group at its first package's place", () => {
    const rows = listRows([pkg("solo"), pkg("demo-worktree-demo", "g1"), pkg("other"), pkg("demo-merge-helper", "g1"), pkg("x-a", "g2")]);
    expect(rows.map((row) => row.kind === "group" ? `group:${row.members.map((item) => item.name).join(",")}` : row.item.name)).toEqual([
      "solo",
      "group:demo-merge-helper,demo-worktree-demo",
      "other",
      "group:x-a",
    ]);
  });

  it("tells a marketplace registration from a single package, and acts on the group with group=1", async () => {
    expect(isMarketplaceRegistration({ marketplace: { name: "m", prefix: "demo", warnings: [] }, sources: [] })).toBe(true);
    expect(isMarketplaceRegistration(pkg("solo"))).toBe(false);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ purged: [] }));
    await deleteSkillPackage("demo-merge-helper", { group: true });
    await purgeSkillPackage("demo-merge-helper", "sample-marketplace", { group: true });
    await updateSkillPackage("demo-merge-helper", { ref: "release" });
    expect(fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).method])).toEqual([
      ["/api/skills/v1/sources/demo-merge-helper?group=1", "DELETE"],
      ["/api/skills/v1/sources/demo-merge-helper?purge=1&group=1", "DELETE"],
      ["/api/skills/v1/sources/demo-merge-helper", "PATCH"],
    ]);
  });

  it("offers group sync, branch change, delete and purge on the group row, and only delist per plugin", () => {
    expect(viewSource).toContain('data-testid="skill-marketplace-group"');
    expect(viewSource).toContain("await deleteSkillPackage(target.name, target.group ? { group: true } : {});");
    expect(viewSource).toContain("await updateSkillPackage(item.name, { ref: ref.trim() || null });");
    expect(viewSource).toContain("const confirmName = target.group ? target.group.marketplaceName : target.name;");
    expect(viewSource).toContain("? marketplaceSyncNotice(synced.marketplaceSync)");
    expect(viewSource).toContain("group: Boolean(target.group),");
    // A plugin package is deleted only with its group, from the group head.
    expect(viewSource).toContain("...(item.canManage && !item.marketplace ? [\n      { label: \"删除…\"");
  });

  it("explains the marketplace layout on the registration form and reports what was registered", () => {
    expect(viewSource).toContain('{isMarketplace ? "包名前缀" : "包名"}');
    expect(viewSource).toContain("每个插件登记为「前缀-插件名」");
    expect(viewSource).toContain("if (isMarketplaceRegistration(created)) {");
  });
});

describe("skill packages redesign (brief §4–§10)", () => {
  const pkg = (patch: Partial<SkillPackage> = {}): SkillPackage => ({
    name: "demo-merge-helper", owner: "alice", scope: "group", ownerGroupPath: "fe", marketplace: null,
    kind: "git", location: "https://gitlab.example/demo/platform/sample-tools/legacy-skill-pack.git", ref: "main",
    subdir: null, description: null, status: "active", currentSha: "a".repeat(40), skills: [], warnings: [],
    lastSyncedAt: "2026-11-02T10:00:00Z", lastError: null, deletedAt: null, createdAt: "", updatedAt: "", canManage: true,
    referenceCount: 0, outdatedPinCount: 0, ...patch,
  });

  it("filters by ownership: managed, group, global and imported", () => {
    expect(matchesOwner(pkg(), "manage")).toBe(true);
    expect(matchesOwner(pkg({ canManage: false }), "manage")).toBe(false);
    expect(matchesOwner(pkg({ scope: "global" }), "global")).toBe(true);
    expect(matchesOwner(pkg({ scope: "personal", canManage: false }), "imported")).toBe(true);
    expect(matchesOwner(pkg({ scope: "personal", canManage: true }), "imported")).toBe(false);
  });

  it("tells each state apart and flags what needs attention", () => {
    const now = Date.parse("2026-11-02T12:00:00Z");
    expect(packageState(pkg(), { now })).toMatchObject({ tone: "synced", detail: "2 小时前同步" });
    expect(packageState(pkg(), { syncing: true })).toMatchObject({ tone: "syncing" });
    expect(packageState(pkg({ lastError: "fatal: no ref" }))).toMatchObject({ tone: "sync_failed", detail: "仍在使用 aaaaaaaaaaaa" });
    expect(packageState(pkg({ currentSha: null }))).toMatchObject({ tone: "pending" });
    expect(packageState(pkg({ status: "delisted", referenceCount: 2 }))).toMatchObject({ tone: "delisted", detail: "仍被 2 处绑定" });
    expect(packageState(pkg({ outdatedPinCount: 2 }))).toMatchObject({ tone: "upgrade" });
    expect(packageState(pkg({ deletedAt: "2026-10-20T00:00:00Z" }))).toMatchObject({ tone: "deleted" });
    expect(needsAttention(pkg())).toBe(false);
    expect(needsAttention(pkg({ lastError: "x" }))).toBe(true);
    expect(needsAttention(pkg({ outdatedPinCount: 1 }))).toBe(true);
    expect(needsAttention(pkg({ status: "delisted", referenceCount: 1 }))).toBe(true);
    expect(needsAttention(pkg({ status: "delisted", referenceCount: 0 }))).toBe(false);
  });

  it("folds long addresses in the middle and links bindings to their settings page", () => {
    expect(compactLocation(pkg())).toBe("gitlab.example/…/sample-tools/legacy-skill-pack.git");
    expect(compactLocation(pkg({ location: "https://github.com/o/r.git" }))).toBe("github.com/o/r.git");
    expect(compactLocation(pkg({ kind: "npm", location: "@demo/legacy-skill-pack" }))).toBe("@demo/legacy-skill-pack");
    expect(settingsLink({ kind: "system" }, { slot: "review" })).toBe("/settings/system?slot=review#skill-binding");
    expect(settingsLink({ kind: "project", ref: "7" }, { label: "fe/app", slot: "fix", skill: "p:s" }))
      .toBe("/profile/7/settings?slot=fix&skill=p%3As#skill-binding");
    expect(settingsLink({ kind: "group", ref: "fe/web" }, { slot: "extra" }))
      .toBe("/settings/group?slot=extra&scope=group%3Afe%2Fweb#skill-binding");
  });

  it("explains each name check", () => {
    expect(nameStatusText({ state: "available" })).toEqual({ tone: "ok", text: "可用" });
    expect(nameStatusText({ state: "taken", holder: { name: "x", scope: "personal", owner: "wangbo" } }).text).toBe("已被@wangbo 的个人包占用");
    expect(nameStatusText({ state: "reserved", holder: { name: "x", scope: "group", owner: "a", ownerGroupPath: "fe" }, reservedUntil: "2026-11-19T00:00:00Z", canPurge: true }).tone).toBe("warn");
    expect(nameStatusText({ state: "duplicate" }).tone).toBe("err");
  });

  it("previews a registration, reads references and imports into a scope through the skill endpoints", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ kind: "package", name: "go", packages: [], registrable: true, fetchedVersion: "a" }))
      .mockResolvedValueOnce(Response.json({ name: "go", currentSha: null, references: [], hiddenCount: 2 }))
      .mockResolvedValueOnce(Response.json({ imported: true }))
      .mockResolvedValueOnce(Response.json({ name: "go" }));
    await inspectSkillSource({ scope: "personal", kind: "git", location: "https://g/s.git" });
    expect(await fetchSkillPackageReferences("go")).toMatchObject({ hiddenCount: 2 });
    await importSkillPackageInto({ kind: "group", ref: "fe/infra" }, "go");
    await fetchSkillPackage("go");
    expect(fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).method ?? "GET"])).toEqual([
      ["/api/skills/v1/sources/inspect", "POST"],
      ["/api/skills/v1/sources/go/references", "GET"],
      ["/api/skills/v1/imports/group/fe%2Finfra/go", "PUT"],
      ["/api/skills/v1/sources/go", "GET"],
    ]);
  });

  it("routes /skills/* to the list, the wizard and one package", () => {
    expect(skillPackagePath("new")).toBe("/skills/package/new");
    expect(skillPackagePath("package")).toBe("/skills/package");
    expect(appSource).toContain('path="/skills/*"');
    expect(viewSource).toContain('<Route path="new" element={<RegisterWizard');
    expect(viewSource).toContain('<Route path=":name" element={<PackageDetailPage');
  });
});

describe("settings round-trip and slot preview (brief §9, P3/P4)", () => {
  it("reads the slot to focus and the skill to pre-fill from a settings link", () => {
    expect(skillBindingFocus(new URLSearchParams("slot=review&skill=pkg:gl-review-mr"))).toEqual({ focusSlot: "review", prefillSkill: "pkg:gl-review-mr" });
    expect(skillBindingFocus(new URLSearchParams("slot=extra"))).toEqual({ focusSlot: "extra" });
    expect(skillBindingFocus(new URLSearchParams("skill=not-qualified"))).toEqual({});
  });

  it("highlights the linked slot, pre-fills only a draft, and links candidates back to their package", () => {
    expect(bindingSource).toContain('id="skill-binding"');
    expect(bindingSource).toContain("data-skill-slot={slot.id}");
    expect(bindingSource).toContain('setMessage({ tone: "ok", text: `已预填 ${prefillSkill}，确认无误后点「保存绑定」` });');
    expect(bindingSource).toContain("if (!prefillSkill || view.canWrite === false) return;");
    expect(bindingSource).toContain('data-testid={`skill-binding-${slot.id}-package`}');
    const projectPage = readFileSync(new URL("../apps/web/src/views/profile/ProjectProfileTabs.tsx", import.meta.url), "utf8");
    expect(projectPage).toContain('openBinding={hash === "#skill-binding"}');
    expect(projectPage).toContain("skillBindingFocus(searchParams)");
  });

  it("previews a skill in a slot with the scope's binding and just that slot swapped", () => {
    expect(viewSource).toContain("roles[choice.role.id] = skill;");
    expect(viewSource).toContain("<SlotPromptPreview");
    expect(viewSource).toContain('scrollTo="skill-prompt"');
  });
});

describe("review round 1 fixes (!156)", () => {
  const item = { location: "https://g/s.git", ref: "release", subdir: null, description: "old", marketplace: null };

  it("sends only the source fields the user edited, so a branch changed elsewhere is not written back", () => {
    // 改分支 moved the package to release; the form was opened on main and only the description was edited.
    expect(sourcePatch(item, { description: "new" })).toEqual({ description: "new" });
    expect(sourceFieldValue(item, { description: "new" }, "ref")).toBe("release");
    expect(sourcePatch(item, { ref: " main " })).toEqual({ ref: "main" });
    expect(sourcePatch(item, { ref: "release", description: "old" })).toEqual({});
    expect(sourcePatch(item, { subdir: "" })).toEqual({});
    expect(sourcePatch(item, { description: "  " })).toEqual({ description: null });
    expect(sourcePatch({ ...item, marketplace: { name: "m", plugin: "p", groupId: "g" } }, { ref: "x", description: "d" })).toEqual({ description: "d" });
  });

  it("builds a group delete from every member of the registration, not the filtered rows", () => {
    expect(viewSource).toContain("const wholeGroup = (packages ?? []).filter((item) => item.marketplace?.groupId === groupId);");
    expect(viewSource).toContain('setAction({ action: "delete", name: first.name, group: groupTarget })');
    expect(viewSource).toContain('setAction({ action: "purge", name: first.name, group: groupTarget })');
  });

  it("chooses the owner on the results step and re-inspects for it before going on", () => {
    expect(viewSource).toContain('data-testid="skill-wizard-owner"');
    expect(viewSource).toContain("onChange={() => chooseScope(value)}");
    expect(viewSource).toContain('if (next !== "group") void inspect(name, { scope: next, groupPath: "" });');
    expect(viewSource).toContain('if (view.canManagePackages && inspection) await inspect(name, { scope: "group", groupPath: path });');
    expect(viewSource).toContain("disabled={!inspection.registrable || busy || inspectedOwner !== ownerKeyOf(owner)}");
  });
});

describe("review round 2 fix (!156): on-demand pre-fill", () => {
  it("adds a pre-filled on-demand skill to the draft itself, once, replacing a removal of it", () => {
    expect(prefillExtraDraft([], "pkg:gl-fetch")).toEqual(["pkg:gl-fetch"]);
    expect(prefillExtraDraft(["pkg:gl-fetch"], "pkg:gl-fetch")).toEqual(["pkg:gl-fetch"]);
    expect(prefillExtraDraft([{ skill: "pkg:gl-fetch", incarnation: "i" }], "pkg:gl-fetch")).toEqual([{ skill: "pkg:gl-fetch", incarnation: "i" }]);
    expect(prefillExtraDraft([{ remove: "pkg:gl-fetch" }, "other:x"], "pkg:gl-fetch")).toEqual(["other:x", "pkg:gl-fetch"]);
  });

  it("puts ?slot=extra&skill= into extraDraft with a note instead of pre-selecting the dropdown", () => {
    expect(bindingSource).toContain("setExtraDraft((current) => prefillExtraDraft(current, prefillSkill));");
    expect(bindingSource).not.toContain("setExtraChoice(prefillSkill)");
    expect(bindingSource).toContain('data-testid="skill-binding-extra-prefilled">来自包详情的预填，保存后生效</span>');
  });
});
