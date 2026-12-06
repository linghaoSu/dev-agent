import type { ProjectRef } from "@ci-agent/shared";
import { validateAxTaskRef, type AxClient, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxSubstrateReader, SubstrateVolume, SubstrateVolumeMount } from "@ci-agent/runner/src/ax/substrate-read.ts";
import { assertAxProjectSource } from "./ax-workspace-commits.ts";

export interface AxReferenceClaim {
  taskId: string;
  runOwner: string;
  project: Pick<ProjectRef, "id" | "pathWithNamespace">;
  headSha: string;
  lockSha256: string;
}
interface MountBinding { name: string; path: string }
export interface AxReferenceTemplateBinding {
  claim: AxReferenceClaim;
  actor: AxTaskRef & { uid: string };
  template: AxTaskRef & { uid: string };
  reader: string;
  preparer: string;
  image: string;
  reference: MountBinding;
  output: MountBinding;
}

const sameRef = (left: AxTaskRef, right: AxTaskRef) => left.name === right.name && left.atespace === right.atespace;
const sameClaim = (left: AxReferenceClaim | undefined, right: AxReferenceClaim) => left?.taskId === right.taskId &&
  left.runOwner === right.runOwner && left.project.id === right.project.id && left.project.pathWithNamespace === right.project.pathWithNamespace &&
  left.headSha === right.headSha && left.lockSha256 === right.lockSha256;
const isDurableDir = (volume: SubstrateVolume) => volume.durableDir != null &&
  volume.externalVolumeTemplate == null && volume.systemInfo == null && volume.image == null;

function matchesMount(mounts: SubstrateVolumeMount[], binding: MountBinding, readOnly: boolean): boolean {
  const related = mounts.filter(mount => mount.name === binding.name || mount.mountPath === binding.path ||
    mount.mountPath.startsWith(binding.path + "/") || binding.path.startsWith(mount.mountPath + "/"));
  const mount = related[0];
  return related.length === 1 && mount?.name === binding.name && mount.mountPath === binding.path &&
    (mount.readOnly === true) === readOnly;
}

/**
 * Verify that the running AX task points to the declared reference/output layout under the persisted claim.
 * The caller supplies the expected mount declarations and reads the live claim
 * and prepared source from trusted storage.
 * This is template provenance only. It does not observe the preparer exit,
 * verify dependency bytes in the Guest, or admit a production task.
 */
export async function verifyAxReferenceTemplate(input: {
  ax: Pick<AxClient, "getTask">;
  substrate: AxSubstrateReader;
  binding: AxReferenceTemplateBinding;
  readCurrentClaim: () => Promise<AxReferenceClaim | undefined>;
  signal?: AbortSignal;
}): Promise<void> {
  const { binding, signal, substrate } = input;
  const { actor: expectedActor, template: expectedTemplate, claim, reference, output } = binding;
  signal?.throwIfAborted();
  validateAxTaskRef(expectedActor);
  validateAxTaskRef(expectedTemplate);
  assertAxProjectSource({ kind: "project", ownerId: claim.taskId }, claim.project, claim.headSha);
  if (!claim.runOwner || !/^[a-f0-9]{64}$/u.test(claim.lockSha256) || !expectedActor.uid || !expectedTemplate.uid ||
      !binding.reader || !binding.preparer || binding.reader === binding.preparer ||
      !/@sha256:[a-f0-9]{64}$/u.test(binding.image) ||
      reference.name === output.name || reference.path === output.path ||
      reference.path.startsWith(output.path + "/") || output.path.startsWith(reference.path + "/")) {
    throw new Error("Invalid AX reference template binding");
  }
  const checkClaim = async () => {
    signal?.throwIfAborted();
    if (!sameClaim(await input.readCurrentClaim(), claim)) throw new Error("AX reference source or owner changed");
  };
  const checkTask = async () => {
    const task = await input.ax.getTask(expectedActor, signal);
    if (!task || !sameRef(task.metadata, expectedActor) || task.spec.image !== binding.image ||
        task.spec.pinnedActorTemplateName !== expectedTemplate.name || task.spec.pinnedActorTemplateUid !== expectedTemplate.uid ||
        task.status?.phase !== "Running" || task.status.actor !== expectedActor.name || task.status.pinnedActorUid !== expectedActor.uid ||
        !task.status.conditions?.some(condition => condition.type === "Ready" && condition.status === "True")) {
      throw new Error("AX reference task did not acknowledge the running Actor");
    }
  };
  const readActor = async () => {
    const actor = await substrate.getActor(expectedActor, signal);
    if (!actor || !sameRef(actor.metadata, expectedActor) || actor.metadata.uid !== expectedActor.uid ||
        !sameRef(actor.actorTemplate, expectedTemplate) || actor.status.currentActorTemplateUid !== expectedTemplate.uid ||
        actor.status.state !== 2 || actor.sourceTag?.name || actor.sourceTag?.atespace || !actor.status.workerAssignment?.workerPodUid) {
      throw new Error("AX reference Actor identity unconfirmed");
    }
    return actor.status.workerAssignment.workerPodUid;
  };

  await checkClaim();
  await checkTask();
  const workerPodUid = await readActor();
  const template = await substrate.getActorTemplate(expectedTemplate, signal);
  const reader = template?.containers.find(container => container.name === binding.reader);
  const preparer = template?.containers.find(container => container.name === binding.preparer);
  if (!template || !sameRef(template.metadata, expectedTemplate) || template.metadata.uid !== expectedTemplate.uid ||
      template.sandboxConfig?.sandboxClass !== 1 || template.containers.length !== 2 ||
      !reader || reader.image !== binding.image || !preparer || preparer.image !== binding.image ||
      !matchesMount(reader.volumeMounts, reference, true) || !matchesMount(reader.volumeMounts, output, false) ||
      !matchesMount(preparer.volumeMounts, reference, false) || preparer.volumeMounts.some(mount => mount.name === output.name)) {
    throw new Error("AX reference mount layout unconfirmed");
  }
  for (const { name } of [reference, output]) {
    const volumes = template.volumes?.filter(volume => volume.name === name);
    if (volumes?.length !== 1 || !isDurableDir(volumes[0]!)) throw new Error("AX reference volume source unconfirmed");
  }
  if (await readActor() !== workerPodUid) throw new Error("AX reference Actor placement changed");
  await checkTask();
  await checkClaim();
}
