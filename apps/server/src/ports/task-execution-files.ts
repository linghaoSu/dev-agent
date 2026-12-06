import type { SkillSnapshot } from "@ci-agent/shared";

export interface PrepareTaskFilesInput {
  taskId: string;
  stage: string;
  skills: SkillSnapshot[];
  capabilities?: { hostFile: string };
}

export interface PreparedTaskFiles {
  skills: SkillSnapshot[];
  env: Record<string, string>;
  privateFiles: Array<{ path: string; content: Buffer | string; executable?: boolean }>;
}

export interface TaskExecutionFilePreparation {
  prepareTaskFiles(input: PrepareTaskFilesInput): Promise<PreparedTaskFiles>;
}
