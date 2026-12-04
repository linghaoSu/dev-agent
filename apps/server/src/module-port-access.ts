/**
 * 能力模块取用端口的函数（consolidation-plan-2026-11「1.2 的 MR 拆分」M7 行的验收项）。
 * ModulePorts 的端口在类型上都是必填，但用例常用 `as ModulePorts` 拼出不完整的假端口，类型拦不住缺失；
 * 模块经这里取用，缺失时抛出说明哪个端口没给的错误，而不是在调用处报 undefined。不得改用非空断言。
 */
import type { ModulePorts } from "./ports/capability-module.ts";
import type { ModelCredentialPort } from "./ports/gitlab-access.ts";
import type { SettingsReadPort } from "./ports/settings-retention.ts";

/** 模型凭证端口（P2-1）；平台没有提供时抛错。 */
export function modelCredentialsOf(ports: Pick<ModulePorts, "modelCredentials">): ModelCredentialPort {
  const port = ports.modelCredentials as ModelCredentialPort | undefined;
  if (!port) throw new Error("模型凭证端口：平台没有提供 modelCredentials（检查 createModulePorts 或用例拼出的端口）");
  return port;
}

/** 设置读侧端口（整理期退出漏项 X3）；平台没有提供时抛错。 */
export function settingsOf(ports: Pick<ModulePorts, "settings">): SettingsReadPort {
  const port = ports.settings as SettingsReadPort | undefined;
  if (!port) throw new Error("设置读侧端口：平台没有提供 settings（检查 createModulePorts 或用例拼出的端口）");
  return port;
}
