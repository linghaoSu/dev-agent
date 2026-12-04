/** Input filenames shared by the profile handlers, prompts, and platform writer. */
export const PROFILE_HARVEST_INPUT_FILE = "harvest-input.json";
export const CHANGE_NOTICE_INPUT_FILE = "change-notice-input.json";

/** Task-owned scratch input prepared by the runtime for a project agent. */
export interface ProjectPlatformInputWriter {
  path: string;
  writeInput(input: object): Promise<void>;
}
