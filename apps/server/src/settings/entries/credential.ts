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
    effect: "每个 Agent 用哪份凭证运行任务，以及这份绑定上的模型槽位映射（只对 Copilot 与自定义 Provider 凭证有意义，留空用 Provider 的建议值）。从项目往 group、系统逐层查，层内按主凭证、本人指定的兜底、项目成员主动添加的兜底（按添加时间从早到晚）的顺序，取第一份校验通过的；主人已失去权限的绑定会被跳过，继续往外层找；某一层的访问检查无法得出结论（如 GitLab 不可达）且该层没有其他可用凭证时直接失败，不再往外层退。模型映射只取选中的那份绑定上的，不从别的层继承。都没有可用绑定时任务因缺凭证而无法启动。对之后启动的任务生效。",
    merge: "firstUsable",
    storage: [
      { model: "CredentialBinding", field: "credentialId" },
      { model: "CredentialBinding", field: "modelMapping" },
      { model: "CredentialBinding", field: "fallbackIds" },
      { model: "CredentialBinding", field: "projectFallback" },
    ],
  },
];
