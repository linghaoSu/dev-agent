/**
 * Phase 2 2.3-5b: the AX implementation of the platform's AgentInputWriter (ports/task-handler.ts). The Docker side
 * writes into the workspace on this server's disk (agent-input-writer.ts); on AX the workspace is in the task's sandbox,
 * so each call:
 * 1. checks the directory, names, count and total size (ax-agent-inputs.ts), before anything leaves this server;
 * 2. writes the files through the Guest into a private staging directory outside every repository
 *    (`state/.ci-agent/input-staging/<hash>`; the Guest writes them with mode 0600);
 * 3. runs the in-sandbox workspace command's "installInputs" operation, which clears staging left by earlier calls,
 *    checks again, installs them with the Docker side's own writer (no symlink followed, removals first,
 *    `info/exclude`) and removes its staging directory.
 *
 * The snapshot writer serves the review view and comparison. The project platform writer targets a separate task scratch path.
 *
 * Identity. The staging directory and the stage are named by the hash of [preparation, claim, round, call, directory,
 * files, removals]. A finished workspace stage is never run again: uploading an execution id the in-sandbox bridge has started
 * only replays its result (docker/ax-execute.mjs, started.json). So:
 * - `preparation` is the execution id of the workspace preparation that made the repository. It is computed from the
 *   task, the stage and the preparation input (ax-task-workspace.ts), so it changes when the head, the commits or the
 *   source change (a new git init); a task claimed again with the same input gets the same id, the preparation is
 *   replayed and the repository keeps its earlier state — including the inputs installed under the earlier claim.
 * - `claim` is the run owner of this claim (a new `pid:uuid` on every claim, the same throughout it), so a task claimed
 *   again installs its inputs again even when the preparation was replayed.
 * - `round` (AgentInputWriter's, `initial` when absent) names which round of the run writes, for the stage's readability
 *   and so that rounds stay apart even across writers.
 * - `call` counts this writer's calls (one writer per claim). Every call is therefore its own install, so "write A,
 *   write B, write A again" installs A again instead of replaying the first A over B's state. A retry inside one call
 *   (operateTaskAxWorkspace recovering its own execution) keeps the call's identity and recovers it. A crash ends the
 *   claim; the next claim would install again under its own run owner, but it must first pass the preparation
 *   (worker.ts prepareAxSnapshotTask). When the earlier execution (an agent round or an install) had not exited, the
 *   preparation throws, the task is retained for recovery and retried every 30 seconds, and nothing is installed — until
 *   2.3-6b decides how a reclaimed run resumes (docs/design/debt-list.md D-72, and D-63).
 *
 * Its only production caller is the Worker's AX snapshot preparation (worker.ts prepareAxSnapshotTask, 2.3-5c), which is
 * reached only once a snapshot handler declares AX supported (tests/ax-agent-input-writer.test.ts keeps it that way).
 */
import { createHash } from "node:crypto";

import type { ProjectPlatformInputWriter } from "../../../ports/project-platform-input.ts";
import type { AgentInputWriter } from "../../../ports/task-handler.ts";
import { AX_INPUT_STAGING_DIRECTORY, AX_PLATFORM_INPUT_DIRECTORY, assertAxInputSize, assertAxInstallInputs,
  axPlatformInputFile, axPlatformInputWorkspacePath, axPlatformPreparationMatches, type AxInstallInputsOperation, type AxPlatformInputTrigger } from "./ax-agent-inputs.ts";
import { operateTaskAxWorkspace, readClaimedAxWorkspaceTask, recoverAxPlatformInputInstall, type AxTaskWorkspaceContext } from "../../../ax-task-workspace.ts";
import { AX_WORKSPACE_ROOT } from "../../../ax-workspace.ts";
import { isAxReadOnlySnapshotTask } from "../../../ax-workspace-writer.ts";

/**
 * `beforeExecution` (!658 review ③): called before each installation's first remote step (the Guest write, then the
 * workspace operation it runs), so the Worker can refuse it once its shutdown began; it throws to refuse.
 */
export function axAgentInputWriter(context: Omit<AxTaskWorkspaceContext, "stage">, preparation: string, claim: string,
  beforeExecution?: () => void): AgentInputWriter {
  return agentInputWriter(context, preparation, claim, beforeExecution);
}

/** The next preparation slice supplies the confirmed task checkpoint and consumes the fixed input path. */
export function axPlatformAgentInputWriter(context: Omit<AxTaskWorkspaceContext, "stage">,
  preparation: string | undefined, trigger: AxPlatformInputTrigger, beforeExecution?: () => void): ProjectPlatformInputWriter {
  const file = axPlatformInputFile(trigger);
  if (!file) throw new Error("Unknown AX project platform input");
  const workspace = axPlatformInputWorkspacePath(AX_WORKSPACE_ROOT, context.taskId);
  const isolated = { ...context, config: { gitlabUrl: "", gitlabToken: "", defaultBranch: "" } };
  return {
    path: `${workspace}/${AX_PLATFORM_INPUT_DIRECTORY}/${file}`,
    async writeInput(input) {
      const content = `${JSON.stringify(input, null, 2)}\n`;
      assertAxInputSize(Buffer.byteLength(content));
      const digest = createHash("sha256").update(content).digest("hex");
      if (await recoverAxPlatformInputInstall(isolated, trigger, digest, preparation, beforeExecution)) return;
      if (!preparation) throw new Error("AX project inputs require the original task's confirmed preparation");
      const writer = agentInputWriter(isolated, preparation, context.runOwner, beforeExecution, trigger);
      await writer.writeFiles(AX_PLATFORM_INPUT_DIRECTORY, { [file]: content });
    },
  };
}

function agentInputWriter(context: Omit<AxTaskWorkspaceContext, "stage">, preparation: string, claim: string,
  beforeExecution?: () => void, trigger?: AxPlatformInputTrigger): AgentInputWriter {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(preparation)) throw new Error("Invalid AX workspace preparation identity");
  if (!claim) throw new Error("Invalid AX task claim identity");
  let calls = 0;
  return {
    async writeFiles(directory, files, remove = [], round = "initial") {
      const task = trigger === undefined ? await context.store.getTask(context.taskId) : await readClaimedAxWorkspaceTask(context);
      if (!task || (trigger === undefined && !isAxReadOnlySnapshotTask(task))) throw new Error("AX agent inputs are installed only for a read-only snapshot task");
      if (trigger !== undefined && !axPlatformPreparationMatches(task, AX_WORKSPACE_ROOT, trigger, preparation)) {
        throw new Error("AX project inputs require the original task's confirmed preparation and scratch workspace");
      }
      if (!task.workspacePath) throw new Error("An agent task without a workspace has nowhere to write its inputs");
      const entries = Object.entries(files);
      const call = ++calls;
      const stagingIdentity = trigger === undefined ? [preparation, claim, round, call, directory, entries, [...remove]]
        : [task.id, trigger, preparation, entries];
      const id = createHash("sha256").update(JSON.stringify(stagingIdentity)).digest("hex").slice(0, 32);
      const operation: AxInstallInputsOperation = {
        kind: "installInputs", workspacePath: task.workspacePath, directory,
        staging: `${AX_WORKSPACE_ROOT}/${AX_INPUT_STAGING_DIRECTORY}/${id}`, files: entries.map(([name]) => name), remove: [...remove],
        ...(trigger !== undefined ? { platform: { taskId: task.id, trigger, preparation,
          inputSha256: createHash("sha256").update(entries[0]![1]).digest("hex") } } : {}),
      };
      assertAxInstallInputs(operation, AX_WORKSPACE_ROOT);
      assertAxInputSize(entries.reduce((total, [, content]) => total + Buffer.byteLength(content), 0));
      beforeExecution?.();
      for (const [name, content] of entries) {
        await context.guest.writeFile(context.taskRef, `${operation.staging}/${name}`, content, context.signal);
      }
      await operateTaskAxWorkspace({ ...context, stage: `inputs-${id.slice(0, 16)}` }, operation);
    },
  };
}
