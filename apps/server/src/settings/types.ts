/**
 * Settings registry (consolidation-plan-2026-11 §4.2): one declarative record
 * per setting. The kernel validates and serves these records without knowing
 * any module by name; each module hands over its own `SettingDefinition[]`
 * (the settings half of the "settings and retention" port,
 * consolidation-plan-2026-11 §2.3), and only `catalog.ts` puts them together.
 *
 * The registry is a constant in code: no table, no migration, no environment
 * variable. It describes where each value lives and how it resolves. At run
 * time only GET /api/projects/:projectId/settings/effective
 * (apps/server/src/http/settings-effective.ts) reads it: to pick the settings to
 * list, and the storage columns and defaults of the project-only settings.
 */

/** The module a setting belongs to (consolidation-plan-2026-11 §2.1). */
export type SettingOwner =
  | "kernel.credential"
  | "kernel.runPreference"
  | "kernel.task"
  | "kernel.workspace"
  | "kernel.gitlab"
  | "kernel.storage"
  | "kernel.runner"
  | "kernel.skills"
  | "kernel.server"
  | "kernel.gateway"
  | "review"
  | "fix"
  | "plan"
  | "session"
  | "reviewView"
  | "profile"
  | "codeIndex"
  | "artifacts"
  | "usage";

/**
 * consolidation-plan-2026-11 §4.1: deployment configuration (environment
 * variables), scoped settings (database, system → group → project) or a file
 * in the repository. Each setting belongs to exactly one.
 */
export type SettingLayer = "deployment" | "scoped" | "repoFile";

export type SettingScope = "system" | "group" | "project";

/** basic: shown by default; advanced: folded; internal: never in the console. */
export type SettingVisibility = "basic" | "advanced" | "internal";

/**
 * How a scoped setting combines its layers (console-redesign-inventory A.8):
 * replace: the nearest layer that sets it wins as a whole;
 * perField: each field of the value comes from its own nearest layer;
 * accumulate: every layer contributes entries, a nearer layer may cancel one;
 * firstUsable: layers are tried nearest first and the first usable value wins.
 */
export type SettingMerge = "replace" | "perField" | "accumulate" | "firstUsable";

/** Where a deployment setting goes under k8s (consolidation-plan-2026-11 §4.5). */
export type SettingK8sPlacement = "configMap" | "secret" | "podSpec";

/**
 * What a deployment setting's environment variable is (consolidation-plan-2026-11
 * §6, user decision of 2026-11-25): `deployment` decides where the service
 * runs, what it connects to and what resources, time and retention it gets;
 * `productBehavior` decides whether, when or how the bot acts on a project,
 * where two projects on one deployment could want different values. Every
 * product-behaviour variable carries a cleanup disposition, and their number
 * only shrinks (tests/settings-registry.test.ts).
 */
export type SettingEnvKind = "deployment" | "productBehavior";

/** The disposition consolidation-plan-2026-11 §4.3 assigns; a to-do marker only. */
export type SettingCleanup = "migrateToScoped" | "migrateToDb" | "internalize" | "delete" | "alias";

export type SettingJsonValue =
  | string
  | number
  | boolean
  | null
  | SettingJsonValue[]
  | { [key: string]: SettingJsonValue };

/**
 * A setting has exactly one default. `value` is a literal; `fromSetting`
 * names another registered setting whose value applies when no layer sets
 * this one (a scoped default agent falls back to the deployment's). With
 * `suffix`, the default is that setting's value followed by the suffix, e.g.
 * a directory under the workspace root.
 */
export type SettingDefault = { value: SettingJsonValue } | { fromSetting: string; suffix?: string };

export interface SettingDefinition {
  /** Unique, dotted lowerCamel segments, e.g. `module.settingName`. */
  key: string;
  owner: SettingOwner;
  layer: SettingLayer;
  /** Scopes the setting can be set at; empty for a deployment setting. */
  scopes: readonly SettingScope[];
  default: SettingDefault;
  visibility: SettingVisibility;
  /** What it changes and when the change takes effect. */
  effect: string;
  /** Scoped settings only. */
  merge?: SettingMerge;
  /** Deployment settings only: the environment variable. */
  env?: { name: string; secret?: boolean; k8s?: SettingK8sPlacement; kind: SettingEnvKind };
  /** Scoped settings only: the table columns holding each layer's value. */
  storage?: ReadonlyArray<{ model: string; field: string }>;
  /** A deployment switch that caps this setting (§4.1: the env keeps one master switch as the upper bound). */
  cappedBy?: string;
  cleanup?: SettingCleanup;
}
