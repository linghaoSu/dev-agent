import type { IssueRef, Task } from "@ci-agent/shared";
import type { GitIdentity } from "../actor-identity.ts";
import type { PreparedWorkspace } from "../workspace.ts";

export interface IssueWorkspacePreparationInput {
  task: Task & { issue: IssueRef };
  runOwner: string;
  identity: GitIdentity;
}

export interface IssueWorkspacePreparation<Input extends IssueWorkspacePreparationInput = IssueWorkspacePreparationInput> {
  /** Resolve after confirmed checkout. Preserve the backend's refusal or recoverable execution error. */
  prepareIssueWorkspace(input: Input): Promise<PreparedWorkspace>;
}
