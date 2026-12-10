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
