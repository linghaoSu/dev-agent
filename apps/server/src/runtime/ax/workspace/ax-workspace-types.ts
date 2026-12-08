/**
 * Request/result shapes of the AX workspace helper (`ax-workspace.mjs`).
 *
 * Moved verbatim out of `ax-workspace.ts` so the controlled runtime can name
 * them before that module lands; `ax-workspace.ts` re-exports them under the
 * same names.
 */
import type { IssueRef, MergeRequestRef, ProjectRef } from "@ci-agent/shared";
import type { AxCommitsSource, AxProjectSource } from "./ax-workspace-commits.ts";
import type { AxInstallInputsOperation } from "./ax-agent-inputs.ts";
import type { GitIdentity } from "../../../actor-identity.ts";
import type { CommitAndPushIssueBranchInput, CommitAndPushIssueBranchResult, PublishVerifiedRebaseInput, WorkspaceProviderConfig } from "../../../workspace.ts";
import type { WorkspaceChangeSummary } from "../../../workspace-changes.ts";
import type { TaskControlAxMrWriteScope } from "../../../task-control.ts";


export interface AxWorkspaceInput {
  config: Omit<WorkspaceProviderConfig, "workspaceRoot">;
  gitTransport?: true;
  project: ProjectRef;
  expectedHeadSha?: string;
  identity?: GitIdentity;
  source: { kind: "mergeRequest"; mergeRequest: MergeRequestRef; generation?: number }
    | { kind: "issue"; issue: IssueRef; ownerId: string }
    // Phase 2 2.3-3: a read-only snapshot task's own repository (ax-workspace-commits.ts).
    | AxCommitsSource
    | AxProjectSource;
}

export type AxWorkspaceOperation =
  | { kind: "changes"; workspacePath: string; preparedHeadSha: string }
  | { kind: "identity"; workspacePath: string; identity?: GitIdentity }
  | { kind: "attribution"; workspacePath: string; range: string }
  | { kind: "controlledMrPostflight"; workspacePath: string; scope: TaskControlAxMrWriteScope }
  | { kind: "rebaseCandidateProof"; workspacePath: string; sourceBranch: string; sourceSha: string; targetSha: string }
  | { kind: "commitIssue"; input: CommitAndPushIssueBranchInput }
  | { kind: "publishVerifiedRebase"; input: PublishVerifiedRebaseInput }
  | { kind: "discardIssue"; workspacePath: string }
  // Phase 2 2.3-5b: an agent's input files, staged then installed (ax-agent-inputs.ts).
  | AxInstallInputsOperation;

export interface AxWorkspaceOperationInput {
  config: AxWorkspaceInput["config"];
  operation: AxWorkspaceOperation;
}

export type AxWorkspaceOperationResult =
  | { kind: "changes"; value: WorkspaceChangeSummary }
  | { kind: "commitIssue"; value: CommitAndPushIssueBranchResult }
  | { kind: "publishVerifiedRebase"; value: { headSha: string; alreadyPublished: boolean } }
  | { kind: "rebaseCandidateProof"; value: { sourceBranch: string; sourceSha: string; targetSha: string; candidateSha: string; candidateTree: string } }
  | { kind: "controlledMrPostflight"; value: { baseSha: string; finalHeadSha: string; sourceProjectId: number; sourceBranch: string; attributionHash: string } }
  | { kind: "identity" | "attribution" | "discardIssue" | "installInputs"; value: null };

/** Local proof of a controlled MR writer's final HEAD (moved from `task-controlled-writer.ts`). */
export type ControlledMrLocalProof = Extract<AxWorkspaceOperationResult, { kind: "controlledMrPostflight" }>["value"];
