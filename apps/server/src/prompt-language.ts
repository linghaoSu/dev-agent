import { PROMPT_LANGUAGES, type PromptLanguagePreview, type PromptLanguageSettings, type Task } from "@ci-agent/shared";
import { groupChain, projectGroupChain } from "./scope-resolution.ts";
import type { PreferenceSettingsStore, ProjectSettingsRecord, TaskStore } from "./store.ts";

export type PromptLanguageStore = Partial<Pick<PreferenceSettingsStore, "getProjectSettings" | "listGroupSettings" | "getSystemSettings">>;
type Project = { id: number; pathWithNamespace: string };
export type PromptLanguageScope = Project | { groupPath: string };

// A new review can copy a previous task's payload. Only the original task owns its choice.
export function taskPromptLanguage({ id, payload }: Pick<Task, "id" | "payload">) {
  const pin = (payload as { taskPromptLanguage?: { taskId: string; value: unknown } } | undefined)?.taskPromptLanguage;
  return id && pin?.taskId === id ? PROMPT_LANGUAGES.find(value => value === pin.value) : undefined;
}

type LanguageLayer = Omit<PromptLanguagePreview["layers"][number], "effective">;

async function languageLayers(
  store: PromptLanguageStore,
  scope?: PromptLanguageScope,
  projectSettings?: Pick<ProjectSettingsRecord, "promptLanguage">,
  includeParents = false,
): Promise<LanguageLayer[]> {
  const project = scope && "id" in scope ? scope : undefined;
  const local: LanguageLayer | undefined = project && {
    scope: { layer: "project" },
    promptLanguage: (projectSettings ?? await store.getProjectSettings?.(project.id))?.promptLanguage ?? null,
  };
  if (local?.promptLanguage && !includeParents) return [local];
  const paths = !scope ? [] : "id" in scope ? projectGroupChain(scope.pathWithNamespace) : groupChain(scope.groupPath);
  const [groups = [], system] = await Promise.all([
    paths.length ? store.listGroupSettings?.(paths) : [],
    store.getSystemSettings?.(),
  ]);
  const layers: LanguageLayer[] = [{ scope: { layer: "system" }, promptLanguage: system?.promptLanguage ?? null }];
  for (const group of [...groups].reverse()) {
    layers.push({ scope: { layer: "group", groupPath: group.groupPath }, promptLanguage: group.promptLanguage ?? null });
  }
  if (local) layers.push(local);
  return layers;
}

function resolveLayers(layers: LanguageLayer[]): PromptLanguagePreview["layers"] {
  let effective: PromptLanguageSettings["effective"] = { value: "none", source: { layer: "default" } };
  return layers.map(layer => {
    if (layer.promptLanguage) effective = { value: layer.promptLanguage, source: layer.scope };
    return { ...layer, effective };
  });
}

export async function readPromptLanguageSettings(
  store: PromptLanguageStore,
  scope?: PromptLanguageScope,
  projectSettings?: Pick<ProjectSettingsRecord, "promptLanguage">,
): Promise<PromptLanguageSettings> {
  const { promptLanguage, effective } = resolveLayers(await languageLayers(store, scope, projectSettings)).at(-1)!;
  return { promptLanguage, effective };
}

export async function previewPromptLanguage(
  store: PromptLanguageStore & Pick<TaskStore, "listConnectedProjects" | "listPromptLanguageOverrides">,
  scope: PromptLanguageScope | undefined,
  choice: PromptLanguageSettings["promptLanguage"],
  canCountProjects: boolean,
): Promise<PromptLanguagePreview> {
  const levels = await languageLayers(store, scope, undefined, true);
  const current = resolveLayers(levels).at(-1)!.effective.value;
  levels.at(-1)!.promptLanguage = choice;
  const layers = resolveLayers(levels);
  if (!canCountProjects) return { layers };
  const impact = { changed: 0, unknown: 0 };
  if (current === layers.at(-1)!.effective.value) return { layers, impact };
  if (scope && "id" in scope) {
    impact.changed = (await store.listConnectedProjects([scope.id])).length;
    return { layers, impact };
  }

  // A lower layer with an explicit value shields every project below it,
  // even when that value happens to match the old parent language.
  const [connected, overrides] = await Promise.all([store.listConnectedProjects(), store.listPromptLanguageOverrides()]);
  const projects = new Set(overrides.projectIds);
  const groups = new Set(overrides.groupPaths);
  for (const project of connected) {
    if (projects.has(project.projectId)) continue;
    if (!project.path) {
      impact.unknown++;
      continue;
    }
    const chain = projectGroupChain(project.path);
    const target = scope ? chain.indexOf(scope.groupPath) : chain.length;
    if (target >= 0 && !chain.slice(0, target).some(path => groups.has(path))) impact.changed++;
  }
  return { layers, impact };
}

export async function resolvePromptLanguage(
  store: PromptLanguageStore,
  project: Project,
  projectSettings?: Pick<ProjectSettingsRecord, "promptLanguage">,
) {
  return (await readPromptLanguageSettings(store, project, projectSettings)).effective;
}
