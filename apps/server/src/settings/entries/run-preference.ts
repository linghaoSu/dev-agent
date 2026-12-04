import type { SettingDefinition } from "../types.ts";

/** Run preference settings (owner: kernel · run preference). */
export const runPreferenceSettings: SettingDefinition[] = [
  {
    key: "runPreference.deploymentDefaultAgent",
    owner: "kernel.runPreference",
    layer: "deployment",
    scopes: [],
    default: { value: "codex" },
    visibility: "internal",
    effect: "部署的默认 Agent，没有任何作用域设置时使用。取值 codex / claude / opencode / cursor，无法识别时按 codex。重启服务后生效。",
    env: { name: "DEFAULT_AGENT", k8s: "configMap", kind: "deployment" },
  },
  {
    key: "runPreference.defaultAgent",
    owner: "kernel.runPreference",
    layer: "scoped",
    scopes: ["system", "group", "project"],
    default: { fromSetting: "runPreference.deploymentDefaultAgent" },
    visibility: "basic",
    effect: "任务默认使用哪个 Agent，凭证随之选择。与各 Agent 的模型、推理强度逐字段取最近一个设置了的层。对之后创建的任务生效。",
    merge: "perField",
    storage: [{ model: "RunPreference", field: "defaultAgent" }],
  },
  {
    key: "runPreference.perAgent",
    owner: "kernel.runPreference",
    layer: "scoped",
    scopes: ["system", "group", "project"],
    default: { value: {} },
    visibility: "advanced",
    effect: "各 Agent 的模型与推理强度（codex 的 reasoningEffort、claude 的 effort、opencode 的 variant、cursor 只有模型）。每个 Agent 的每个字段各自取最近一个设置了的层，都没设时用 CLI 自己的默认。对之后创建的任务生效。",
    merge: "perField",
    storage: [{ model: "RunPreference", field: "perAgent" }],
  },
];
