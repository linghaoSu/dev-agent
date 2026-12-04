// Deployment settings of the registry (consolidation-plan-2026-11 §4.2) against
// what loadConfig() really does and what the operations page documents.
import { readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { describe, expect, it } from "vitest";

import { DEPRECATED_REVIEW_VIEW_ENV, loadConfig } from "../apps/server/src/config.ts";
import { settingsRegistry } from "../apps/server/src/settings/catalog.ts";
import type { SettingDefinition, SettingJsonValue } from "../apps/server/src/settings/types.ts";

const deploymentSettings = settingsRegistry.all.filter((setting) => setting.env);

/** A setting's default with `fromSetting` followed; null when it has none. */
function resolvedDefault(setting: SettingDefinition): SettingJsonValue {
  if ("value" in setting.default) return setting.default.value;
  const base = resolvedDefault(settingsRegistry.get(setting.default.fromSetting)!);
  if (base === null || setting.default.suffix === undefined) return base;
  return `${String(base)}${setting.default.suffix}`;
}

/** How a deployment would write the value: lists and objects as JSON. */
function asEnvValue(value: Exclude<SettingJsonValue, null>): string {
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/**
 * Variables whose registered default is not compared, each with the reason.
 * Their effective default is applied where the value is used, so setting the
 * variable to it changes the config object without changing behaviour.
 */
const DEFAULT_NOT_COMPARED: Record<string, string> = {
  PROFILE_BACKFILL_DEFAULT_BUDGET: "only present when set; profileBackfillLimits() applies the default",
  PROFILE_BACKFILL_MAX_BUDGET: "only present when set; profileBackfillLimits() applies the default",
  PROFILE_BACKFILL_BATCH_GAP_MS: "only present when set; profileBackfillLimits() applies the default",
  INTERACTIVE_LOGIN_TIMEOUT_MS: "only present when set; the interactive login applies the default",
  MR_AUTO_FIX_DECISION_AGENT: "unset falls back to the default agent where the decision runs",
  CODEX_RUNNER_IMAGE: "unset falls back to RUNNER_IMAGE where the image is picked",
  CLAUDE_RUNNER_IMAGE: "unset falls back to RUNNER_IMAGE where the image is picked",
  OPENCODE_RUNNER_IMAGE: "unset falls back to RUNNER_IMAGE where the image is picked",
  CURSOR_RUNNER_IMAGE: "unset falls back to RUNNER_IMAGE where the image is picked",
  PLANNOTATOR_SHARE: "read outside loadConfig (plan-artifacts.ts)",
  PROVIDER_PROXY_BASE_URL: "read outside loadConfig (provider-config.ts)",
};

/**
 * Two baselines: an empty environment, and one that turns on the AX backend
 * and controlled tasks, so the variables loadConfig() reads only there are
 * compared too. A variable the baseline itself sets is not compared on it.
 */
const BASELINES: Record<string, NodeJS.ProcessEnv> = {
  empty: {},
  ax: {
    RUNNER_BACKEND: "ax",
    DATABASE_URL: "postgresql://registry-test/db",
    AX_ADDRESS: "ax.test:443",
    AX_GUEST_ADDRESS: "ax-guest.test:443",
    AX_ATESPACE: "registry-test",
    AX_RUNNER_IMAGE: "runner.test/image:tag",
    AX_GUEST_UNAUTHENTICATED: "isolated-network",
    TASK_CONTROL_ENABLED: "true",
    TASK_CONTROL_CODEX_MODEL: "registry-test-model",
    AX_SUBSTRATE_ADDRESS: "substrate.test:7443",
  },
};

describe("registered defaults", () => {
  it.each(Object.keys(BASELINES))("setting a variable to its registered default leaves loadConfig() unchanged (%s baseline)", (baseline) => {
    const base = BASELINES[baseline]!;
    const unset = loadConfig(base);
    const drift = deploymentSettings
      .filter((setting) => !(setting.env!.name in DEFAULT_NOT_COMPARED) && !(setting.env!.name in base))
      .flatMap((setting) => {
        const value = resolvedDefault(setting);
        if (value === null) return [];
        const name = setting.env!.name;
        return isDeepStrictEqual(loadConfig({ ...base, [name]: asEnvValue(value) }), unset) ? [] : [`${name}=${asEnvValue(value)}`];
      });
    expect(drift, "the registered default differs from what config.ts falls back to").toEqual([]);
  });

  it("lists only registered variables with a default as not compared", () => {
    const stale = Object.keys(DEFAULT_NOT_COMPARED).filter((name) => {
      const setting = settingsRegistry.byEnv(name);
      return !setting || resolvedDefault(setting) === null;
    });
    expect(stale).toEqual([]);
  });
});

/** The operations page and its English translation. */
const PAGES = ["docs/operations/environment-variables.md", "docs/en/operations/environment-variables.md"];

/** Variable names in the first column of the tables under "## Environment Variables". */
function documentedVariables(file: string): Set<string> {
  const page = readFileSync(path.join(process.cwd(), file), "utf8");
  const start = page.indexOf("\n## Environment Variables");
  const end = page.indexOf("\n## ", start + 1);
  expect(start, "section moved; update this test").toBeGreaterThan(-1);
  const names = new Set<string>();
  for (const line of page.slice(start, end).split("\n")) {
    if (!line.startsWith("| `")) continue;
    for (const match of line.split("|")[1]!.matchAll(/`([A-Z][A-Z0-9_]+)`/g)) names.add(match[1]!);
  }
  return names;
}

describe.each(PAGES)("%s", (file) => {
  it("documents every registered variable in a table", () => {
    const documented = documentedVariables(file);
    const missing = deploymentSettings.map((setting) => setting.env!.name).filter((name) => !documented.has(name));
    expect(missing, `add a row to ${file}`).toEqual([]);
  });

  it("documents no variable the registry does not know", () => {
    const deprecated = new Set<string>(DEPRECATED_REVIEW_VIEW_ENV);
    const unknown = [...documentedVariables(file)].filter((name) => !settingsRegistry.byEnv(name) && !deprecated.has(name));
    expect(unknown, "register it, or drop the row").toEqual([]);
  });
});
