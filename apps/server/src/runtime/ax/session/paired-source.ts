import type { Task } from "@ci-agent/shared";
import { assertSameAxTaskLaunch, type AxClient, type AxTask, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { isReportedCodexReview } from "../../../review-question/published-review.ts";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import type { TaskStore } from "../../../store.ts";
import { verifyPairedAxSessionImage } from "./paired-image.ts";

type Template = AxTaskRef & { uid: string };

export async function pairedAxReviewSource(input: {
  store: Pick<TaskStore, "getTask" | "getCredential" | "getMergeRequestLifecycle">;
  attached: Task;
  gitlabUserId: number;
  credentialId: string;
}): Promise<Task | undefined> {
  const { attached, store } = input;
  const iid = attached.mergeRequest?.iid;
  if (!iid || !attached.generation || !attached.headSha) return;
  const [source, credential, lifecycle] = await Promise.all([
    store.getTask(attached.id), store.getCredential(input.credentialId), store.getMergeRequestLifecycle(attached.project.id, iid),
  ]);
  if (!isReportedCodexReview(source, { projectId: attached.project.id, iid, generation: attached.generation, headSha: attached.headSha }) ||
      source.triggerActor?.gitlabUserId !== input.gitlabUserId || source.runnerExecution?.phase !== "exited" ||
      credential?.agent !== "codex" || credential.method !== "oauth" || credential.ownerGitlabUserId !== input.gitlabUserId ||
      credential.disabledReason || lifecycle?.status !== "OPEN" || lifecycle.generation !== attached.generation ||
      lifecycle.headSha !== attached.headSha) return;
  const provider = providerResolvedFromTask(source);
  if (provider?.actual === "default" && provider.nativeMethod === "oauth" && provider.credentialId === credential.id) return source;
}

/** Call under the existing review-source read lease, while its original Actor is ready. */
export async function observePairedAxReviewTemplate(input: {
  source: Task;
  client: Pick<AxClient, "getTask" | "observeGeneratedWorkspaceTemplate">;
  guest: Pick<AxGuestClient, "readFile">;
  image: string;
  atespace: string;
  workerOptIn?: string;
  resources?: AxTask["spec"]["resources"];
  signal: AbortSignal;
}): Promise<Template | undefined> {
  const ref = input.source.runnerExecution?.execution.task;
  if (!ref || ref.atespace !== input.atespace || !/@sha256:[a-f0-9]{64}$/.test(input.image)) return;
  const task = await input.client.getTask(ref, input.signal);
  if (!task) return;
  try {
    assertSameAxTaskLaunch(task, { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
      spec: { image: input.image, command: ["sleep", "infinity"], debug: true,
        resources: input.resources, workerOptIn: input.workerOptIn } });
  } catch { return; }
  const template = await input.client.observeGeneratedWorkspaceTemplate(task, input.signal);
  if (!template || !await verifyPairedAxSessionImage({ ...input, task: ref })) return;
  return template;
}
