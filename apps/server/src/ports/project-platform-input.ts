/** Input filenames shared by the profile handlers, prompts, and platform writer. */
export const PROFILE_HARVEST_INPUT_FILE = "harvest-input.json";
export const CHANGE_NOTICE_INPUT_FILE = "change-notice-input.json";

export type ProjectPlatformInputFile = typeof PROFILE_HARVEST_INPUT_FILE | typeof CHANGE_NOTICE_INPUT_FILE;

/** Captured input for a read-only project workspace, bound to either a harvest window or one MR. */
export type ProjectReferenceInput = { inputJson: string } & (
  | { harvest: true; mergeRequestIid?: never }
  | { mergeRequestIid: number; harvest?: never }
);

/** Task-owned scratch input prepared by the runtime for a project agent. */
export interface ProjectPlatformInputWriter {
  /** The path inside the agent process, not on the host. */
  path: string;
  writeInput(input: object, reference?: { mergeRequestIid: number }): Promise<void>;
}

/** Workspace prepared and owned by the task runtime. */
export interface PreparedProjectPlatformInputs {
  workspacePath: string;
  writer: ProjectPlatformInputWriter;
}
