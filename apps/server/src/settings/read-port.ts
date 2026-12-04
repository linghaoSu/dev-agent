/**
 * 设置读侧端口的平台实现（ports/settings-retention.ts 的 SettingsReadPort；consolidation-plan-2026-11「1.2 的 MR 拆分」M7 行
 * 「settings 由 1.5 补上并改回必填」，整理期退出漏项 X3）。能力模块按注册表的 key 读某个作用域的生效值和来源，不再自己读存储。
 *
 * 只抽象、不改行为：值与来源的判定和「生效配置与来源」接口（http/settings-effective.ts）用同一个函数（storedSettingValue），
 * 两边不会说法不一。目前只接画像存在项目上的设置（owner 为 profile、存储在 ProfileSetting / ProfileHarvestState 的那些）；
 * 别的 key 还没有经端口读取的实现，读它们会抛出说明原因的错误，而不是悄悄给默认值。以后接入时按同一个函数扩充。
 */
import { isDeepStrictEqual } from "node:util";

import type { SettingScopeRef, SettingsReadPort } from "../ports/settings-retention.ts";
import type { TaskStore } from "../store.ts";
import { settingsRegistry } from "./catalog.ts";
import type { SettingDefinition, SettingJsonValue } from "./types.ts";

/**
 * 存在某一行上的设置的生效值：行上没有值，或者值等于注册的默认值，都算默认（行一旦保存过任一列就带着全部列，
 * 等于默认的存储值分不出是项目特意选的）；否则是这一层给的值。与 1.5 的「生效配置与来源」逐字同一个规则。
 */
export function storedSettingValue(
  setting: SettingDefinition,
  stored: unknown,
): { value: SettingJsonValue; fromDefault: boolean } {
  const fallback = "value" in setting.default ? setting.default.value : null;
  return stored === undefined || stored === null || isDeepStrictEqual(stored, fallback)
    ? { value: fallback, fromDefault: true }
    : { value: stored as SettingJsonValue, fromDefault: false };
}

export function settingsReadPort(deps: { store: Pick<TaskStore, "getProfileSettings" | "getProfileHarvestState"> }): SettingsReadPort {
  return {
    async effective<T>(key: string, scope: SettingScopeRef): Promise<{ value: T; source: string }> {
      const setting = settingsRegistry.get(key);
      if (!setting) throw new Error(`设置读侧端口：注册表里没有 ${key}`);
      const [storage] = setting.storage ?? [];
      if (setting.owner !== "profile" || !storage || scope.scope !== "project" || !setting.scopes.includes("project")) {
        throw new Error(`设置读侧端口：${key} 在 ${scope.scope} 作用域还不能经端口读取`);
      }
      const projectId = Number(scope.ref);
      if (!Number.isSafeInteger(projectId) || projectId <= 0) throw new Error(`设置读侧端口：项目 id 无效（${scope.ref ?? ""}）`);
      const row = storage.model === "ProfileSetting"
        ? await deps.store.getProfileSettings({ scopeKind: "project", scopeRef: String(projectId) })
        : await deps.store.getProfileHarvestState(projectId);
      const { value, fromDefault } = storedSettingValue(setting, (row as unknown as Record<string, unknown>)[storage.field]);
      return { value: value as T, source: fromDefault ? "default" : "project" };
    },
  };
}
