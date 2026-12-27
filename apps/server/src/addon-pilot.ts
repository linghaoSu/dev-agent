import { createHash } from "node:crypto";
import { isCodingAgentAddon, type Task } from "@ci-agent/shared";
import { z } from "zod";
import type { CodingAgentAddon } from "./coding-agent-addons.ts";

export const pinnedImage = z.string().regex(/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/);
const images = {
  image: pinnedImage,
  substrateAnthropicImage: pinnedImage.optional(),
  substrateGeminiImage: pinnedImage.optional(),
};
const commit = z.string().regex(/^[a-f0-9]{40}$/);
export const pilotTarget = z.object({
  projectId: z.number().int().positive().max(2_147_483_647),
  projectPath: z.string().regex(/^[a-zA-Z0-9_-][\w.-]*(?:\/[a-zA-Z0-9_-][\w.-]*)+$/),
  commit, ...images,
}).strict();
export const pilotSchema = pilotTarget.extend({
  enabled: z.boolean(),
  approval: z.string().regex(/^[a-f0-9]{64}$/),
});

// Operator-managed images retain their existing provenance policy. Compare
// the independent build record to the proposed pins, never accept a login,
// credential, new gateway or command from it.
const receipt = z.object({
  id: z.string().refine(isCodingAgentAddon),
  serviceId: z.string().regex(/^[a-z][a-z0-9.-]{0,62}$/),
  login: z.array(z.enum(["apikey", "json", "interactive"])).min(1).max(3),
  commit, ...images,
}).strict();
type Target = z.infer<typeof pilotTarget>;
type RegistryEntry = Omit<z.infer<typeof receipt>, "commit" | "serviceId"> & {
  serviceId?: string;
  operations?: string[];
  substrateGeminiSession?: { image: string };
};

function hash(fields: unknown[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function release(entry: Pick<Target, "image" | "substrateAnthropicImage" | "substrateGeminiImage">) {
  return [entry.image, entry.substrateAnthropicImage, entry.substrateGeminiImage];
}

function fingerprint(entry: RegistryEntry, target: Target) {
  const terminalDigest = entry.substrateGeminiSession?.image.split("@")[1];
  if (terminalDigest && release(target).some(image => image?.split("@")[1] === terminalDigest)) return;
  if (!entry.serviceId || (entry.operations && !entry.operations.includes("review")) ||
      Boolean(entry.substrateGeminiImage) !== Boolean(target.substrateGeminiImage) ||
      Boolean(entry.substrateAnthropicImage) !== Boolean(target.substrateAnthropicImage) ||
      release(entry).every((image, index) => image === release(target)[index])) return;
  // The switch alone is reversible. Any change to the approved project,
  // capabilities, service or either release needs a new comparison.
  return hash([entry.id, entry.serviceId, [...entry.login].sort(), [...(entry.operations ?? [])].sort(),
    target.projectId, target.projectPath, target.commit, ...release(entry), ...release(target)]);
}

export function validAddonPilot(entry: RegistryEntry & { pilot?: z.infer<typeof pilotSchema> }) {
  return !entry.pilot || fingerprint(entry, entry.pilot) === entry.pilot.approval;
}

export function compareAddonPilot(entry: CodingAgentAddon, proposed: unknown, evidence: unknown) {
  const target = pilotTarget.safeParse(proposed);
  const approved = receipt.safeParse(evidence);
  if (!target.success || !approved.success) return;
  const built = approved.data;
  if (entry.id !== built.id || entry.serviceId !== built.serviceId || target.data.commit !== built.commit ||
      [...entry.login].sort().join() !== [...built.login].sort().join() ||
      release(target.data).some((image, index) => image !== release(built)[index])) return;
  const approval = fingerprint(entry, target.data);
  if (approval) return { ...target.data, approval, enabled: true };
}

type Review = Pick<Task, "id" | "agent" | "payload" | "trigger" | "project">;
type Backend = "docker" | "substrate";
export interface AddonVersionPin {
  taskId: string;
  backend: Backend;
  digest: string;
  version: string;
}

function inPilot(entry: CodingAgentAddon, task: Review) {
  return entry.id === task.agent && (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "SLASH_REVIEW") &&
    entry.pilot?.projectId === task.project.id && entry.pilot.projectPath === task.project.pathWithNamespace;
}

function version(entry: CodingAgentAddon, taskId: string, backend: Backend, images: Target | CodingAgentAddon): AddonVersionPin | undefined {
  const image = backend === "docker" ? images.image : images.substrateGeminiImage ?? images.substrateAnthropicImage;
  if (!image) return;
  const digest = image.split("@")[1];
  return { taskId, backend, digest, version: hash([taskId, entry.id, entry.serviceId, backend, image]) };
}

/** Called only for the first claim. Historical tasks without a pin keep the stable release. */
export function addonVersionForClaim(entry: CodingAgentAddon | undefined, task: Review, backend: Backend) {
  if (!entry?.pilot || !inPilot(entry, task)) return;
  return version(entry, task.id, backend, entry.pilot.enabled ? entry.pilot : entry);
}

export function taskAddonVersion(task: Pick<Task, "id" | "payload">) {
  const pin = (task.payload as { addonVersion?: AddonVersionPin } | undefined)?.addonVersion;
  return pin?.taskId === task.id ? pin : undefined;
}

/** Only a configured image can run. The payload contains no pull reference.
 * Withdrawal stops new assignments while preserving already claimed work. */
export function addonForRun(entry: CodingAgentAddon | undefined, task: Review, backend: Backend) {
  const pin = taskAddonVersion(task);
  if (!pin || !entry) return entry;
  const matches = (images: Target | CodingAgentAddon) => {
    const expected = version(entry, task.id, backend, images);
    return expected && expected.version === pin.version && expected.digest === pin.digest && pin.backend === backend;
  };
  if (matches(entry)) return entry;
  if (entry.pilot && inPilot(entry, task) && validAddonPilot(entry) && matches(entry.pilot)) {
    const { image, substrateGeminiImage, substrateAnthropicImage } = entry.pilot;
    return { ...entry, image, substrateGeminiImage, substrateAnthropicImage };
  }
  throw new Error("The pinned addon release is no longer available for this task. Restore the approved pins before recovery.");
}
