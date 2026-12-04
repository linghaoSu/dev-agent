import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { mergeSkillBindings, skillBindingChain, SkillResolver } from "../apps/server/src/skills/resolver.ts";
import { SkillStore, VERSION_MANIFEST_FILE } from "../apps/server/src/skills/store.ts";
import type { SkillBindingRecord } from "../apps/server/src/skills/types.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function row(scope: Pick<SkillBindingRecord, "scopeKind" | "scopeRef">, patch: Partial<SkillBindingRecord>): SkillBindingRecord {
  return {
    id: `${scope.scopeKind}:${scope.scopeRef ?? ""}`,
    ...scope,
    roles: {},
    extraSkills: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  };
}

describe("skill binding chain and merge (D4)", () => {
  it("walks project → nearest group → root group → system", () => {
    expect(skillBindingChain(7, "fe/infra/cli/ci-agent")).toEqual([
      { scopeKind: "project", scopeRef: "7" },
      { scopeKind: "group", scopeRef: "fe/infra/cli" },
      { scopeKind: "group", scopeRef: "fe/infra" },
      { scopeKind: "group", scopeRef: "fe" },
      { scopeKind: "system" },
    ]);
  });

  it("takes the nearest layer per slot, and an explicit null stops inheritance", () => {
    const chain = skillBindingChain(7, "fe/app");
    const merged = mergeSkillBindings(chain, [
      row({ scopeKind: "system" }, { roles: { review: { skill: "sys:review" }, fix: { skill: "sys:fix" }, plan: { skill: "sys:plan" } } }),
      row({ scopeKind: "group", scopeRef: "fe" }, { roles: { review: { skill: "fe:review" }, plan: null } }),
      row({ scopeKind: "project", scopeRef: "7" }, { roles: { fix: { skill: "proj:fix", pinnedSha: SHA_A } } }),
    ]);
    expect(merged.roles).toEqual({
      review: { skill: "fe:review" },
      fix: { skill: "proj:fix", pinnedSha: SHA_A },
    });
  });

  it("unions extra skills across layers, and a nearer removal drops an inherited one", () => {
    const chain = skillBindingChain(7, "fe/app");
    const merged = mergeSkillBindings(chain, [
      row({ scopeKind: "system" }, { extraSkills: [{ skill: "sys:a" }, { skill: "sys:b" }] }),
      row({ scopeKind: "group", scopeRef: "fe" }, { extraSkills: [{ remove: "sys:a" }, { skill: "fe:c" }] }),
      row({ scopeKind: "project", scopeRef: "7" }, { extraSkills: [{ skill: "sys:a" }] }),
    ]);
    expect(merged.extraSkills.map((ref) => ref.skill).sort()).toEqual(["fe:c", "sys:a", "sys:b"]);
  });
});

async function world() {
  const store = new InMemoryStore();
  const root = await mkdtemp(path.join(tmpdir(), "skill-resolver-"));
  const skillStore = new SkillStore({ root, allowedGitHosts: [] });
  const publish = async (
    name: string,
    sha: string,
    skills: Record<string, string>,
    manifest?: { skills: Array<{ name: string; path: string }>; warnings: string[] },
  ) => {
    for (const [skill, content] of Object.entries(skills)) {
      const dir = path.join(root, name, sha, "skills", skill);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "SKILL.md"), content);
    }
    // Each published version carries its own manifest (store.ts VERSION_MANIFEST_FILE).
    const versionManifest = manifest ?? (await store.getSkillSource(name))?.manifest ?? {
      skills: Object.keys(skills).map((skill) => ({ name: skill, path: `skills/${skill}/SKILL.md` })),
      warnings: [],
    };
    await writeFile(path.join(root, name, sha, VERSION_MANIFEST_FILE), JSON.stringify(versionManifest));
  };
  const register = async (name: string, sha: string, skills: Array<{ name: string }>) => {
    await store.createSkillSource({ name, owner: "alice", kind: "git", location: `https://g/${name}.git` });
    await store.updateSkillSource(name, {
      currentSha: sha,
      manifest: {
        skills: skills.map((skill) => ({
          name: skill.name,
          path: `skills/${skill.name}/SKILL.md`,
        })),
        warnings: [],
      },
    });
    await publish(name, sha, Object.fromEntries(skills.map((skill) => [skill.name, `# ${name}:${skill.name}@${sha}`])), (await store.getSkillSource(name))!.manifest);
  };
  return { store, skillStore, register, publish, resolver: new SkillResolver({ store, skillStore }) };
}

describe("slot text methodology (D17)", () => {
  const TEXT = "Check every migration for a down step.\n- Flag N+1 queries.";

  it("merges a text like a skill: nearest layer wins and names its layer", () => {
    const chain = skillBindingChain(7, "fe/app");
    const merged = mergeSkillBindings(chain, [
      row({ scopeKind: "system" }, { roles: { fix: { text: "system fix" } } }),
      row({ scopeKind: "group", scopeRef: "fe" }, { roles: { review: { skill: "fe:review" } } }),
      row({ scopeKind: "project", scopeRef: "7" }, { roles: { review: { text: TEXT } } }),
    ]);
    expect(merged.roles).toEqual({ review: { text: TEXT }, fix: { text: "system fix" } });
    expect(merged.roleScopes).toEqual({ review: { scopeKind: "project", scopeRef: "7" }, fix: { scopeKind: "system" } });
  });

  /** A resolver whose skill lookups are counted, to prove a text never reaches the skill library. */
  async function countingWorld() {
    const base = await world();
    const calls = { getSkillSource: 0, hasVersion: 0, readVersionManifest: 0 };
    const store = {
      listSkillBindings: base.store.listSkillBindings.bind(base.store),
      getSkillSource: async (name: string) => {
        calls.getSkillSource += 1;
        return base.store.getSkillSource(name);
      },
    };
    const skillStore = {
      versionPath: base.skillStore.versionPath.bind(base.skillStore),
      hasVersion: async (name: string, sha: string) => {
        calls.hasVersion += 1;
        return base.skillStore.hasVersion(name, sha);
      },
      readVersionManifest: async (name: string, sha: string) => {
        calls.readVersionManifest += 1;
        return base.skillStore.readVersionManifest(name, sha);
      },
    };
    return { ...base, calls, resolver: new SkillResolver({ store, skillStore }) };
  }

  it("a project text overrides a group skill without touching the skill library", async () => {
    const { store, register, resolver, calls } = await countingWorld();
    await register("go-skills", SHA_A, [{ name: "go-review" }]);
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe" }, { roles: { review: { skill: "go-skills:go-review" } }, extraSkills: [] });
    await store.putSkillBinding({ scopeKind: "project", scopeRef: "7" }, { roles: { review: { text: TEXT } }, extraSkills: [] });

    const resolved = await resolver.resolve({ taskId: "t1", trigger: "MR_ASSIGNED_REVIEW", projectId: 7, projectPath: "fe/app" });

    expect(resolved.roleText).toEqual({ role: "review", text: TEXT, scopeKind: "project", scopeRef: "7" });
    expect(resolved.roleSkill).toBeUndefined();
    expect(resolved.roleSkillProblem).toBeUndefined();
    expect(resolved.packages).toEqual([]);
    expect(resolved.snapshots).toEqual([]);
    expect(resolved.warnings).toEqual([]);
    expect(calls).toEqual({ getSkillSource: 0, hasVersion: 0, readVersionManifest: 0 });
  });

  it("a group text is cut off by a project null", async () => {
    const { store, resolver } = await world();
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe" }, { roles: { review: { text: TEXT } }, extraSkills: [] });
    await store.putSkillBinding({ scopeKind: "project", scopeRef: "7" }, { roles: { review: null }, extraSkills: [] });

    const resolved = await resolver.resolve({ taskId: "t1", trigger: "MR_ASSIGNED_REVIEW", projectId: 7, projectPath: "fe/app" });

    expect(resolved.roleText).toBeUndefined();
    expect(resolved.roleSkill).toBeUndefined();
  });

  it("a group text reaches projects below it, and extra skills still load beside it", async () => {
    const { store, register, resolver } = await world();
    await register("helpers", SHA_B, [{ name: "gl-fetch" }]);
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe" }, {
      roles: { fix: { text: TEXT } },
      extraSkills: [{ skill: "helpers:gl-fetch" }],
    });

    const resolved = await resolver.resolve({ taskId: "t1", trigger: "MR_AUTO_FIX", projectId: 7, projectPath: "fe/app" });

    expect(resolved.roleText).toEqual({ role: "fix", text: TEXT, scopeKind: "group", scopeRef: "fe" });
    expect(resolved.snapshots.map((snapshot) => snapshot.name)).toEqual(["helpers:gl-fetch"]);
    expect(resolved.snapshots[0]!.role).toBeUndefined();
  });
});

describe("slot skill with supplementary text (D19)", () => {
  const GUIDANCE = "Run `pnpm test:unit` before claiming a fix.\n- The api/ folder is generated.";

  it("a project skill + text replaces the group's skill + text as one value, naming its layer", async () => {
    const { store, register, resolver } = await world();
    await register("go-skills", SHA_A, [{ name: "go-review" }, { name: "deep-review" }]);
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe" }, {
      roles: { review: { skill: "go-skills:go-review", text: "group guidance" } }, extraSkills: [],
    });
    await store.putSkillBinding({ scopeKind: "project", scopeRef: "7" }, {
      roles: { review: { skill: "go-skills:deep-review", text: GUIDANCE } }, extraSkills: [],
    });

    const resolved = await resolver.resolve({ taskId: "t1", trigger: "MR_ASSIGNED_REVIEW", projectId: 7, projectPath: "fe/app" });

    expect(resolved.roleSkill).toMatchObject({
      role: "review", skill: "go-skills:deep-review", packageSha: SHA_A, text: GUIDANCE, scopeKind: "project", scopeRef: "7",
    });
    expect(resolved.roleText).toBeUndefined();
  });

  it("never stacks texts across layers: a nearer plain skill drops the group's text", async () => {
    const { store, register, resolver } = await world();
    await register("go-skills", SHA_A, [{ name: "go-review" }]);
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe" }, {
      roles: { review: { skill: "go-skills:go-review", text: "group guidance" } }, extraSkills: [],
    });
    await store.putSkillBinding({ scopeKind: "project", scopeRef: "7" }, { roles: { review: { skill: "go-skills:go-review" } }, extraSkills: [] });

    const resolved = await resolver.resolve({ taskId: "t1", trigger: "MR_ASSIGNED_REVIEW", projectId: 7, projectPath: "fe/app" });

    expect(resolved.roleSkill).toMatchObject({ skill: "go-skills:go-review", scopeKind: "project" });
    expect(resolved.roleSkill?.text).toBeUndefined();
  });

  it("keeps the text with a pinned version, and inherits it from the group that set it", async () => {
    const { store, register, publish, resolver } = await world();
    await register("tools", SHA_B, [{ name: "fixer" }]);
    await publish("tools", SHA_A, { fixer: "# old fixer" });
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe" }, {
      roles: { fix: { skill: "tools:fixer", pinnedSha: SHA_A, text: GUIDANCE } }, extraSkills: [],
    });

    const pinned = await resolver.resolve({ taskId: "t1", trigger: "MR_AUTO_FIX", projectId: 7, projectPath: "fe/app" });
    expect(pinned.roleSkill).toMatchObject({ packageSha: SHA_A, text: GUIDANCE, scopeKind: "group", scopeRef: "fe" });

    // An upgrade rewrites the pin; the text saved with it still resolves.
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe" }, {
      roles: { fix: { skill: "tools:fixer", pinnedSha: SHA_B, text: GUIDANCE } }, extraSkills: [],
    });
    const upgraded = await resolver.resolve({ taskId: "t2", trigger: "MR_AUTO_FIX", projectId: 7, projectPath: "fe/app" });
    expect(upgraded.roleSkill).toMatchObject({ packageSha: SHA_B, text: GUIDANCE });
  });
});

describe("SkillResolver", () => {
  it("resolves the slot skill and extra skills, loading each whole package", async () => {
    const { store, register, resolver } = await world();
    await register("go-skills", SHA_A, [{ name: "go-review" }, { name: "go-lint" }]);
    await register("helpers", SHA_B, [{ name: "gl-fetch" }]);
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe" }, {
      roles: { review: { skill: "go-skills:go-review" } },
      extraSkills: [{ skill: "helpers:gl-fetch" }],
    });

    const resolved = await resolver.resolve({ taskId: "t1", trigger: "MR_ASSIGNED_REVIEW", projectId: 7, projectPath: "fe/app" });

    expect(resolved.warnings).toEqual([]);
    expect(resolved.roleSkill).toMatchObject({ role: "review", skill: "go-skills:go-review", packageSha: SHA_A });
    expect(resolved.packages.map((item) => `${item.name}@${item.sha}`).sort()).toEqual([`go-skills@${SHA_A}`, `helpers@${SHA_B}`]);
    expect(resolved.snapshots.map((snapshot) => snapshot.name).sort()).toEqual(["go-skills:go-lint", "go-skills:go-review", "helpers:gl-fetch"]);
    const review = resolved.snapshots.find((snapshot) => snapshot.name === "go-skills:go-review")!;
    expect(review).toMatchObject({
      source: "package",
      role: "review",
      packageSha: SHA_A,
      filePath: `/run/ci-agent/skill-store/go-skills/${SHA_A}/skills/go-review/SKILL.md`,
      content: `# go-skills:go-review@${SHA_A}`,
    });
    expect(resolved.snapshots.filter((snapshot) => snapshot.role)).toHaveLength(1);
  });

  it("honours a pinned sha over the package's current version", async () => {
    const { store, register, publish, resolver } = await world();
    await register("tools", SHA_B, [{ name: "fixer" }]);
    await publish("tools", SHA_A, { fixer: "# old fixer" });
    await store.putSkillBinding({ scopeKind: "system" }, { roles: { fix: { skill: "tools:fixer", pinnedSha: SHA_A } }, extraSkills: [] });

    const resolved = await resolver.resolve({ taskId: "t1", trigger: "MR_AUTO_FIX", projectId: 7, projectPath: "fe/app" });

    expect(resolved.roleSkill?.packageSha).toBe(SHA_A);
    expect(resolved.snapshots[0]?.content).toBe("# old fixer");
  });

  it("skips delisted, unsynced, unpublished and unknown skills with warnings", async () => {
    const { store, register, resolver } = await world();
    await register("gone", SHA_A, [{ name: "x" }]);
    await store.updateSkillSource("gone", { status: "delisted" });
    await store.createSkillSource({ name: "fresh", owner: "bob", kind: "git", location: "https://g/fresh.git" });
    await register("half", SHA_B, [{ name: "y" }]);
    await store.updateSkillSource("half", { currentSha: SHA_A });
    await store.putSkillBinding({ scopeKind: "system" }, {
      roles: { review: { skill: "gone:x" } },
      extraSkills: [{ skill: "fresh:z" }, { skill: "half:y" }, { skill: "nobody:w" }, { skill: "bad-format" }],
    });

    const resolved = await resolver.resolve({ taskId: "t1", trigger: "SLASH_REVIEW", projectId: 7, projectPath: "fe/app" });

    expect(resolved.roleSkill).toBeUndefined();
    expect(resolved.roleSkillProblem).toMatchObject({ role: "review", skill: "gone:x" });
    expect(resolved.snapshots).toEqual([]);
    expect(resolved.warnings.join("\n")).toContain("已被管理员下架");
    expect(resolved.warnings.join("\n")).toContain("还没有同步过");
    expect(resolved.warnings.join("\n")).toContain("未发布到技能存储");
    expect(resolved.warnings.join("\n")).toContain("不存在或已删除");
    expect(resolved.warnings.join("\n")).toContain("<包名>:<技能名>");
  });

  it("binds nothing for triggers outside every slot, but still loads extra skills", async () => {
    const { store, register, resolver } = await world();
    await register("tools", SHA_A, [{ name: "helper" }]);
    await store.putSkillBinding({ scopeKind: "system" }, { roles: { review: { skill: "tools:helper" } }, extraSkills: [{ skill: "tools:helper" }] });

    const resolved = await resolver.resolve({ taskId: "t1", trigger: "CI_REBASE", projectId: 7, projectPath: "fe/app" });

    expect(resolved.roleSkill).toBeUndefined();
    expect(resolved.snapshots.map((snapshot) => snapshot.name)).toEqual(["tools:helper"]);
    expect(resolved.snapshots[0]?.role).toBeUndefined();
  });

  it("skips a same-package reference that expects a different version than the one loaded", async () => {
    const { store, register, publish, resolver } = await world();
    await register("tools", SHA_B, [{ name: "review" }, { name: "lint" }]);
    await publish("tools", SHA_A, { review: "# old review", lint: "# old lint" });
    await store.putSkillBinding({ scopeKind: "system" }, {
      roles: { review: { skill: "tools:review", pinnedSha: SHA_A } },
      extraSkills: [{ skill: "tools:lint" }],
    });
    const resolved = await resolver.resolve({ taskId: "t1", trigger: "SLASH_REVIEW", projectId: 7, projectPath: "fe/app" });
    expect(resolved.roleSkill?.packageSha).toBe(SHA_A);
    expect(resolved.warnings.join("\n")).toContain("tools:lint");
    expect(resolved.warnings.join("\n")).toContain("不一致");
  });
});
