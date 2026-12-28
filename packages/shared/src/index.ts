export * from "./agent-transcript.ts";
export * from "./ansi.ts";
export * from "./command-intent.ts";
export * from "./fix-preview.ts";
export * from "./commands.ts";
export * from "./review-model-failure.ts";
export * from "./review-payload.ts";
export * from "./review-screenshots.ts";
export * from "./review-view.ts";
export * from "./review-question-citations.ts";
export * from "./review-view-ignore-rules.ts";
export * from "./secret-redaction.ts";
export * from "./skill-content.ts";
export * from "./task-filter.ts";
export * from "./terminal-logs.ts";
export * from "./task-groups.ts";
export * from "./types.ts";
export * from "./yaml-equal.ts";
export * from "./prompt-layers.ts";
export * from "./path-glob.ts";
export * from "./project-profile.ts";
export * from "./project-dependency.ts";
export * from "./dependency-go-refs.ts";
export * from "./substrate-review-index.ts";


import type { AgentName } from "./types.ts";

export type CredentialDistributionMode = "priority" | "weighted_quota" | "highest_quota";
export type CredentialDistributionMap = Partial<Record<AgentName, CredentialDistributionMode>>;

export interface CredentialQuota {
  source: "codex" | "copilot" | "api";
  observedAt: number;
  /** Codex account plan type (e.g. "plus", "prolite", "pro", "promax", "team", "enterprise"). */
  planType?: string;
  /** Copilot monthly premium interaction entitlement (e.g. 50, 300, 1000, 1500). */
  entitlement?: number;
  windows: Array<{
    unit: "percent" | "requests" | "tokens";
    remaining: number;
    limit?: number;
    minutes?: number;
    resetsAt?: number;
  }>;
}
