import type { SettingDefinition } from "../types.ts";

/** Slot skills (owner: kernel · skills). Resolved by apps/server/src/skills/resolver.ts. */
export const skillSettings: SettingDefinition[] = [
  {
    key: "skills.roles",
    owner: "kernel.skills",
    layer: "scoped",
    scopes: ["system", "group", "project"],
    default: { value: {} },
    visibility: "basic",
    effect: "评审、修复、Issue 计划、MR 修复计划、Issue 实施 5 个槽位各用哪个技能或自定义文本，技能可带补充说明。每个槽位各自取最近一个提到它的层（显式置空也会截断继承），都没设时用内置的通用方法。对之后创建的任务生效。",
    merge: "perField",
    storage: [{ model: "SkillBinding", field: "roles" }],
  },
  {
    key: "skills.extra",
    owner: "kernel.skills",
    layer: "scoped",
    scopes: ["system", "group", "project"],
    default: { value: [] },
    visibility: "advanced",
    effect: "除槽位外随任务挂载的按需技能。各层累加，近的层可以移除继承来的某一个。对之后创建的任务生效。",
    merge: "accumulate",
    storage: [{ model: "SkillBinding", field: "extraSkills" }],
  },
];
