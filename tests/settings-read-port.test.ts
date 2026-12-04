// 整理期退出漏项 X3 (consolidation-plan-2026-11「1.2 的 MR 拆分」M7 行: ModulePorts.settings made required): the
// settings read port. Pins the values and sources the console's effective-settings route reports for the same keys,
// the refusal of keys the port cannot read yet, and that the platform's ports carry it.
import { describe, expect, it } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { settingsOf } from "../apps/server/src/module-port-access.ts";
import { createModulePorts } from "../apps/server/src/module-ports.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { settingsRegistry } from "../apps/server/src/settings/catalog.ts";
import { settingsReadPort } from "../apps/server/src/settings/read-port.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { DEFAULT_PROFILE_EMBEDDING_MODEL, DEFAULT_PROFILE_SETTINGS } from "../packages/shared/src/index.ts";

const project = { scope: "project" as const, ref: "7" };

describe("the settings read port (X3)", () => {
  it("gives the stored project value with source project, and the registered default otherwise", async () => {
    const store = new InMemoryStore();
    const port = settingsReadPort({ store });
    expect(await port.effective("profile.injectTokenBudget", project)).toEqual({ value: DEFAULT_PROFILE_SETTINGS.injectTokenBudget, source: "default" });
    await store.updateProfileSettings({ scopeKind: "project", scopeRef: "7" }, { injectTokenBudget: 1234, citeFooter: false });
    expect(await port.effective("profile.injectTokenBudget", project)).toEqual({ value: 1234, source: "project" });
    expect(await port.effective("profile.citeFooter", project)).toEqual({ value: false, source: "project" });
    // A row saved for one column carries the others at their default: those read as the default.
    expect(await port.effective("profile.injectMaxRules", project)).toEqual({ value: DEFAULT_PROFILE_SETTINGS.injectMaxRules, source: "default" });
    // Another project is untouched.
    expect(await port.effective("profile.injectTokenBudget", { scope: "project", ref: "8" })).toMatchObject({ source: "default" });
  });

  it("reads the harvest state's fields too", async () => {
    const store = new InMemoryStore();
    const port = settingsReadPort({ store });
    const before = await port.effective<boolean>("profile.harvestEnabled", project);
    expect(before.source).toBe("default");
    await store.updateProfileHarvestState(7, { enabled: !before.value });
    expect(await port.effective("profile.harvestEnabled", project)).toEqual({ value: !before.value, source: "project" });
  });

  it("gives, for every profile key stored on a project, the very value the stored row holds — except two optional columns", async () => {
    // Expected values are read off the row itself, not through the port's own rule (storedSettingValue), so this
    // can catch a difference. Checked on the default row and on a row saved with non-default values.
    const store = new InMemoryStore();
    const port = settingsReadPort({ store });
    const keys = settingsRegistry.all.flatMap((setting) => {
      const [storage] = setting.storage ?? [];
      return setting.owner === "profile" && storage?.model === "ProfileSetting" ? [{ key: setting.key, field: storage.field }] : [];
    });
    // Optional columns absent from a row: the module read undefined; the port gives the registered default.
    const optional: Record<string, unknown> = { "profile.embeddingCredentialId": null, "profile.embeddingModel": DEFAULT_PROFILE_EMBEDDING_MODEL };
    const check = async () => {
      const row = await store.getProfileSettings({ scopeKind: "project", scopeRef: "7" }) as unknown as Record<string, unknown>;
      for (const { key, field } of keys) {
        const read = (await port.effective(key, project)).value;
        if (row[field] === undefined && key in optional) {
          expect(read, key).toEqual(optional[key]);
          continue;
        }
        expect(read, key).toEqual(row[field]);
      }
    };
    await check();
    expect(Object.keys(optional).every((key) => keys.some((entry) => entry.key === key))).toBe(true);
    await store.updateProfileSettings({ scopeKind: "project", scopeRef: "7" }, {
      injectTokenBudget: 2000, injectMaxRules: 7, citeFooter: false, outputFilterEnabled: true, outputFilterThreshold: 0.9,
      embeddingCredentialId: "cred-x", embeddingModel: "bge-m3",
    });
    await check();
    // Once saved, the two optional columns read the same on both sides.
    expect(await port.effective("profile.embeddingCredentialId", project)).toEqual({ value: "cred-x", source: "project" });
    expect(await port.effective("profile.embeddingModel", project)).toEqual({ value: "bge-m3", source: "project" });
  });

  it("refuses, with the reason, a key it cannot read yet, an unknown key, another scope and a bad project id", async () => {
    const port = settingsReadPort({ store: new InMemoryStore() });
    await expect(port.effective("no.suchKey", project)).rejects.toThrow("设置读侧端口：注册表里没有 no.suchKey");
    await expect(port.effective("review.autoResolve", project)).rejects.toThrow("设置读侧端口：review.autoResolve 在 project 作用域还不能经端口读取");
    await expect(port.effective("profile.injectTokenBudget", { scope: "system" })).rejects.toThrow("在 system 作用域还不能经端口读取");
    await expect(port.effective("profile.injectTokenBudget", { scope: "project", ref: "x" })).rejects.toThrow("项目 id 无效");
  });
});

describe("the platform's ports carry the settings read port (X3)", () => {
  it("is given by createModulePorts and read through settingsOf, which says so when a hand-built ModulePorts lacks it", async () => {
    const store = new InMemoryStore();
    await store.updateProfileSettings({ scopeKind: "project", scopeRef: "7" }, { injectMaxRules: 9 });
    const ports = createModulePorts({
      store,
      config: loadConfig({}),
      userAuth: { projectAccessLevel: async () => "unavailable" } as never,
      enqueue: async () => undefined,
      log: () => undefined,
    });
    expect(await settingsOf(ports).effective("profile.injectMaxRules", project)).toEqual({ value: 9, source: "project" });
    expect(() => settingsOf({} as ModulePorts)).toThrow("设置读侧端口：平台没有提供 settings");
  });
});
