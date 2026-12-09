import type { BatchExecutionOptions } from "@ci-agent/runner/src/agent-runner.ts";
import { codexCommandOverrides } from "@ci-agent/runner/src/agents/codex.ts";
import { requestedBatchResumeId } from "@ci-agent/runner/src/commands.ts";
import type { TaskControlLaunch } from "../../task-control.ts";
import { codexChatGptOAuthGatewayOverrides, codexChatGptOAuthModelProvider } from "./gateway-options.ts";

type ControlledCodexOptions = Pick<BatchExecutionOptions,
  "commandConfig" | "continuation" | "executables" | "extraArgs"> & { codexResumeSessionId?: string };

type ControlledCodexLaunch = { reasoningEffort: "low" | "medium" | "high" | "xhigh" | undefined };

export function resolveControlledCodexLaunch(
  options: ControlledCodexOptions,
  runtime: { model: string; executable: string },
  oauthGateway?: { proxyBaseUrl: string; credentialId: string },
): ControlledCodexLaunch | undefined {
  // The controlled runtime already binds its model and executable. Accept
  // the matching model override and at most one supported effort override.
  let overrides = codexCommandOverrides(options) ?? [];
  if (oauthGateway) {
    const route = codexChatGptOAuthGatewayOverrides(oauthGateway.proxyBaseUrl, oauthGateway.credentialId);
    if (!route.every(value => overrides.includes(value))) return undefined;
    overrides = overrides.filter(value => !route.includes(value));
  }
  const [effortOverride, conflictingOverride] = overrides.filter(value => value !== `model=${runtime.model}`);
  const reasoningEffort = /^model_reasoning_effort=(low|medium|high|xhigh)$/.exec(effortOverride ?? "")?.[1] as
    ControlledCodexLaunch["reasoningEffort"];
  if (requestedBatchResumeId(options) || conflictingOverride !== undefined ||
    (effortOverride !== undefined && reasoningEffort === undefined) || options.extraArgs?.length ||
    (options.executables?.codex && options.executables.codex !== runtime.executable)) {
    return undefined;
  }
  return { reasoningEffort };
}

/** A saved launch owns its model and provider even after preferences change. */
export function resolveControlledCodexBinding(input: {
  savedLaunch?: Pick<TaskControlLaunch, "model" | "modelProvider">;
  selectedModel?: string;
  configuredModel?: string;
  oauthGateway?: boolean;
}): { model: string; modelProvider: string } | undefined {
  const model = input.savedLaunch?.model ?? input.selectedModel ?? input.configuredModel;
  if (!model) return undefined;
  return { model, modelProvider: input.savedLaunch?.modelProvider ?? (input.oauthGateway ? codexChatGptOAuthModelProvider : "openai") };
}
