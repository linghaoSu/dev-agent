import { createHash } from "node:crypto";
import type { AxClient } from "@ci-agent/runner/src/ax/client.ts";
import type { AxSubstrateReader } from "@ci-agent/runner/src/ax/substrate-read.ts";
import type { ProjectRef } from "@ci-agent/shared";
import type { TaskQueueStore } from "../../../store.ts";
import { runAxExecution, type WithAxProjectPreparerGuest } from "../execution/checkpoint.ts";
import { ensureTaskAxSandbox } from "../task/sandbox.ts";
import type { AxPlatformInputTrigger } from "./ax-agent-inputs.ts";
import type { PreparedAxProjectReference } from "./ax-project-reference-inputs.ts";
import { verifyAxReferencePreparer } from "./ax-reference-template.ts";
import { readClaimedAxWorkspaceTask, type AxTaskWorkspaceContext } from "./ax-task-workspace.ts";
import { AX_WORKSPACE_ROOT, prepareAxProjectReferenceSeedExecution, readAxProjectReferenceSeedReceipt } from "./ax-workspace.ts";

export type AxProjectReferencePlan = Omit<PreparedAxProjectReference, "source"> & {
  preparerLaunch: { command: readonly string[]; args: readonly string[] };
};

/** Keep the seed receipt on the task when its execution checkpoint moves on to the reader. */
export async function seedPinnedAxProjectReference(input: Omit<AxTaskWorkspaceContext, "taskRef" | "stage"> & {
  store: Pick<TaskQueueStore, "getTask" | "checkpointRunnerExecution" | "updateTaskIfStatusAndRunOwner">;
  client: Pick<AxClient, "getTask" | "ensureTask" | "resumeTask" | "resumePinnedTask" | "waitForReady">;
  substrate: AxSubstrateReader;
  trigger: AxPlatformInputTrigger;
  plan: AxProjectReferencePlan;
  resolveHead: (project: ProjectRef) => Promise<string>;
  withPreparer: WithAxProjectPreparerGuest;
  beforeExecution?: () => void;
}): Promise<PreparedAxProjectReference> {
  const { client, substrate, plan, taskId, runOwner, signal, trigger } = input;
  const { template, reader, preparer, image, reference, output, lockPath, preparerLaunch } = plan;
  const task = await input.store.getTask(taskId);
  if (!task || task.trigger !== trigger || task.mergeRequest || task.issue ||
      task.status !== "RUNNING" || task.runOwner !== runOwner || output.path !== AX_WORKSPACE_ROOT) {
    throw new Error("AX project seed requires its claimed task and configured reference mount");
  }
  const { project } = task;
  signal?.throwIfAborted();
  const headSha = task.headSha ?? await input.resolveHead(project);
  if (!/^[a-f0-9]{40}$/.test(headSha)) throw new Error("AX project seed requires an exact Git commit");
  signal?.throwIfAborted();
  if (!task.headSha && !await input.store.updateTaskIfStatusAndRunOwner(taskId, "RUNNING", runOwner, { headSha })) {
    throw new Error("AX project seed lost the Worker claim before recording the commit");
  }
  const claim = { taskId, runOwner, project: { id: project.id, pathWithNamespace: project.pathWithNamespace }, headSha };
  const taskRef = await ensureTaskAxSandbox({ ...input, atespace: template.atespace, image,
    pinnedTemplate: { name: template.name, uid: template.uid } });
  if (!taskRef.pinnedActorUid) throw new Error("AX project seed sandbox has no pinned Actor");
  const actor = { name: taskRef.name, atespace: taskRef.atespace, uid: taskRef.pinnedActorUid };
  const context = { ...input, taskRef: { name: actor.name, atespace: actor.atespace } };
  const currentClaim = async () => {
    const live = await readClaimedAxWorkspaceTask(context);
    return live.trigger === trigger && live.headSha === headSha && live.project.id === project.id &&
      live.project.pathWithNamespace === project.pathWithNamespace && !live.mergeRequest && !live.issue ? claim : undefined;
  };
  if (!await currentClaim()) throw new Error("AX project seed source or owner changed");
  const attemptKey = JSON.stringify([taskId, project.id, project.pathWithNamespace, headSha, actor.uid, template.uid, image,
    reader, preparer, reference.name, reference.path, output.name, output.path, lockPath, preparerLaunch.command, preparerLaunch.args]);
  const executionId = `seed-${createHash("sha256").update(attemptKey).digest("hex")}`;
  const prepared = (lockSha256: string): PreparedAxProjectReference => ({ template, reader, preparer, image, reference, output,
    lockPath, source: { taskId, project: claim.project, headSha, lockSha256 } });
  const live = await readClaimedAxWorkspaceTask(context);
  const saved = (live.payload as { axProjectReferenceSeed?: { executionId?: string; lockSha256?: string } } | undefined)?.axProjectReferenceSeed;
  if (saved) {
    if (saved.executionId !== executionId || !saved.lockSha256 || !/^[a-f0-9]{64}$/.test(saved.lockSha256)) {
      throw new Error("AX project seed receipt no longer matches the claimed reference");
    }
    return prepared(saved.lockSha256);
  }
  const previous = live.runnerExecution?.execution;
  if (previous && (previous.executionId !== executionId || previous.guestRole !== "project-reference-preparer")) {
    throw new Error("AX project seed cannot replace the saved execution");
  }
  await verifyAxReferencePreparer({ ax: client, substrate, signal, preparerLaunch, readCurrentClaim: currentClaim,
    binding: { claim, actor, template, reader, preparer, image, reference, output } });
  input.beforeExecution?.();
  const checkout = { config: input.config, project, source: { kind: "project" as const, ownerId: taskId },
    expectedHeadSha: headSha, mountPath: reference.path, lockPath };
  const { lockSha256 } = await input.withPreparer(context.taskRef, async guest => {
    if (!await currentClaim()) throw new Error("AX project seed source or owner changed");
    const execution = previous ?? await prepareAxProjectReferenceSeedExecution(guest, context.taskRef, executionId, checkout, signal);
    const exitCode = await runAxExecution({ ...context, guest, execution, ...(previous ? { resumeOnly: true as const } : {}) });
    if (exitCode !== 0) throw new Error(`AX project seed exited with code ${exitCode}`);
    return readAxProjectReferenceSeedReceipt(guest, execution, checkout, signal);
  });
  if (!await currentClaim()) throw new Error("AX project seed source or owner changed");
  const finished = await readClaimedAxWorkspaceTask(context);
  const payload = finished.payload && typeof finished.payload === "object" ? finished.payload : {};
  if (finished.runnerExecution?.execution.executionId !== executionId || finished.runnerExecution.phase !== "exited" ||
      !await input.store.updateTaskIfStatusAndRunOwner(taskId, "RUNNING", runOwner, {
        payload: { ...payload, axProjectReferenceSeed: { executionId, lockSha256 } },
      })) {
    throw new Error("AX project seed lost its claim before recording the reference receipt");
  }
  return prepared(lockSha256);
}
