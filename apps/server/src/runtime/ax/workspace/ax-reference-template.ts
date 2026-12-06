import type { ProjectRef } from "@ci-agent/shared";
import { validateAxTaskRef, type AxClient, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxSubstrateReader, SubstrateVolume, SubstrateVolumeMount } from "@ci-agent/runner/src/ax/substrate-read.ts";
import { assertAxProjectSource } from "./ax-workspace-commits.ts";

interface AxReferenceSourceClaim {
  taskId: string;
  runOwner: string;
  project: Pick<ProjectRef, "id" | "pathWithNamespace">;
  headSha: string;
}
export interface AxReferenceClaim extends AxReferenceSourceClaim {
  lockSha256: string;
}
interface MountBinding { name: string; path: string }
export interface AxReferenceTemplateBinding<Claim extends AxReferenceSourceClaim = AxReferenceClaim> {
  claim: Claim;
  actor: AxTaskRef & { uid: string };
  template: AxTaskRef & { uid: string };
  reader: string;
  preparer: string;
  image: string;
  reference: MountBinding;
  output: MountBinding;
}

const sameRef = (left: AxTaskRef, right: AxTaskRef) => left.name === right.name && left.atespace === right.atespace;
const sameSource = (left: AxReferenceSourceClaim | undefined, right: AxReferenceSourceClaim) => left?.taskId === right.taskId &&
  left.runOwner === right.runOwner && left.project.id === right.project.id && left.project.pathWithNamespace === right.project.pathWithNamespace &&
  left.headSha === right.headSha;
const isDurableDir = (volume: SubstrateVolume) => volume.durableDir != null &&
  volume.externalVolumeTemplate == null && volume.systemInfo == null && volume.image == null;

function matchesMount(mounts: SubstrateVolumeMount[], binding: MountBinding, readOnly: boolean): boolean {
  const related = mounts.filter(mount => mount.name === binding.name || mount.mountPath === binding.path ||
    mount.mountPath.startsWith(binding.path + "/") || binding.path.startsWith(mount.mountPath + "/"));
  const mount = related[0];
  return related.length === 1 && mount?.name === binding.name && mount.mountPath === binding.path &&
    (mount.readOnly === true) === readOnly;
}

interface AxReferenceInspection<Claim extends AxReferenceSourceClaim> {
  ax: Pick<AxClient, "getTask">;
  substrate: AxSubstrateReader;
  binding: AxReferenceTemplateBinding<Claim>;
  readCurrentClaim: () => Promise<Claim | undefined>;
  signal?: AbortSignal;
}

interface PreparerLaunch {
  command: readonly string[];
  args: readonly string[];
}

/** After seeding, verify the mounted Actor and the lock digest bound to its claim. */
export async function verifyAxReferenceTemplate(input: AxReferenceInspection<AxReferenceClaim>): Promise<void> {
  const { claim } = input.binding;
  if (!/^[a-f0-9]{64}$/u.test(claim.lockSha256)) throw new Error("Invalid AX reference template binding");
  return verifyReferenceMounts(input, async () => {
    const current = await input.readCurrentClaim();
    return sameSource(current, claim) && current?.lockSha256 === claim.lockSha256;
  });
}

/** Before uploading anything, verify the trusted launch and both mount roles. */
export async function verifyAxReferencePreparer(
  input: AxReferenceInspection<AxReferenceSourceClaim> & { preparerLaunch: PreparerLaunch },
): Promise<void> {
  if (!input.preparerLaunch.command.length) throw new Error("Invalid AX reference preparer launch");
  return verifyReferenceMounts(input, async () => sameSource(await input.readCurrentClaim(), input.binding.claim), input.preparerLaunch);
}

function sameArguments(observed: readonly string[], expected: readonly string[]): boolean {
  return observed.length === expected.length && expected.every((value, index) => value === observed[index]);
}

async function verifyReferenceMounts(
  input: AxReferenceInspection<AxReferenceSourceClaim>,
  claimMatches: () => Promise<boolean>,
  preparerLaunch?: PreparerLaunch,
): Promise<void> {
  const { binding, signal, substrate } = input;
  const { actor: expectedActor, template: expectedTemplate, claim, reference, output } = binding;
  signal?.throwIfAborted();
  validateAxTaskRef(expectedActor);
  validateAxTaskRef(expectedTemplate);
  assertAxProjectSource({ kind: "project", ownerId: claim.taskId }, claim.project, claim.headSha);
  if (!claim.runOwner || !expectedActor.uid || !expectedTemplate.uid ||
      !binding.reader || !binding.preparer || binding.reader === binding.preparer ||
      !/@sha256:[a-f0-9]{64}$/u.test(binding.image) ||
      reference.name === output.name || reference.path === output.path ||
      reference.path.startsWith(output.path + "/") || output.path.startsWith(reference.path + "/")) {
    throw new Error("Invalid AX reference template binding");
  }
  const checkClaim = async () => {
    signal?.throwIfAborted();
    if (!await claimMatches()) throw new Error("AX reference source or owner changed");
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
  if (preparerLaunch && (!sameArguments(preparer.command, preparerLaunch.command) || !sameArguments(preparer.args, preparerLaunch.args))) {
    throw new Error("AX reference preparer launch unconfirmed");
  }
  for (const { name } of [reference, output]) {
    const volumes = template.volumes?.filter(volume => volume.name === name);
    if (volumes?.length !== 1 || !isDurableDir(volumes[0]!)) throw new Error("AX reference volume source unconfirmed");
  }
  if (await readActor() !== workerPodUid) throw new Error("AX reference Actor placement changed");
  await checkTask();
  await checkClaim();
}
