import { readFile, rm } from "node:fs/promises";
import path from "node:path";

import { isCodingAgentAddon, type AgentName } from "@ci-agent/shared";

import type { AppConfig } from "./config.ts";
import { serializeFileWrites, writeJsonFileAtomic } from "./file-write-queue.ts";

/**
 * Console-switchable default agent.
 *
 * `DEFAULT_AGENT` used to be read once at startup, so changing which runner
 * new webhook tasks land on meant a redeploy. This keeps the same
 * `config.defaultAgent` read surface — every caller that picks an agent for a
 * task still reads that field — but backs it with a selection the settings
 * page can update and that survives restarts via a JSON file next to the
 * provider selection (`providerAuthDir`).
 *
 * Precedence: a console selection (the file) wins over the `DEFAULT_AGENT`
 * environment value, which acts as the deployment baseline. The deploy script
 * and Compose always inject `DEFAULT_AGENT` (defaulting to `codex`), so "env
 * wins" would leave the console permanently read-only; instead the console
 * shows both values and offers a reset back to the baseline.
 */

const SELECTION_FILE = "default-agent.json";

export const AGENT_NAMES: readonly AgentName[] = ["codex", "claude", "opencode"];

export function isAgentName(value: unknown): value is AgentName {
  return isCodingAgentAddon(value) || (typeof value === "string" && (AGENT_NAMES as readonly string[]).includes(value));
}

export interface DefaultAgentState {
  /** The agent new tasks are created with right now. */
  agent: AgentName;
  /** `console` when a persisted selection overrides the deployment baseline. */
  source: "deployment" | "console";
  /** What `DEFAULT_AGENT` (or its `codex` fallback) resolved to at startup. */
  deploymentDefault: AgentName;
  /** False when no `providerAuthDir` exists to persist a selection into. */
  writable: boolean;
}

export class DefaultAgentSelection {
  private readonly deploymentDefault: AgentName;
  private selected: AgentName | undefined;

  constructor(
    private readonly options: {
      /** `DEFAULT_AGENT` from the environment; unset or invalid falls back to codex. */
      envValue?: string;
      providerAuthDir?: string;
    },
  ) {
    const env = options.envValue?.trim();
    this.deploymentDefault = isAgentName(env) ? env : "codex";
  }

  get current(): AgentName {
    return this.selected ?? this.deploymentDefault;
  }

  snapshot(): DefaultAgentState {
    return {
      agent: this.current,
      source: this.selected ? "console" : "deployment",
      deploymentDefault: this.deploymentDefault,
      writable: Boolean(this.options.providerAuthDir),
    };
  }

  /**
   * Loads the persisted console selection. Called once at startup so the
   * synchronous `current` getter never awaits. An unreadable or corrupt file
   * fails startup loudly: silently running on the baseline would be a source
   * switch the operator did not ask for.
   */
  async load(): Promise<DefaultAgentState> {
    if (!this.options.providerAuthDir) {
      return this.snapshot();
    }
    let raw: string;
    try {
      raw = await readFile(this.file(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`Default agent selection is unreadable: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
      }
      return this.snapshot();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Default agent selection file is corrupt: ${SELECTION_FILE}`);
    }
    const agent = (parsed as { agent?: unknown } | null)?.agent;
    if (!isAgentName(agent)) {
      throw new Error(`Default agent selection file names an unknown agent: ${SELECTION_FILE}`);
    }
    this.selected = agent;
    return this.snapshot();
  }

  /**
   * Takes over the selection from the system-scoped run preference row without
   * touching `default-agent.json`: the row is the newer home for the same
   * choice, and rewriting the file here would make a read path write to disk
   * on every boot.
   */
  adoptSystemRow(agent: AgentName): DefaultAgentState {
    this.selected = agent;
    return this.snapshot();
  }

  async set(agent: AgentName): Promise<DefaultAgentState> {
    const file = this.requireFile();
    await serializeFileWrites(file, async () => {
      await writeJsonFileAtomic(file, `${JSON.stringify({ agent }, null, 2)}\n`);
      this.selected = agent;
    });
    return this.snapshot();
  }

  /** Drops the console selection so the deployment baseline applies again. */
  async reset(): Promise<DefaultAgentState> {
    const file = this.requireFile();
    await serializeFileWrites(file, async () => {
      await rm(file, { force: true });
      this.selected = undefined;
    });
    return this.snapshot();
  }

  private requireFile(): string {
    if (!this.options.providerAuthDir) {
      throw new DefaultAgentSelectionError(503, "Default agent selection cannot be persisted: provider directory is not configured");
    }
    return this.file();
  }

  private file(): string {
    return path.join(this.options.providerAuthDir!, SELECTION_FILE);
  }
}

export class DefaultAgentSelectionError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = "DefaultAgentSelectionError";
  }
}

/**
 * Rebinds `config.defaultAgent` to the live selection. Every existing reader
 * keeps working; only the value's origin changes. The property stays
 * enumerable so `{ ...config }` still carries a concrete agent.
 */
export function bindDefaultAgent(config: AppConfig, selection: DefaultAgentSelection): AppConfig {
  Object.defineProperty(config, "defaultAgent", {
    get: () => selection.current,
    enumerable: true,
    configurable: true,
  });
  return config;
}
