import type { IssueRef, MergeRequestRef, Task } from "@ci-agent/shared";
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

export interface MergeRequestWorkspacePreparationInput {
  task: Task & { mergeRequest: MergeRequestRef };
  runOwner: string;
  identity: GitIdentity;
}

export interface MergeRequestWorkspacePreparation<Input extends MergeRequestWorkspacePreparationInput = MergeRequestWorkspacePreparationInput> {
  /** Resolve after confirmed checkout. Preserve the backend's refusal or recoverable execution error. */
  prepareMergeRequestWorkspace(input: Input): Promise<PreparedWorkspace>;
}
