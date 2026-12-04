import { DEFAULT_ARTIFACT_CONNECT_TIMEOUT_MS, DEFAULT_ARTIFACT_SWEEP_INTERVAL_MS, DEFAULT_ARTIFACT_SYNC_TIMEOUT_MS } from "../../artifacts/types.ts";
import { deploymentSetting, UNSET } from "../deployment.ts";
import type { SettingDefinition } from "../types.ts";

/** Design artifact service settings (owner: artifacts). */
export const artifactSettings: SettingDefinition[] = [
  deploymentSetting({ key: "artifacts.root", owner: "artifacts", env: "ARTIFACT_ROOT", default: UNSET, effect: "设计产物服务的宿主机绝对路径；设置即开启该服务。", k8s: "podSpec" }),
  deploymentSetting({ key: "artifacts.allowHttp", owner: "artifacts", env: "ARTIFACT_ALLOW_HTTP", default: { value: false }, effect: "允许纯 HTTP 的产物源。" }),
  deploymentSetting({ key: "artifacts.managerUsers", owner: "artifacts", env: "ARTIFACT_MANAGER_USERS", default: { value: [] }, effect: "可以管理全局产物源的 GitLab 用户名（JSON 数组或逗号分隔）；开启服务时必填。" }),
  deploymentSetting({ key: "artifacts.connectTimeoutMs", owner: "artifacts", env: "ARTIFACT_CONNECT_TIMEOUT_MS", default: { value: DEFAULT_ARTIFACT_CONNECT_TIMEOUT_MS }, effect: "连接产物源的时限（毫秒）。" }),
  deploymentSetting({ key: "artifacts.syncTimeoutMs", owner: "artifacts", env: "ARTIFACT_SYNC_TIMEOUT_MS", default: { value: DEFAULT_ARTIFACT_SYNC_TIMEOUT_MS }, effect: "单次同步产物源的时限（毫秒）。" }),
  deploymentSetting({ key: "artifacts.sweepIntervalMs", owner: "artifacts", env: "ARTIFACT_SWEEP_INTERVAL_MS", default: { value: DEFAULT_ARTIFACT_SWEEP_INTERVAL_MS }, effect: "产物同步与清理的轮询间隔（毫秒）；0 关闭。" }),
];
