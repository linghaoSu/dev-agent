import { describe, expect, it, vi } from "vitest";
import { type AxReferenceTemplateBinding, verifyAxReferencePreparer, verifyAxReferenceTemplate } from "../apps/server/src/runtime/ax/workspace/ax-reference-template.ts";
import type { AxSubstrateReader, SubstrateActor, SubstrateActorTemplate } from "../packages/runner/src/ax/substrate-read.ts";
import type { AxClient, AxTask } from "../packages/runner/src/ax/client.ts";

function fixture() {
  // Match the cold same-Actor topology proven by the hosted Vue reference:
  // stopped preparer, reader with an RO durable directory and distinct output.
  const binding: AxReferenceTemplateBinding = {
    claim: {
      taskId: "fixture-task", runOwner: "fixture-owner", project: { id: 1, pathWithNamespace: "fixture/reference-index" },
      headSha: "84869b8ea81ec87d2e3e8ad150b4f4f1e92ee9c5", lockSha256: "176e0e23ea7a76c4aa1baeeac96e346f3f1ce7c81e3e5c3cc29dca4515472651",
    },
    actor: { name: "readonly-fixture", atespace: "fixture", uid: "11111111-1111-4111-8111-111111111111" },
    template: { name: "readonly-fixture-template", atespace: "fixture", uid: "22222222-2222-4222-8222-222222222222" },
    reader: "probe", preparer: "prepare",
    image: "localhost:5001/probe@sha256:ebc36b44319014e5147b044a759746e908b3d76b6533926e29f9a502ced6508a",
    reference: { name: "reference", path: "/mnt/ate-reference" },
    output: { name: "output", path: "/mnt/ate-reference-output" },
  };
  const actor: SubstrateActor = {
    metadata: { ...binding.actor, version: "1" }, actorTemplate: binding.template,
    status: { state: 2, currentActorTemplateUid: binding.template.uid, workerAssignment: { workerPodUid: "fixture-pod", worker: binding.actor } },
  };
  const template: SubstrateActorTemplate = {
    metadata: { ...binding.template, version: "2" },
    containers: [{
      name: binding.preparer, image: binding.image, command: ["/ko-app/probe"], args: ["prepare-reference"],
      volumeMounts: [{ name: binding.reference.name, mountPath: binding.reference.path }],
    }, {
      name: binding.reader, image: binding.image, command: ["/ko-app/probe"], args: ["check-reference"],
      volumeMounts: [{ name: binding.reference.name, mountPath: binding.reference.path, readOnly: true },
        { name: binding.output.name, mountPath: binding.output.path }],
    }],
    volumes: [{ name: binding.reference.name, durableDir: {} }, { name: binding.output.name, durableDir: {} }],
    sandboxConfig: { sandboxClass: 1, configName: "fixture" },
  };
  const getActor = vi.fn<AxSubstrateReader["getActor"]>().mockResolvedValue(actor);
  const getActorTemplate = vi.fn<AxSubstrateReader["getActorTemplate"]>().mockResolvedValue(template);
  const task: AxTask = { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: binding.actor,
    spec: { image: binding.image, command: ["sleep", "infinity"], pinnedActorTemplateName: binding.template.name,
      pinnedActorTemplateUid: binding.template.uid },
    status: { phase: "Running", actor: binding.actor.name, pinnedActorUid: binding.actor.uid, conditions: [{ type: "Ready", status: "True" }] } };
  const getTask = vi.fn<AxClient["getTask"]>().mockResolvedValue(task);
  const readCurrentClaim = vi.fn(async () => structuredClone(binding.claim));
  return { binding, actor, template, task, ax: { getTask }, substrate: { getActor, getActorTemplate }, readCurrentClaim };
}

describe("AX reference template provenance", () => {
  it("checks the preparer's launch under the live claim before the lock digest exists", async () => {
    const input = fixture();
    const { lockSha256: _lockSha256, ...claim } = input.binding.claim;
    const preparerLaunch = { command: ["/ko-app/probe"], args: ["prepare-reference"] };
    const inspection = { ...input, binding: { ...input.binding, claim }, readCurrentClaim: async () => claim, preparerLaunch };
    await expect(verifyAxReferencePreparer(inspection)).resolves.toBeUndefined();

    input.template.containers[0]!.args = ["check-reference"];
    await expect(verifyAxReferencePreparer(inspection)).rejects.toThrow("preparer launch unconfirmed");

    input.template.containers[0]!.args = preparerLaunch.args;
    input.template.containers[1]!.volumeMounts[0]!.readOnly = false;
    await expect(verifyAxReferencePreparer(inspection)).rejects.toThrow("mount layout unconfirmed");
  });

  it("checks the exact scoped Actor and template around the trusted claim", async () => {
    const input = fixture();
    await expect(verifyAxReferenceTemplate(input)).resolves.toBeUndefined();
    expect(input.substrate.getActor).toHaveBeenCalledTimes(2);
    expect(input.substrate.getActorTemplate).toHaveBeenCalledTimes(1);
    expect(input.ax.getTask).toHaveBeenCalledTimes(2);
    expect(input.readCurrentClaim).toHaveBeenCalledTimes(2);
  });

  it("rejects a changed AX Actor acknowledgement even when the reference mounts still match", async () => {
    const input = fixture();
    input.ax.getTask.mockResolvedValueOnce(input.task)
      .mockResolvedValueOnce({ ...input.task, status: { ...input.task.status, pinnedActorUid: input.binding.template.uid } });
    await expect(verifyAxReferenceTemplate(input)).rejects.toThrow("did not acknowledge the running Actor");
  });

  it.each(["runOwner", "headSha", "lockSha256", "project"] as const)("rejects a different %s before querying the runtime", async field => {
    const input = fixture();
    const observed = structuredClone(input.binding.claim);
    if (field === "project") observed.project = { id: observed.project.id, pathWithNamespace: "fixture/other" };
    else observed[field] = "different";
    input.readCurrentClaim.mockResolvedValue(observed);
    await expect(verifyAxReferenceTemplate(input)).rejects.toThrow("source or owner changed");
    expect(input.substrate.getActor).not.toHaveBeenCalled();
  });

  it("requires explicit read-only reference evidence", async () => {
    const input = fixture();
    delete input.template.containers[1]!.volumeMounts[0]!.readOnly;
    await expect(verifyAxReferenceTemplate(input)).rejects.toThrow("mount layout unconfirmed");
  });

  it("rejects an alias, missing source, or wrong template UID", async () => {
    const alias = fixture();
    alias.template.containers[1]!.volumeMounts.push({ name: alias.binding.reference.name, mountPath: "/mnt/alias" });
    await expect(verifyAxReferenceTemplate(alias)).rejects.toThrow("mount layout unconfirmed");
    const missing = fixture();
    missing.template.volumes = missing.template.volumes?.filter(volume => volume.name !== missing.binding.reference.name);
    await expect(verifyAxReferenceTemplate(missing)).rejects.toThrow("volume source unconfirmed");
    const wrong = fixture();
    wrong.actor.status.currentActorTemplateUid = "33333333-3333-4333-8333-333333333333";
    await expect(verifyAxReferenceTemplate(wrong)).rejects.toThrow("Actor identity unconfirmed");
    expect(wrong.substrate.getActorTemplate).not.toHaveBeenCalled();
  });

  it("refuses an owner that loses its claim during the read", async () => {
    const input = fixture();
    input.readCurrentClaim.mockResolvedValueOnce(input.binding.claim)
      .mockResolvedValueOnce({ ...input.binding.claim, runOwner: "next-owner" });
    await expect(verifyAxReferenceTemplate(input)).rejects.toThrow("source or owner changed");
  });
});
