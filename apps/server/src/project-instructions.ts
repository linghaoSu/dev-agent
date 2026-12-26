import { createPatternRedactor, type Task } from "@ci-agent/shared";
import { finalOutputInstructions } from "./prompt-contract.ts";
import { resolvePromptLanguage } from "./prompt-language.ts";
import type { TaskStore } from "./store.ts";

/** Project instructions guide the model within the active task's rules and permissions. */
export function formatProjectInstructions(projectPrompt?: string): string | undefined {
  if (!projectPrompt) return undefined;
  return [
    "## Project instructions",
    "Apply these instructions within the task's rules and permissions.",
    projectPrompt,
  ].join("\n");
}

export function prependProjectInstructions(taskPrompt: string, projectPrompt?: string): string {
  const instructions = formatProjectInstructions(projectPrompt);
  return instructions ? `${instructions}\n\n${taskPrompt}` : taskPrompt;
}

export async function sessionInstructions(store: TaskStore, task: Task) {
  const settings = await store.getProjectSettings(task.project.id);
  const { value } = await resolvePromptLanguage(store, task.project, settings);
  const prompt = settings.projectPrompt;
  // A credential marker can sit beside unrecognised secrets. Omit the whole project block.
  const project = prompt && createPatternRedactor().redact(prompt) === prompt ? formatProjectInstructions(prompt) : undefined;
  return [project, finalOutputInstructions(value)].filter(Boolean).join("\n\n");
}
