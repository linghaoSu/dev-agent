import path from "node:path";
import type { AxClient } from "@ci-agent/runner/src/ax/client.ts";
import type { AxSubstrateReader } from "@ci-agent/runner/src/ax/substrate-read.ts";
import type { ProjectPlatformInputWriter } from "../../../ports/project-platform-input.ts";
import type { TaskQueueStore } from "../../../store.ts";
import { axRefusal } from "../task/refusal.ts";
import { ensureTaskAxSandbox } from "../task/sandbox.ts";
import { axPlatformAgentInputWriter } from "./ax-agent-input-writer.ts";
import { axPlatformInputExecutionPrefix, axPlatformInputWorkspacePath, type AxPlatformInputTrigger } from "./ax-agent-inputs.ts";
import { verifyAxReferenceTemplate, type AxReferenceClaim, type AxReferenceTemplateBinding } from "./ax-reference-template.ts";
import { prepareTaskAxWorkspace, readClaimedAxWorkspaceTask, type AxTaskWorkspaceContext } from "./ax-task-workspace.ts";
import { AX_PROJECT_REFERENCE_CHECKOUT } from "./ax-workspace-commits.ts";
import { AX_WORKSPACE_ROOT } from "./ax-workspace.ts";

export type PreparedAxProjectReference = Omit<AxReferenceTemplateBinding, "claim" | "actor"> & {
  source: Pick<AxReferenceClaim, "taskId" | "project" | "headSha" | "lockSha256">;
  lockPath: string;
};

/** Prepare a verified project reference and input writer before handing control to the module. */
export async function preparePinnedAxProjectInputs(input: Omit<AxTaskWorkspaceContext, "taskRef" | "stage"> & {
  store: Pick<TaskQueueStore, "getTask" | "checkpointRunnerExecution" | "updateTaskIfStatusAndRunOwner">;
  client: Pick<AxClient, "getTask" | "ensureTask" | "resumeTask" | "resumePinnedTask" | "waitForReady">;
  substrate: AxSubstrateReader;
  trigger: AxPlatformInputTrigger;
  preparedReference: PreparedAxProjectReference;
  beforeExecution?: () => void;
}): Promise<{ workspacePath: string; writer: ProjectPlatformInputWriter }> {
  const { client, substrate, preparedReference, taskId, runOwner, signal, trigger } = input;
  const { source, template, reader, preparer, image, reference, output, lockPath } = preparedReference;
  const matchesTask = (task: Awaited<ReturnType<TaskQueueStore["getTask"]>>) => task?.id === source.taskId &&
    task.trigger === trigger && !task.mergeRequest && !task.issue && task.runOwner === runOwner && task.status === "RUNNING" &&
    task.project.id === source.project.id && task.project.pathWithNamespace === source.project.pathWithNamespace && task.headSha === source.headSha;
  if (output.path !== AX_WORKSPACE_ROOT || !matchesTask(await input.store.getTask(taskId))) {
    throw axRefusal("AX 项目工作区与当前任务不一致。", "AX project reference does not match the queued task");
  }
  const taskRef = await ensureTaskAxSandbox({ ...input, atespace: template.atespace, image,
    pinnedTemplate: { name: template.name, uid: template.uid } });
  if (!taskRef.pinnedActorUid) throw new Error("AX project reference Actor receipt was not recorded");
  const context: Omit<AxTaskWorkspaceContext, "stage"> = { ...input, taskRef: { name: taskRef.name, atespace: taskRef.atespace } };
  const claim = { ...source, runOwner };
  await verifyAxReferenceTemplate({ ax: client, substrate, binding: {
    claim, actor: { name: taskRef.name, atespace: taskRef.atespace, uid: taskRef.pinnedActorUid }, template,
    reader, preparer, image, reference, output,
  }, signal, readCurrentClaim: async () => matchesTask(await readClaimedAxWorkspaceTask(context)) ? claim : undefined });

  const task = await readClaimedAxWorkspaceTask(context);
  const previous = task.runnerExecution?.execution.executionId;
  const workspacePath = axPlatformInputWorkspacePath(AX_WORKSPACE_ROOT, taskId);
  const projectReference = { path: path.posix.join(reference.path, AX_PROJECT_REFERENCE_CHECKOUT), headSha: source.headSha };
  const writerFor = (preparation?: string): ProjectPlatformInputWriter => {
    const writer = axPlatformAgentInputWriter(context, preparation, trigger, input.beforeExecution);
    return { path: writer.path, writeInput: value => writer.writeInput({ ...value, projectReference }) };
  };
  if (previous?.startsWith(axPlatformInputExecutionPrefix(taskId, trigger))) {
    if (task.workspacePath !== workspacePath) throw new Error("AX project input installation has no matching workspace");
    return { workspacePath, writer: writerFor() };
  }
  if (previous?.startsWith("agent-")) {
    throw axRefusal("AX 项目任务在执行中断后无法重新启动，请重跑任务。", "AX project task already started its agent");
  }
  input.beforeExecution?.();
  const prepared = await prepareTaskAxWorkspace({ ...context, stage: "prepare-project-reference", expectedHeadSha: source.headSha,
    source: { kind: "project", ownerId: taskId, reference: { mountPath: reference.path, lockPath, lockSha256: source.lockSha256 } } });
  return { workspacePath: prepared.workspacePath,
    writer: writerFor(prepared.executionId) };
}
