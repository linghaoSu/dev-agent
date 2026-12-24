import type { SettingDefinition } from "../types.ts";

/** Credential routing settings (owner: kernel · credential). */
export const credentialSettings: SettingDefinition[] = [
  {
    // The model mapping travels with the binding it is stored on: the
    // resolver hands over only the chosen binding's mapping and never takes
    // one from another layer, so both columns are one setting.
    key: "credential.binding",
    owner: "kernel.credential",
    layer: "scoped",
    scopes: ["system", "group", "project"],
    default: { value: null },
    visibility: "basic",
    effect: "每个 Agent 用哪份凭证运行任务，以及这份绑定上的模型槽位映射（只对 Copilot 与自定义 Provider 凭证有意义，留空用 Provider 的建议值）。从项目往 group、系统逐层查，层内按主凭证、本人指定的兜底、项目/群组成员主动添加的兜底（按添加时间从早到晚）或本层配置的负载分布策略，取校验通过且未耗尽/未触达保底额度的凭证；本层全部耗尽、达保底或主人失去权限时继续往上级群组与系统层兜底；某一层的访问检查无法得出结论（如 GitLab 不可达）且该层没有其他可用凭证时直接失败，不再往外层退。模型映射只取选中的那份绑定上的，不从别的层继承。都没有可用绑定时任务因缺凭证而无法启动。对之后启动的任务生效。",
    merge: "firstUsable",
    storage: [
      { model: "CredentialBinding", field: "credentialId" },
      { model: "CredentialBinding", field: "modelMapping" },
      { model: "CredentialBinding", field: "fallbackIds" },
      { model: "CredentialBinding", field: "projectFallback" },
    ],
  },
  {
    key: "credential.distribution",
    owner: "kernel.credential",
    layer: "scoped",
    scopes: ["group", "project"],
    default: { value: {} },
    visibility: "basic",
    effect: "同一项目或群组内存在多份可用凭证时，各 Runner（Codex / Claude / opencode）的负载分布策略：priority（主备顺序，默认）、weighted_quota（按套餐容量与高于保底额度的剩余量加权随机）或 highest_quota（最高有效剩余额度优先）。仅作用于当前作用域内的可用凭证池，上级群组与系统层始终作为兜底。",
    merge: "replace",
    storage: [
      { model: "GroupSetting", field: "credentialDistribution" },
      { model: "ProjectSetting", field: "credentialDistribution" },
    ],
  },
];
