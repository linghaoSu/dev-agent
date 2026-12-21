// The settings registry (consolidation-plan-2026-11 §4.2): its validation, and
// that the registered records match where the values really live today.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG, DEPRECATED_REVIEW_VIEW_ENV, RETIRED_AX_ENV } from "../apps/server/src/config.ts";
import { AUTH_CONFIGURABLE_AGENTS } from "../apps/server/src/credential-storage.ts";
import { settingsRegistry } from "../apps/server/src/settings/catalog.ts";
import { defineSettingsRegistry, SettingsRegistryError } from "../apps/server/src/settings/registry.ts";
import type { SettingDefinition } from "../apps/server/src/settings/types.ts";

const root = process.cwd();
const schema = readFileSync(path.join(root, "apps/server/prisma/schema.prisma"), "utf8");
const AUDIT = ["updatedByUserId", "createdAt", "updatedAt"];
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

/** Field names of a Prisma model. */
function modelFields(model: string): string[] {
  const match = new RegExp(`\\nmodel ${model} \\{\\n([\\s\\S]*?)\\n\\}`).exec(schema);
  expect(match, `model ${model} is missing from schema.prisma`).not.toBeNull();
  return match![1]!.split("\n").map((line) => /^\s{2}(\w+)\s/.exec(line)?.[1]).filter((name): name is string => !!name);
}

const scoped: SettingDefinition = {
  key: "demo.mode",
  owner: "reviewView",
  layer: "scoped",
  scopes: ["system", "project"],
  default: { value: "off" },
  visibility: "basic",
  effect: "示例。",
  merge: "replace",
  storage: [{ model: "ProjectSetting", field: "demoMode" }],
};
const deployment: SettingDefinition = {
  key: "demo.enabled",
  owner: "reviewView",
  layer: "deployment",
  scopes: [],
  default: { value: true },
  visibility: "internal",
  effect: "示例。",
  env: { name: "DEMO_ENABLED", kind: "deployment" },
};

describe("defineSettingsRegistry", () => {
  it("accepts well-formed records and looks them up by key and by environment variable", () => {
    const registry = defineSettingsRegistry([{ ...scoped, cappedBy: "demo.enabled" }, deployment]);
    expect(registry.all.map((setting) => setting.key)).toEqual(["demo.mode", "demo.enabled"]);
    expect(registry.get("demo.mode")?.layer).toBe("scoped");
    expect(registry.byEnv("DEMO_ENABLED")?.key).toBe("demo.enabled");
    expect(registry.byEnv("UNKNOWN")).toBeUndefined();
  });

  it.each<[string, SettingDefinition[], RegExp]>([
    ["a duplicate key", [scoped, scoped], /registered twice/],
    ["a key that is not dotted lowerCamel", [{ ...scoped, key: "DemoMode" }], /dotted lowerCamel/],
    ["an empty effect", [{ ...scoped, effect: "  " }], /effect/],
    ["repeated scopes", [{ ...scoped, scopes: ["project", "project"] }], /scopes repeat/],
    ["a deployment setting with scopes", [{ ...deployment, scopes: ["system"] }], /no scopes/],
    ["a deployment setting without a variable", [{ ...deployment, env: undefined }], /names its environment variable/],
    ["a deployment setting with storage", [{ ...deployment, storage: scoped.storage }], /merge and storage/],
    ["a scoped setting with a variable", [{ ...scoped, env: { name: "DEMO", kind: "deployment" } }], /only a deployment setting/],
    ["a scoped setting without scopes", [{ ...scoped, scopes: [] }], /at least one scope/],
    ["a scoped setting without a merge", [{ ...scoped, merge: undefined }], /how its layers merge/],
    ["a scoped setting without storage", [{ ...scoped, storage: [] }], /where each layer is stored/],
    ["a repository setting with storage", [{ ...scoped, layer: "repoFile", merge: undefined }], /read from the target branch/],
    ["a lowercase variable name", [{ ...deployment, env: { name: "demo_enabled", kind: "deployment" } }], /bad environment variable name/],
    ["one variable registered twice", [deployment, { ...deployment, key: "demo.other" }], /already registered as demo\.enabled/],
    ["a default from an unknown setting", [{ ...scoped, default: { fromSetting: "demo.missing" } }], /unknown setting demo\.missing/],
    ["a ${...} placeholder in a literal default", [{ ...scoped, default: { value: "${WORKSPACE_ROOT}/x" } }], /fromSetting \(with suffix\)/],
    ["a default from itself", [{ ...scoped, default: { fromSetting: "demo.mode" } }], /refers to itself/],
    ["a cap by an unknown setting", [{ ...scoped, cappedBy: "demo.missing" }], /capped by unknown setting/],
    ["a cap by a scoped setting", [{ ...scoped, cappedBy: "demo.mode" }, { ...scoped, key: "demo.other" }], /not a deployment setting/],
    ["a product-behaviour variable without a destination", [{ ...deployment, env: { name: "DEMO_ENABLED", kind: "productBehavior" } }], /cleanup migrateToScoped or delete/],
    ["a product-behaviour variable marked for another cleanup", [{ ...deployment, env: { name: "DEMO_ENABLED", kind: "productBehavior" }, cleanup: "internalize" }], /cleanup migrateToScoped or delete/],
  ])("rejects %s", (_name, definitions, message) => {
    expect(() => defineSettingsRegistry(definitions)).toThrow(SettingsRegistryError);
    expect(() => defineSettingsRegistry(definitions)).toThrow(message);
  });
});

/**
 * Environment variables the server reads: `env.NAME` and quoted names in
 * config.ts (some are read through a name variable), and `process.env.NAME`
 * anywhere in the server, minus the retired and deprecated names config.ts
 * only checks for, and the process's own HOME / PATH / XDG_CACHE_HOME.
 */
function environmentVariablesRead(): Set<string> {
  const config = read("apps/server/src/config.ts");
  const names = new Set([
    ...[...config.matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)].map((match) => match[1]!),
    ...[...config.matchAll(/"([A-Z][A-Z0-9_]{2,})"/g)].map((match) => match[1]!),
  ]);
  for (const file of readdirSync(path.join(root, "apps/server/src"), { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts")) continue;
    for (const match of read(path.join("apps/server/src", file)).matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) names.add(match[1]!);
  }
  // Names built at run time (env[`PREFIX_${...}`]) are invisible to the scans
  // above; each such read is listed here with the names it can produce.
  const computedReads: Record<string, string[]> = {
    "INTERACTIVE_LOGIN_COMMAND_": AUTH_CONFIGURABLE_AGENTS.map((agent) => `INTERACTIVE_LOGIN_COMMAND_${agent.toUpperCase()}`),
  };
  for (const match of config.matchAll(/env\[`([A-Z0-9_]*)\$\{/g)) {
    expect(computedReads[match[1]!], `config.ts reads env[\`${match[1]}\${...}\`]: list the names it produces in computedReads`).toBeDefined();
  }
  for (const produced of Object.values(computedReads)) for (const name of produced) names.add(name);
  const retired = /const RETIRED_ENV_NAMES[^=]*= \[([\s\S]*?)\n\];/.exec(config);
  expect(retired, "RETIRED_ENV_NAMES moved; update this test").not.toBeNull();
  for (const match of retired![1]!.matchAll(/\["([A-Z0-9_]+)"/g)) names.delete(match[1]!);
  for (const name of [...DEPRECATED_REVIEW_VIEW_ENV, ...Object.values(RETIRED_AX_ENV), "HOME", "PATH", "XDG_CACHE_HOME"]) names.delete(name);
  return names;
}

/**
 * The product-behaviour variables (SettingEnvKind), as the user confirmed them
 * on 2026-11-25. consolidation-plan-2026-11 §6: each has a destination (checked
 * by the registry) and the list only shrinks — moving one to the scoped
 * settings or deleting it removes it here; adding one needs the user's say.
 */
const PRODUCT_BEHAVIOR_ENV = `
  AUTO_ASSIGN_BOT_REVIEWER AUTO_ASSIGN_BOT_REVIEWER_PROJECTS INTEGRATION_PARAMS INTEGRATION_PARAM_PREFIXES
  ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED MR_AUTO_FIX_DECISION_AGENT MR_AUTO_FIX_ENABLED MR_REVIEW_TRIGGER
  REVIEW_INCREMENTAL_ENABLED REVIEW_INCREMENTAL_FULL_EVERY REVIEW_INCREMENTAL_MAX_CHANGED_RATIO
  REVIEW_VIEW_COMPONENT_DOCS_SOURCES REVIEW_VIEW_DISABLED_PROJECTS REVIEW_VIEW_GENERATED_GLOBS
  REVIEW_VIEW_SMALL_MAX_CHANGED_LINES REVIEW_VIEW_SMALL_MAX_HUNKS REVIEW_VIEW_TRIVIA_EXTENSIONS
  REVIEW_VIEW_TRIVIA_MAX_CHANGED_LINES
`.trim().split(/\s+/);

describe("product-behaviour variables (consolidation-plan-2026-11 §6)", () => {
  const productBehavior = () => settingsRegistry.all.filter((setting) => setting.env?.kind === "productBehavior");

  it("are exactly the confirmed list: the list only shrinks", () => {
    expect(productBehavior().map((setting) => setting.env!.name).sort()).toEqual([...PRODUCT_BEHAVIOR_ENV].sort());
  });

  it("each have a destination: moved to the scoped settings or deleted", () => {
    for (const setting of productBehavior()) expect(["migrateToScoped", "delete"], setting.env!.name).toContain(setting.cleanup);
  });

  it("every deployment variable says which kind it is", () => {
    for (const setting of settingsRegistry.all.filter((candidate) => candidate.env)) {
      expect(["deployment", "productBehavior"], setting.env!.name).toContain(setting.env!.kind);
    }
  });
});

describe("environment variables", () => {
  it("every variable the server reads is registered", () => {
    const unregistered = [...environmentVariablesRead()].filter((name) => !settingsRegistry.byEnv(name)).sort();
    expect(unregistered, "register these in apps/server/src/settings/entries/ or the module's modules/<module>/settings-entries.ts").toEqual([]);
  });

  it("every registered variable is one the server reads", () => {
    const names = environmentVariablesRead();
    const unread = settingsRegistry.all.filter((setting) => setting.env && !names.has(setting.env.name)).map((setting) => setting.env!.name);
    expect(unread).toEqual([]);
  });
});

describe("the registered settings", () => {
  it("load as a valid registry", () => {
    expect(settingsRegistry.all.length).toBeGreaterThan(0);
  });

  it.each(settingsRegistry.all.filter((setting) => setting.storage).flatMap((setting) =>
    setting.storage!.map((column) => [setting.key, column.model, column.field] as const)))(
    "%s is stored in a real column %s.%s",
    (_key, model, field) => {
      expect(modelFields(model)).toContain(field);
    },
  );


  it("registers every settings column of the settings tables; the rest is listed as identity or state", () => {
    // A new settings column must be registered (or, if it is not a setting,
    // added below with the reason); this keeps the freeze rule checkable.
    const notSettings: Record<string, string[]> = {
      SystemSetting: ["id", ...AUDIT],
      GroupSetting: ["groupPath", ...AUDIT],
      ProjectSetting: ["projectId", ...AUDIT],
      RunPreference: ["id", "scopeKind", "scopeRef", ...AUDIT],
      SkillBinding: ["id", "scopeKind", "scopeRef", ...AUDIT],
      ProfileSetting: ["id", "scopeKind", "scopeRef", ...AUDIT],
      // Which credential, for which agent, at which layer: the binding's identity.
      // suspendedFor records which runners replaced this binding during selection.
      CredentialBinding: ["suspendedFor", "id", "credential", "runnerAgent", "targetKind", "targetRef", "targetLabel", "boundByUserId", "boundAt"],
      // Harvest cursor, schedule, monthly usage and failure state.
      ProfileHarvestState: [
        "projectId", "cursorAt", "cursorIid", "lastTaskId", "lastRunAt", "nextRunAt", "lastManualAt", "monthTokens",
        "monthKey", "consecutiveFailures", "pausedReason", "lastError", "coveredFromAt", ...AUDIT,
      ],
    };
    const registered = new Set(settingsRegistry.all.flatMap((setting) => (setting.storage ?? []).map((column) => `${column.model}.${column.field}`)));
    for (const [model, excluded] of Object.entries(notSettings)) {
      for (const field of modelFields(model)) {
        if (excluded.includes(field)) {
          expect(registered.has(`${model}.${field}`), `${model}.${field} is listed as not a setting but registered`).toBe(false);
        } else {
          expect(registered.has(`${model}.${field}`), `${model}.${field} is neither registered nor listed as not a setting`).toBe(true);
        }
      }
    }
  });

  it.each(settingsRegistry.all.filter((setting) => setting.storage && "value" in setting.default).map((setting) => [setting.key, setting] as const))(
    "%s has the same default as its system (or only) column in schema.prisma",
    (_key, setting) => {
      const column = setting.storage!.find((entry) => entry.model === "SystemSetting") ?? (setting.storage!.length === 1 ? setting.storage![0] : undefined);
      if (!column) return;
      const line = new RegExp(`\\nmodel ${column.model} \\{[\\s\\S]*?\\n  ${column.field}\\s+(\\S+)([^\\n]*)`).exec(schema);
      const schemaDefault = /@default\(("?)([^")]*)\1\)/.exec(line?.[2] ?? "");
      if (!schemaDefault || schemaDefault[2]!.endsWith("(")) return;
      const parsed = schemaDefault[1] ? schemaDefault[2] : JSON.parse(schemaDefault[2]!);
      expect((setting.default as { value: unknown }).value).toEqual(parsed);
    },
  );

  it("keeps the review view deployment switch and the console's system mode as two records, each with its own default", () => {
    // consolidation-plan-2026-11 §4.3 "统一默认值" is a separate decision: record both as they are.
    expect(settingsRegistry.get("reviewView.deploymentEnabled")?.default).toEqual({ value: DEFAULT_REVIEW_VIEW_CONFIG.enabled });
    expect(settingsRegistry.get("reviewView.mode")?.default).toEqual({ value: "default_off" });
    expect(settingsRegistry.get("reviewView.mode")?.cappedBy).toBe("reviewView.deploymentEnabled");
    expect(modelFields("SystemSetting").join(" ")).toContain("reviewViewMode");
    expect(schema).toMatch(/reviewViewMode\s+String\s+@default\("default_off"\)/);
  });

  it("falls back to the deployment's default agent, which defaults to codex", () => {
    expect(settingsRegistry.get("runPreference.defaultAgent")?.default).toEqual({ fromSetting: "runPreference.deploymentDefaultAgent" });
    expect(settingsRegistry.get("runPreference.deploymentDefaultAgent")?.default).toEqual({ value: "codex" });
    expect(read("apps/server/src/default-agent.ts")).toContain('this.deploymentDefault = isAgentName(env) ? env : "codex";');
  });

  it("is assembled only in catalog.ts, and the registry core names no module", () => {
    const core = read("apps/server/src/settings/registry.ts") + read("apps/server/src/settings/types.ts").replace(/export type SettingOwner =[\s\S]*?;\n/, "");
    expect(core).not.toMatch(/review-view|reviewView|profile|entries\//);
  });
});
