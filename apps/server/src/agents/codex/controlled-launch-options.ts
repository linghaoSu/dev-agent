import type { BatchExecutionOptions } from "@ci-agent/runner/src/agent-runner.ts";
import { requestedBatchResumeId } from "@ci-agent/runner/src/commands.ts";

type ControlledCodexOptions = Pick<BatchExecutionOptions,
  "codexConfigOverrides" | "continuation" | "executables" | "extraArgs"> & { codexResumeSessionId?: string };

type ControlledCodexLaunch = { reasoningEffort: "low" | "medium" | "high" | "xhigh" | undefined };

export function resolveControlledCodexLaunch(
  options: ControlledCodexOptions,
  runtime: { model: string; executable: string },
): ControlledCodexLaunch | undefined {
  // The controlled runtime already binds its model and executable. Accept
  // the matching model override and at most one supported effort override.
  const [effortOverride, conflictingOverride] = (options.codexConfigOverrides ?? [])
    .filter(value => value !== `model=${runtime.model}`);
  const reasoningEffort = /^model_reasoning_effort=(low|medium|high|xhigh)$/.exec(effortOverride ?? "")?.[1] as
    ControlledCodexLaunch["reasoningEffort"];
  if (requestedBatchResumeId(options) || conflictingOverride !== undefined ||
    (effortOverride !== undefined && reasoningEffort === undefined) || options.extraArgs?.length ||
    (options.executables?.codex && options.executables.codex !== runtime.executable)) {
    return undefined;
  }
  return { reasoningEffort };
}
