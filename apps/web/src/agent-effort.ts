import type { AgentName } from "./api.ts";

/**
 * Allowed reasoning-effort values per CLI, mirroring the server's
 * `AGENT_EFFORT_OPTIONS`. The web bundle cannot import the server package, so
 * the copy is kept honest by a test that compares the two tables item by item.
 *
 * opencode's list is empty by design: `--variant` is declared per MODEL in the
 * opencode catalog, so there is no fixed enum to offer.
 */
export const WEB_AGENT_EFFORT_OPTIONS: Record<AgentName, readonly string[]> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh"],
  opencode: [],
  cursor: [],
};

/** What the effort column is called per agent; opencode's knob is `--variant`. */
export const AGENT_EFFORT_LABEL: Record<AgentName, string> = {
  claude: "推理强度",
  codex: "推理强度",
  opencode: "variant",
  cursor: "推理强度",
};
