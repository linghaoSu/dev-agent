import { readFile } from "node:fs/promises";
import path from "node:path";

import type { AgentName } from "@ci-agent/shared";

import { isAgentName } from "./default-agent.ts";
import { serializeFileWrites, writeJsonFileAtomic } from "./file-write-queue.ts";
import { ProviderAuthError } from "./provider-auth.ts";

/**
 * Console-chosen default model per agent.
 *
 * Each CLI has its own notion of "the model" and its own flag for it (Codex
 * `-c model=…`, Claude Code `--model`, opencode `--model provider/model`).
 * Nothing here validates the id against a catalog — the CLI does that at
 * launch and the task surfaces the error — so the console stores exactly what
 * the operator typed. An unset agent means "the CLI's own default".
 *
 * Persisted in `providerAuthDir/models.json`, same lifetime as the provider
 * selection: survives restarts, applies to the next launch, never rewrites the
 * mounted config dirs. A copilot-routed launch takes its MODEL from the
 * copilot mapping instead, but still honours the effort chosen here — reasoning
 * effort is a CLI flag, not an upstream catalog id.
 */

const MODELS_FILE = "models.json";

/**
 * One agent's stored choice. Kept as an object because effort was added after
 * model: files written by older builds hold a bare string, and rewriting them
 * on read would turn a GET into a disk write.
 */
export interface AgentModelChoice {
  model?: string;
  /** Reasoning-effort knob, per-CLI vocabulary — see `AGENT_EFFORT_OPTIONS`. */
  effort?: string;
}

export type ModelSelection = Partial<Record<AgentName, AgentModelChoice>>;

const MAX_MODEL_ID_LENGTH = 128;

/**
 * Allowed effort values per CLI. claude/codex publish fixed enums, so a typo is
 * worth a 400 rather than a container that dies at launch. opencode's `--variant`
 * is per-MODEL (each catalog entry declares its own variants), so there is no
 * enum to check against here — only a shape check. Cursor has no effort flag.
 */
export const AGENT_EFFORT_OPTIONS: Record<AgentName, readonly string[]> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh"],
  opencode: [],
  cursor: [],
};

const MAX_EFFORT_LENGTH = 32;

function normalizeChoice(value: unknown): AgentModelChoice | undefined {
  // Legacy shape: the whole value was the model id.
  if (typeof value === "string") {
    return value.trim() ? { model: value.trim() } : undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { model, effort } = value as Record<string, unknown>;
  const choice: AgentModelChoice = {};
  if (typeof model === "string" && model.trim()) choice.model = model.trim();
  if (typeof effort === "string" && effort.trim()) choice.effort = effort.trim();
  return Object.keys(choice).length > 0 ? choice : undefined;
}

export async function getModelSelection(input: { providerAuthDir?: string }): Promise<ModelSelection> {
  if (!input.providerAuthDir) return {};
  let raw: string;
  try {
    raw = await readFile(path.join(input.providerAuthDir, MODELS_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ProviderAuthError(
      503,
      `Model selection is unreadable (${(error as NodeJS.ErrnoException).code ?? "unknown"}): ${MODELS_FILE}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProviderAuthError(503, `Model selection file is corrupt: ${MODELS_FILE}`);
  }
  const selection: ModelSelection = {};
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [agent, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isAgentName(agent)) continue;
      const choice = normalizeChoice(value);
      if (choice) selection[agent] = choice;
    }
  }
  return selection;
}

function assertModelId(value: string): void {
  if (value.length > MAX_MODEL_ID_LENGTH || /[\s"'\\]/.test(value) || [...value].some((c) => c.charCodeAt(0) < 0x20)) {
    throw new ProviderAuthError(400, "model must be a single identifier without spaces or quotes");
  }
}

function assertEffort(agent: AgentName, value: string): void {
  if (agent === "cursor") {
    throw new ProviderAuthError(400, "effort is not supported for cursor");
  }
  const options = AGENT_EFFORT_OPTIONS[agent];
  if (options.length > 0) {
    if (!options.includes(value)) {
      throw new ProviderAuthError(400, `effort for ${agent} must be one of: ${options.join(", ")}`);
    }
    return;
  }
  // opencode: the variant name comes from the model's own catalog entry, so
  // only the shape is checkable here.
  if (value.length > MAX_EFFORT_LENGTH || !/^[a-z0-9_-]+$/i.test(value)) {
    throw new ProviderAuthError(400, "effort must be a single identifier");
  }
}

/**
 * Validates one agent's choice with exactly the rules the settings route
 * enforces, so a choice written through any other path (a run-preference row)
 * cannot hold a value `models.json` would have rejected — which would only
 * surface as a container that dies at launch.
 *
 * Throws `ProviderAuthError(400)` because the existing model route maps that
 * to a 400 with the message below; callers that need a different error type
 * translate at their own boundary.
 */
export function assertAgentModelChoice(agent: AgentName, choice: AgentModelChoice): void {
  if (choice.model) assertModelId(choice.model);
  if (choice.effort) assertEffort(agent, choice.effort);
}

/**
 * Applies a partial patch: an ABSENT key leaves that field alone, `null` clears
 * it. Passing `{ model: null, effort: null }` returns the agent to its CLI
 * defaults entirely.
 */
export async function setModelSelection(
  input: { providerAuthDir?: string },
  agent: AgentName,
  patch: { model?: string | null; effort?: string | null },
): Promise<ModelSelection> {
  if (!input.providerAuthDir) {
    throw new ProviderAuthError(503, "Provider credential directory is not configured on this deployment");
  }
  const model = "model" in patch ? (patch.model?.trim() ?? "") : undefined;
  const effort = "effort" in patch ? (patch.effort?.trim() ?? "") : undefined;
  assertAgentModelChoice(agent, {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  });
  const file = path.join(input.providerAuthDir, MODELS_FILE);
  return serializeFileWrites(file, async () => {
    const current = await getModelSelection(input);
    const next: AgentModelChoice = { ...(current[agent] ?? {}) };
    if (model !== undefined) {
      if (model) next.model = model;
      else delete next.model;
    }
    if (effort !== undefined) {
      if (effort) next.effort = effort;
      else delete next.effort;
    }
    if (Object.keys(next).length > 0) current[agent] = next;
    else delete current[agent];
    await writeJsonFileAtomic(file, `${JSON.stringify(current, null, 2)}\n`);
    return current;
  });
}

/**
 * Replaces the whole file in ONE atomic write. The per-agent
 * `setModelSelection` writes once per agent, so a caller replacing every agent
 * at once would leave the file half-updated if the second write failed — and
 * the row it writes afterwards would then disagree with the file a launch
 * reads. Every choice is validated before anything touches the disk.
 */
export async function replaceModelSelection(
  input: { providerAuthDir?: string },
  selection: ModelSelection,
): Promise<ModelSelection> {
  if (!input.providerAuthDir) {
    throw new ProviderAuthError(503, "Provider credential directory is not configured on this deployment");
  }
  const next: ModelSelection = {};
  for (const [agent, choice] of Object.entries(selection) as [AgentName, AgentModelChoice | undefined][]) {
    const normalized = normalizeChoice(choice);
    if (!normalized) continue;
    assertAgentModelChoice(agent, normalized);
    next[agent] = normalized;
  }
  const file = path.join(input.providerAuthDir, MODELS_FILE);
  return serializeFileWrites(file, async () => {
    await writeJsonFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
}

/**
 * What a launch must carry to make `agent` use this choice. Returns nothing
 * when neither field is set so the CLI defaults apply untouched.
 *
 * `effort` is emitted even for a copilot-routed launch (the caller passes only
 * the effort then): it is a local CLI knob, not part of the upstream catalog id.
 */
export function modelInjection(agent: AgentName, choice: AgentModelChoice | undefined): {
  args: string[];
  codexConfigOverrides: string[];
} {
  const args: string[] = [];
  const codexConfigOverrides: string[] = [];
  if (!choice) return { args, codexConfigOverrides };
  if (agent === "codex") {
    if (choice.model) codexConfigOverrides.push(`model=${choice.model}`);
    if (choice.effort) codexConfigOverrides.push(`model_reasoning_effort=${choice.effort}`);
    return { args, codexConfigOverrides };
  }
  if (choice.model) args.push("--model", choice.model);
  if (choice.effort && agent !== "cursor") args.push(agent === "opencode" ? "--variant" : "--effort", choice.effort);
  return { args, codexConfigOverrides };
}
