import { z } from "zod";
import type { ReviewViewScopeMode } from "@ci-agent/shared";
import { projectGroupChain, resolveReviewView } from "./scope-resolution.ts";
import type { PreferenceSettingsStore } from "./store.ts";

const words = z.array(z.string().trim().min(1).max(128)).max(32).transform(items => [...new Set(items)]);
export const visualRules = z.object({
  all: z.boolean(), promptKeywords: words, mrKeywords: words, mrLabels: words, issueLabels: words,
}).strict();
export type VisualRules = z.infer<typeof visualRules>;
export const visualPatch = z.object({ mode: z.boolean().nullable(), rules: visualRules.nullish() }).strict()
  .refine(value => value.mode !== null || value.rules == null);

export function matchVisualVerification(rules: VisualRules, input: {
  isMergeRequest: boolean; prompt?: string; mrTitle?: string; mrDescription?: string; mrLabels?: string[]; issueLabels?: string[];
}): keyof VisualRules | undefined {
  if (input.isMergeRequest && rules.all) return "all";
  const contains = (text: string | undefined, terms: string[]) => {
    const lower = text?.toLowerCase();
    return terms.some(term => lower?.includes(term.toLowerCase()));
  };
  if (contains(input.prompt, rules.promptKeywords)) return "promptKeywords";
  if (input.isMergeRequest && (contains(input.mrTitle, rules.mrKeywords) || contains(input.mrDescription, rules.mrKeywords))) return "mrKeywords";
  for (const kind of ["mrLabels", "issueLabels"] as const) {
    if (kind === "mrLabels" && !input.isMergeRequest) continue;
    const labels = new Set(input[kind]?.map(label => label.toLowerCase()));
    if (rules[kind].some(label => labels.has(label.toLowerCase()))) return kind;
  }
}

type Layer = { reviewVisualVerification: boolean | null; reviewVisualRules?: VisualRules | null };
export function resolvedRules(system: Layer, groups: Layer[], project?: Layer): VisualRules {
  const source = project && project.reviewVisualVerification !== null ? project
    : groups.find(group => group.reviewVisualVerification !== null) ?? system;
  return source.reviewVisualRules ?? { all: false, promptKeywords: [], mrKeywords: [], mrLabels: [], issueLabels: [] };
}

type Store = Pick<PreferenceSettingsStore, "getSystemSettings" | "getProjectSettings" | "listGroupSettings">;
type Group = { groupPath: string; reviewVisualVerification: boolean | null };
type Project = { projectId: number; reviewVisualVerification: boolean | null };

const mode = (value: boolean | null): ReviewViewScopeMode => value === null ? "inherit" : value ? "on" : "off";

export function visualDecision(system: boolean, groups: Group[], project?: Project) {
  return resolveReviewView({
    deploymentEnabled: true,
    systemMode: system ? "default_on" : "default_off",
    groups: groups.map(group => ({ groupPath: group.groupPath, mode: mode(group.reviewVisualVerification) })),
    ...(project && { project: { projectId: project.projectId, mode: mode(project.reviewVisualVerification) } }),
  });
}

export async function decideReviewVisualVerification(store: Store, project: { id: number; pathWithNamespace: string }) {
  const [system, own, groups] = await Promise.all([
    store.getSystemSettings(), store.getProjectSettings(project.id),
    store.listGroupSettings(projectGroupChain(project.pathWithNamespace)),
  ]);
  return { ...visualDecision(system.reviewVisualVerification, groups, own), rules: resolvedRules(system, groups, own) };
}
