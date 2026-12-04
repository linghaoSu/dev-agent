// Run manifest: tracks every GitLab object an e2e scenario creates so a
// failed or completed run can be cleaned up deterministically, and so
// cleanup never touches anything outside the sandbox project.
import { randomUUID } from "node:crypto";
import type { GitLabE2eClient } from "./gitlab.ts";

export interface RunManifest {
  runId: string;
  projectId: number;
  branches: string[];
  mrIids: number[];
  issueIids: number[];
}

export function createManifest(projectId: number): RunManifest {
  return {
    runId: randomUUID(),
    projectId,
    branches: [],
    mrIids: [],
    issueIids: [],
  };
}

export function trackBranch(manifest: RunManifest, branchName: string): void {
  if (!manifest.branches.includes(branchName)) {
    manifest.branches.push(branchName);
  }
}

export function trackMr(manifest: RunManifest, mrIid: number): void {
  if (!manifest.mrIids.includes(mrIid)) {
    manifest.mrIids.push(mrIid);
  }
}

export function trackIssue(manifest: RunManifest, issueIid: number): void {
  if (!manifest.issueIids.includes(issueIid)) {
    manifest.issueIids.push(issueIid);
  }
}

export interface CleanupResult {
  ok: boolean;
  errors: string[];
}

/**
 * Cleans up everything a manifest tracked, in dependency order (close MRs
 * before deleting their source branches, then close issues). Every step is
 * best-effort: failures are collected rather than thrown so cleanup always
 * runs to completion, but the aggregate result reports whether anything
 * failed so callers/CI can surface it.
 *
 * The configured sandbox path and manifest project are checked before cleanup.
 */
export async function cleanup(
  manifest: RunManifest,
  client: GitLabE2eClient,
): Promise<CleanupResult> {
  await client.assertSandbox(manifest.projectId);

  const errors: string[] = [];

  for (const mrIid of manifest.mrIids) {
    try {
      await client.closeMr(mrIid);
    } catch (error) {
      errors.push(`closeMr(${mrIid}): ${errorMessage(error)}`);
    }
  }

  for (const branchName of manifest.branches) {
    try {
      await client.deleteBranch(branchName);
    } catch (error) {
      errors.push(`deleteBranch(${branchName}): ${errorMessage(error)}`);
    }
  }

  for (const issueIid of manifest.issueIids) {
    try {
      await client.closeIssue(issueIid);
    } catch (error) {
      errors.push(`closeIssue(${issueIid}): ${errorMessage(error)}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
