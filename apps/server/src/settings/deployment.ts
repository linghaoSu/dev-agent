import type { SettingCleanup, SettingDefault, SettingDefinition, SettingK8sPlacement, SettingOwner, SettingVisibility } from "./types.ts";

/**
 * Shorthand for a deployment setting (an environment variable read once at
 * startup). A secret goes to a k8s Secret unless told otherwise, anything else
 * to a ConfigMap; deployment settings never appear in the console's settings
 * pages, so visibility defaults to internal. The variable is a deployment
 * kind unless `productBehavior` says otherwise (see SettingEnvKind).
 */
export function deploymentSetting(input: {
  key: string;
  owner: SettingOwner;
  env: string;
  default: SettingDefault;
  effect: string;
  secret?: boolean;
  k8s?: SettingK8sPlacement;
  visibility?: SettingVisibility;
  cleanup?: SettingCleanup;
  productBehavior?: true;
}): SettingDefinition {
  return {
    key: input.key,
    owner: input.owner,
    layer: "deployment",
    scopes: [],
    default: input.default,
    visibility: input.visibility ?? "internal",
    effect: `${input.effect} 重启服务后生效。`,
    env: {
      name: input.env,
      ...(input.secret ? { secret: true } : {}),
      k8s: input.k8s ?? (input.secret ? "secret" : "configMap"),
      kind: input.productBehavior ? "productBehavior" : "deployment",
    },
    ...(input.cleanup ? { cleanup: input.cleanup } : {}),
  };
}

/** No value unless the deployment sets one. */
export const UNSET: SettingDefault = { value: null };
