import type { ReviewViewScopeMode } from "@ci-agent/shared";
import { projectGroupChain, resolveReviewView } from "./scope-resolution.ts";
import type { PreferenceSettingsStore } from "./store.ts";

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
  return visualDecision(system.reviewVisualVerification, groups, own);
}
