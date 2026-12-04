import { DEFAULT_WORKSPACE_CONTAINER_PATH } from "../workspace-container-path.ts";

/** Input filenames shared by the profile handlers, prompts, and platform writer. */
export const PROFILE_HARVEST_INPUT_FILE = "harvest-input.json";
export const CHANGE_NOTICE_INPUT_FILE = "change-notice-input.json";

export type ProjectPlatformInputFile = typeof PROFILE_HARVEST_INPUT_FILE | typeof CHANGE_NOTICE_INPUT_FILE;

export function dockerProjectPlatformInputPath(file: ProjectPlatformInputFile): string {
  return `${DEFAULT_WORKSPACE_CONTAINER_PATH}/${file}`;
}

/** Task-owned scratch input prepared by the runtime for a project agent. */
export interface ProjectPlatformInputWriter {
  /** The path inside the agent process, not on the host. */
  path: string;
  writeInput(input: object): Promise<void>;
}
