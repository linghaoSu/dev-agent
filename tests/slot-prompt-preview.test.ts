import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerSkillRoutes } from "../apps/server/src/http/skills-api.ts";
import { previewTask, renderPreview, type SlotPreview } from "../apps/server/src/prompt-preview.ts";
import { buildPromptWithComposition, promptOptionsFromResolved } from "../apps/server/src/prompts.ts";
import { SKILL_ROLES } from "../apps/server/src/skill-roles.ts";
import { SkillRegistry, type SkillActor } from "../apps/server/src/skills/registry.ts";
import type { ResolvedTaskSkills } from "../apps/server/src/skills/resolver.ts";
import { lintBindingRoles, lintSlotText } from "../apps/server/src/skills/slot-text-lint.ts";
import { assertSafeGitUrl } from "../apps/server/src/skills/store.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { ALL_TRIGGERS, goldenCases, packageSkill } from "./helpers/prompt-cases.ts";
import { MODULE_PROMPT_OPTIONS } from "./helpers/module-prompts.ts";

/** slot-prompt-preview-plan stage C: the binding preview and the contract-conflict hints. */

const SHA = "a".repeat(40);
const BOB: SkillActor = { userId: 3, username: "bob", isAdmin: false };
const MANIFEST = {
  skills: [
    { name: "go-review", description: "Review Go services", path: "skills/r/SKILL.md" },
    { name: "go-fetch", description: "Fetch GitLab data", path: "skills/f/SKILL.md" },
  ],
  warnings: [],
};

async function previewApp(options: { access?: number } = {}) {
  const store = new InMemoryStore();
  const registry = new SkillRegistry({
    store,
    skillStore: {
      sync: vi.fn(async () => ({ sha: SHA, path: "/store/x", manifest: MANIFEST })),
      // Registration fetches and publishes the first version (D18).
      open: vi.fn(async () => ({
        fetchedSha: SHA,
        readMarketplace: async () => undefined,
        publish: async () => ({ sha: SHA, path: "/store/x", manifest: MANIFEST }),
        dispose: async () => undefined,
      })),
      assertAllowedGitUrl: (url: string) => { assertSafeGitUrl(url); },
    },
    gitAuthFor: vi.fn(async () => undefined),
    allowDirSources: false,
  } as never);
  const readFile = vi.fn();
  const app = Fastify();
  app.addHook("preHandler", async (request) => {
    setOauthUser(request, { id: 2, username: "alice", name: "A", accessToken: "t", scopes: ["api", "write_repository"] } as AuthenticatedGitLabUser);
  });
  registerSkillRoutes(app, {
    registry,
    store,
    config: {
      gitlabUrl: "https://gitlab.example",
      agentAuthManagerUsers: ["root"],
      integrationParamPrefixes: ["VUE_APP_"],
    },
    userAuth: {
      enabled: true,
      projectAccessLevel: async () => options.access ?? 30,
      groupAccessLevel: async () => options.access ?? 30,
    } as never,
    projectPath: async () => "fe/infra/app",
    skillStore: {
      versionPath: (name: string, sha: string) => `/store/${name}/${sha}`,
      hasVersion: async () => true,
      readVersionManifest: async () => MANIFEST,
    },
  });
  await app.ready();
  await registry.register(BOB, { name: "bob-tools", scope: "personal", kind: "git", location: "https://gitlab.example/g/s.git", ref: "main" });
  await registry.sync(BOB, "bob-tools");
  return { app, store, readFile };
}

const PROJECT = "/api/skills/v1/bindings/project/7";
const text = (preview: SlotPreview) => preview.segments.map((segment) => segment.text).join("");

describe("contract-conflict hints (§4.2, warn only)", () => {
  it.each([
    ["输出 JSON 时字段用英文", "output-format"],
    ["最后以 已修复: 开头", "result-prefix"],
    ["修好后 git push 到 main", "push-permission"],
    ["直接 resolve 讨论", "gitlab-write"],
    ["先建一个 worktree 再看", "workspace"],
  ])("flags %s as %s", (input, rule) => {
    expect(lintSlotText(input, "review").map((hint) => hint.rule)).toEqual([rule]);
  });

  it.each([
    "Please answer in English.",
    "检查 JSON 解析错误的处理",
    "关注 resolver 的缓存失效",
    "重点看 SQL 迁移是否可回滚",
    "比较 approved 状态的计算",
  ])("leaves %s alone", (input) => {
    expect(lintSlotText(input, "review")).toEqual([]);
  });

  it("checks a slot's text and a skill's supplement, naming which", () => {
    expect(lintBindingRoles({
      review: { text: "输出格式按团队模板" },
      fix: { skill: "x:y", text: "不要推送" },
      "issue-plan": null,
    })).toEqual([
      expect.objectContaining({ role: "review", field: "text", rule: "output-format", match: "输出格式" }),
      expect.objectContaining({ role: "fix", field: "supplement", rule: "push-permission", match: "不要推送" }),
    ]);
  });
});

describe("preview renders exactly what a task would get", () => {
  const routings: Array<[string, (role: string) => Pick<ResolvedTaskSkills, "snapshots" | "roleSkill" | "roleText" | "roleSkillProblem">]> = [
    ["no binding", () => ({ snapshots: [] })],
    ["slot text", (role) => ({ snapshots: [], roleText: { role, text: "Check migrations.", scopeKind: "group", scopeRef: "fe" } })],
    ["slot skill + supplement", (role) => ({
      snapshots: [packageSkill("pkg:slot", role), packageSkill("pkg:sibling")],
      roleSkill: { role, skill: "pkg:slot", packageName: "pkg", packageSha: SHA, entry: { name: "slot", path: "skills/x/SKILL.md" }, scopeKind: "project", scopeRef: "7", text: "Mind the cache." },
    })],
    ["slot skill unavailable", (role) => ({ snapshots: [], roleSkillProblem: { role, skill: "pkg:gone", detail: "deleted" } })],
  ];

  it.each(ALL_TRIGGERS)("%s: segments join to the worker's prompt for the golden fake tasks", (trigger) => {
    const role = SKILL_ROLES.find((entry) => entry.triggers.includes(trigger))?.id ?? "review";
    const cases = goldenCases(trigger).filter((_, index) => index % 61 === 0);
    for (const input of cases) {
      for (const [label, resolve] of routings) {
        const resolved = resolve(role);
        const rendered = renderPreview({ task: input.task, snapshot: input.snapshot, runnerEnv: input.runnerEnv, resolved, integrationParamPrefixes: ["VUE_APP_"], promptOptions: MODULE_PROMPT_OPTIONS });
        // The worker's call: same task, snapshots and routing options.
        const worker = buildPromptWithComposition(input.task, resolved.snapshots, input.snapshot, undefined, input.runnerEnv, [], {
          integrationParamPrefixes: ["VUE_APP_"],
          ...promptOptionsFromResolved(resolved),
          ...MODULE_PROMPT_OPTIONS,
        });
        expect(rendered.segments.map((segment) => segment.text).join(""), label).toBe(worker.prompt);
        expect(rendered.promptHash, label).toBe(worker.composition.promptHash);
      }
    }
  });
});

describe("POST /api/skills/v1/bindings/{scope}/preview", () => {
  it("previews an unsaved draft over the saved binding without writing anything", async () => {
    const { app, store } = await previewApp();
    await store.putSkillBinding({ scopeKind: "project", scopeRef: "7" }, { roles: { review: { text: "Saved methodology." } }, extraSkills: [] });
    const put = vi.spyOn(store, "putSkillBinding");
    const audit = vi.spyOn(store, "createAuditEvent");

    const saved = (await app.inject({ method: "POST", url: `${PROJECT}/preview`, payload: { roles: ["review"] } })).json();
    expect(saved.draftApplied).toBe(false);
    expect(saved.previews[0].segments.find((segment: { blockId: string }) => segment.blockId === "slot-text").text).toBe("Saved methodology.");

    const response = await app.inject({
      method: "POST",
      url: `${PROJECT}/preview`,
      payload: { draft: { roles: { review: { text: "Draft methodology." } }, extraSkills: [] }, roles: ["review"] },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.draftApplied).toBe(true);
    const preview = body.previews[0] as SlotPreview;
    expect(preview).toMatchObject({ role: "review", trigger: "MR_ASSIGNED_REVIEW", effectiveFrom: { scopeKind: "project", scopeRef: "7", draft: true } });
    expect(preview.segments.find((segment) => segment.blockId === "slot-text")).toMatchObject({
      text: "Draft methodology.",
      layer: "methodology",
      editable: true,
      source: { scopeKind: "project", scopeRef: "7", draft: true },
    });
    expect(text(preview)).not.toContain("Saved methodology.");
    expect(put).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect((await store.listSkillBindings([{ scopeKind: "project", scopeRef: "7" }]))[0]!.roles.review).toEqual({ text: "Saved methodology." });
  });

  it("is the prompt buildPromptWithComposition gives the same sample task, with the real project (Q2)", async () => {
    const { app } = await previewApp();
    const body = (await app.inject({
      method: "POST",
      url: `${PROJECT}/preview`,
      payload: { draft: { roles: { fix: { text: "Fix narrowly." } }, extraSkills: [] }, roles: ["fix"], triggers: { fix: "SLASH_FIX" } },
    })).json();
    const preview = body.previews[0] as SlotPreview;
    expect(preview.trigger).toBe("SLASH_FIX");
    const { task, snapshot, runnerEnv } = previewTask("SLASH_FIX", { id: "7", pathWithNamespace: "fe/infra/app" });
    const direct = buildPromptWithComposition(task, [], snapshot, undefined, runnerEnv, [], {
      integrationParamPrefixes: ["VUE_APP_"],
      roleText: { role: "fix", text: "Fix narrowly.", scopeKind: "project", scopeRef: "7" },
    });
    expect(text(preview)).toBe(direct.prompt);
    expect(preview.promptHash).toBe(direct.composition.promptHash);
    expect(text(preview)).toContain("Project: fe/infra/app\nMerge Request: !<MR 编号> <MR 标题>");
  });

  it("puts every placeholder in a context segment and marks it", async () => {
    const { app } = await previewApp();
    const body = (await app.inject({ method: "POST", url: "/api/skills/v1/bindings/group/fe%2Finfra/preview", payload: {} })).json();
    expect(body.previews.map((preview: SlotPreview) => preview.role)).toEqual(SKILL_ROLES.map((role) => role.id));
    for (const preview of body.previews as SlotPreview[]) {
      expect(text(preview)).toContain("Project: fe/infra/<项目>");
      for (const segment of preview.segments) {
        if (/<(MR 标题|评论正文|Issue 描述|你在 \/fix 中写的指令|讨论 ID)>/.test(segment.text)) {
          expect(segment.layer, `${preview.role} ${segment.blockId}`).toBe("context");
        }
        if (segment.layer === "context" && segment.text.includes("<MR 标题>")) {
          expect(segment.placeholders).toContainEqual(expect.objectContaining({ label: "MR 标题", length: "<MR 标题>".length }));
        }
      }
    }
    const fix = (body.previews as SlotPreview[]).find((preview) => preview.role === "fix")!;
    expect(fix.trigger).toBe("MR_AUTO_FIX");
    expect(fix.segments.find((segment) => segment.blockId === "auto-fix-trigger-context")!.text).toContain("<日志摘要>");
  });

  it("previews inherited language, explicit opt-out and the selected browser independently of skills", async () => {
    const { app, store } = await previewApp();
    const preview = async (browserEnvironment: boolean) => {
      const response = await app.inject({
        method: "POST", url: PROJECT + "/preview",
        payload: { roles: ["review"], sample: { browserEnvironment } },
      });
      expect(response.statusCode).toBe(200);
      const { promptLanguage, previews } = response.json();
      return { promptLanguage, prompt: text(previews[0]) };
    };
    await store.updateSystemSettings({ promptLanguage: "zh-CN" });
    const platform = await preview(false);
    expect(platform.promptLanguage).toEqual({ value: "zh-CN", source: { layer: "system" } });
    expect(platform.prompt).toContain("使用简体中文");
    await store.updateGroupSettings("fe/infra", { promptLanguage: "en" }, 1);
    const inherited = await preview(true);
    expect(inherited.promptLanguage).toEqual({ value: "en", source: { layer: "group", groupPath: "fe/infra" } });
    expect(inherited.prompt).toContain("human-facing JSON text in English");
    expect(inherited.prompt).toContain("ci-agent-playwright open");
    expect(inherited.prompt).not.toMatch(/selenium/i);
    await store.updateProjectSettings(7, { promptLanguage: "none" }, 1);
    const local = await preview(false);
    expect(local.promptLanguage).toEqual({ value: "none", source: { layer: "project" } });
    expect(local.prompt).not.toMatch(/browser|playwright|selenium|Final output language contract/i);
  });

  it("lists the slot skill, its package siblings and on-demand skills in the index, from the manifest", async () => {
    const { app } = await previewApp();
    const body = (await app.inject({
      method: "POST",
      url: `${PROJECT}/preview`,
      payload: { draft: { roles: { review: { skill: "bob-tools:go-review", text: "Mind the cache." } }, extraSkills: [] }, roles: ["review"] },
    })).json();
    const preview = body.previews[0] as SlotPreview;
    expect(preview.routedSkill).toMatchObject({ skill: "bob-tools:go-review", outcome: "used", hasText: true });
    expect(preview.skillIndex).toEqual([
      { skill: "bob-tools:go-review", kind: "slot" },
      { skill: "bob-tools:go-fetch", kind: "package-sibling" },
    ]);
    const index = preview.segments.find((segment) => segment.blockId === "skill-prompt")!;
    expect(index.layer).toBe("skill-index");
    expect(index.text).toContain("- `/bob-tools:go-review` — Review Go services (read `/run/ci-agent/skill-store/bob-tools/");
    expect(preview.segments.some((segment) => segment.blockId === "browser-tool-contract")).toBe(false);
    expect(preview.segments.find((segment) => segment.blockId === "slot-text")!.text).toBe("Mind the cache.");
  });

  it("falls back to the generic methodology with the resolver's warning when the bound package is gone", async () => {
    const { app, store } = await previewApp();
    await store.putSkillBinding({ scopeKind: "project", scopeRef: "7" }, { roles: { review: { skill: "gone-tools:review" } }, extraSkills: [] });
    const preview = (await app.inject({ method: "POST", url: `${PROJECT}/preview`, payload: { roles: ["review"] } })).json().previews[0] as SlotPreview;
    expect(preview.routedSkill).toMatchObject({ outcome: "unavailable" });
    expect(preview.warnings.join("\n")).toContain("技能包不存在或已删除");
    expect(preview.segments.some((segment) => segment.blockId === "review-methodology")).toBe(true);
  });

  it("returns contract hints for the draft and rejects a draft that would not save", async () => {
    const { app } = await previewApp();
    const linted = (await app.inject({
      method: "POST",
      url: `${PROJECT}/preview`,
      payload: { draft: { roles: { review: { text: "请输出 JSON 给我" } }, extraSkills: [] }, roles: ["review"] },
    })).json();
    expect(linted.lint).toEqual([expect.objectContaining({ role: "review", field: "text", rule: "output-format" })]);
    const invalid = await app.inject({ method: "POST", url: `${PROJECT}/preview`, payload: { draft: { roles: { review: { text: "  " } } } } });
    expect(invalid.statusCode).toBe(400);
  });

  it("saves a conflicting text and returns the hint with the binding", async () => {
    const { app } = await previewApp();
    const put = await app.inject({ method: "PUT", url: PROJECT, payload: { roles: { fix: { text: "不要推送，只改文件" } }, extraSkills: [] } });
    expect(put.statusCode).toBe(200);
    expect(put.json().lint).toEqual([expect.objectContaining({ role: "fix", rule: "push-permission" })]);
    expect(put.json().slots.find((slot: { role: string }) => slot.role === "fix").own).toEqual({ text: "不要推送，只改文件" });
  });

  it("needs Developer on the scope, like reading the binding", async () => {
    const reporter = await previewApp({ access: 20 });
    for (const url of [`${PROJECT}/preview`, "/api/skills/v1/bindings/group/fe%2Finfra/preview"]) {
      expect((await reporter.app.inject({ method: "POST", url, payload: {} })).statusCode, url).toBe(403);
    }
    const developer = await previewApp({ access: 30 });
    expect((await developer.app.inject({ method: "POST", url: `${PROJECT}/preview`, payload: {} })).statusCode).toBe(200);
    expect((await developer.app.inject({ method: "POST", url: "/api/skills/v1/bindings/system/preview", payload: {} })).statusCode).toBe(200);
  });

  it("uses placeholders for an explicitly enabled browser sample", async () => {
    const { app } = await previewApp();
    const body = (await app.inject({
      method: "POST",
      url: `${PROJECT}/preview`,
      payload: { draft: { roles: { review: "bob-tools:go-review" }, extraSkills: [] }, sample: { integration: "mandatory", browserEnvironment: true } },
    })).json();
    const review = (body.previews as SlotPreview[]).find((preview) => preview.role === "review")!;
    expect(text(review)).toContain("BROWSER_TASK_ARTIFACT_DIR=<浏览器制品目录>");
    expect(text(review)).toContain("VUE_APP_API_URL=<联调地址>");
    expect(text(review)).toContain("integration validation is mandatory");
  });
});
