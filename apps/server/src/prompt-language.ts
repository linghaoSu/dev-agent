import { PROMPT_LANGUAGES, type PromptLanguageSettings, type Task } from "@ci-agent/shared";
import { groupChain, projectGroupChain } from "./scope-resolution.ts";
import type { PreferenceSettingsStore, ProjectSettingsRecord } from "./store.ts";

export type PromptLanguageStore = Partial<Pick<PreferenceSettingsStore, "getProjectSettings" | "listGroupSettings" | "getSystemSettings">>;
type Project = { id: number; pathWithNamespace: string };
export type PromptLanguageScope = Project | { groupPath: string };

// A new review can copy a previous task's payload. Only the original task owns its choice.
export function taskPromptLanguage({ id, payload }: Pick<Task, "id" | "payload">) {
  const pin = (payload as { taskPromptLanguage?: { taskId: string; value: unknown } } | undefined)?.taskPromptLanguage;
  return pin?.taskId === id ? PROMPT_LANGUAGES.find(value => value === pin.value) : undefined;
}

export async function readPromptLanguageSettings(
  store: PromptLanguageStore,
  scope?: PromptLanguageScope,
  projectSettings?: Pick<ProjectSettingsRecord, "promptLanguage">,
): Promise<PromptLanguageSettings> {
  const project = scope && "id" in scope ? scope : undefined;
  if (project) {
    const promptLanguage = (projectSettings ?? await store.getProjectSettings?.(project.id))?.promptLanguage;
    if (promptLanguage) return { promptLanguage, effective: { value: promptLanguage, source: { layer: "project" } } };
  }
  const paths = !scope ? [] : "id" in scope ? projectGroupChain(scope.pathWithNamespace) : groupChain(scope.groupPath);
  const [groups = [], system] = await Promise.all([
    paths.length ? store.listGroupSettings?.(paths) : [],
    store.getSystemSettings?.(),
  ]);
  const promptLanguage = (project ? undefined : scope ? groups[0] : system)?.promptLanguage ?? null;
  for (const group of groups) {
    if (group.promptLanguage) {
      return { promptLanguage, effective: { value: group.promptLanguage, source: { layer: "group", groupPath: group.groupPath } } };
    }
  }
  return {
    promptLanguage,
    effective: system?.promptLanguage
      ? { value: system.promptLanguage, source: { layer: "system" } }
      : { value: "none", source: { layer: "default" } },
  };
}

export async function resolvePromptLanguage(
  store: PromptLanguageStore,
  project: Project,
  projectSettings?: Pick<ProjectSettingsRecord, "promptLanguage">,
) {
  return (await readPromptLanguageSettings(store, project, projectSettings)).effective;
}
