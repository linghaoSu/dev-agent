import type { SettingDefinition } from "./types.ts";

/**
 * Builds the settings registry and rejects a malformed one at module load, so
 * a bad record fails every test that imports the catalog instead of showing
 * up later as a wrong console page or document. Knows no module by name.
 */
export interface SettingsRegistry {
  readonly all: readonly SettingDefinition[];
  get(key: string): SettingDefinition | undefined;
  /** The deployment setting read from `name`, if one is registered. */
  byEnv(name: string): SettingDefinition | undefined;
}

const KEY_PATTERN = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)+$/;
const ENV_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const MODEL_PATTERN = /^[A-Z][A-Za-z0-9]*$/;

export class SettingsRegistryError extends Error {}

export function defineSettingsRegistry(definitions: readonly SettingDefinition[]): SettingsRegistry {
  const byKey = new Map<string, SettingDefinition>();
  const byEnvName = new Map<string, SettingDefinition>();
  const fail = (key: string, problem: string): never => {
    throw new SettingsRegistryError(`setting ${key}: ${problem}`);
  };

  for (const setting of definitions) {
    const { key } = setting;
    if (!KEY_PATTERN.test(key)) fail(key, "key must be dotted lowerCamel segments, e.g. module.settingName");
    if (byKey.has(key)) fail(key, "registered twice");
    if (!setting.effect.trim()) fail(key, "effect must say what it changes and when");
    if (new Set(setting.scopes).size !== setting.scopes.length) fail(key, "scopes repeat");
    if ("value" in setting.default && /\$\{[A-Z][A-Z0-9_]*\}/.test(JSON.stringify(setting.default.value))) {
      fail(key, "a default derived from another setting uses fromSetting (with suffix), not a ${...} placeholder");
    }

    if (setting.layer === "deployment") {
      if (setting.scopes.length > 0) fail(key, "a deployment setting has no scopes");
      if (!setting.env) fail(key, "a deployment setting names its environment variable");
      if (setting.merge || setting.storage) fail(key, "merge and storage are for scoped settings");
      if (setting.env?.kind === "productBehavior" && setting.cleanup !== "migrateToScoped" && setting.cleanup !== "delete") {
        fail(key, "a product-behaviour variable says where it goes: cleanup migrateToScoped or delete");
      }
    } else {
      if (setting.env) fail(key, "only a deployment setting names an environment variable");
      if (setting.scopes.length === 0) fail(key, "a scoped or repository setting needs at least one scope");
    }
    if (setting.layer === "scoped") {
      if (!setting.merge) fail(key, "a scoped setting says how its layers merge");
      if (!setting.storage?.length) fail(key, "a scoped setting says where each layer is stored");
    }
    if (setting.layer === "repoFile" && (setting.merge || setting.storage)) {
      fail(key, "a repository setting is read from the target branch, not stored");
    }
    for (const column of setting.storage ?? []) {
      if (!MODEL_PATTERN.test(column.model) || !column.field) fail(key, `bad storage column ${column.model}.${column.field}`);
    }
    if (setting.env) {
      if (!ENV_PATTERN.test(setting.env.name)) fail(key, `bad environment variable name ${setting.env.name}`);
      const other = byEnvName.get(setting.env.name);
      if (other) fail(key, `${setting.env.name} is already registered as ${other.key}`);
      byEnvName.set(setting.env.name, setting);
    }
    byKey.set(key, setting);
  }

  // References are checked once every key is known, so order does not matter.
  for (const setting of definitions) {
    if ("fromSetting" in setting.default) {
      const target = byKey.get(setting.default.fromSetting);
      if (!target) fail(setting.key, `default refers to unknown setting ${setting.default.fromSetting}`);
      if (target!.key === setting.key) fail(setting.key, "default refers to itself");
    }
    if (setting.cappedBy !== undefined) {
      const cap = byKey.get(setting.cappedBy);
      if (!cap) fail(setting.key, `capped by unknown setting ${setting.cappedBy}`);
      if (cap!.layer !== "deployment") fail(setting.key, `capped by ${setting.cappedBy}, which is not a deployment setting`);
    }
  }

  const all = Object.freeze([...definitions]);
  return {
    all,
    get: (key) => byKey.get(key),
    byEnv: (name) => byEnvName.get(name),
  };
}
