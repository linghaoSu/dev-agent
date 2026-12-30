import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { isTestApiOrigin, maxApiOrigins } from "../../../../../docker/substrate-review/browser-resources.mjs";
import type { PlaywrightPreviewFrameSource, PlaywrightPreviewLease } from "../../ports/playwright-preview.ts";
import { verifyManagerProof, type ManagerProof } from "./review-manager-proof.ts";
import type { SubstrateActorIdentity } from "./review-receipt.ts";

const jpegLimit = 256 * 1024;
const base64Limit = 4 * Math.ceil(jpegLimit / 3);
export const nativePreviewBodyLimit = base64Limit + 512;
const frameTtl = 3_000;
const frameInterval = 500;
const slotLimit = 32;

const common = z.object({
  policy: z.literal("preview-masked-v1"), sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), targetSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
});
const update = z.discriminatedUnion("kind", [
  common.extend({ kind: z.literal("frame"), jpegBase64: z.string().min(4).max(base64Limit) }).strict(),
  common.extend({ kind: z.literal("clear") }).strict(),
  common.extend({ kind: z.literal("test-api-denials"),
    origins: z.array(z.string().refine(isTestApiOrigin)).min(1).max(maxApiOrigins) }).strict(),
]);

export interface NativePreviewBinding extends PlaywrightPreviewLease {
  targetSha: string;
  managerKey: string;
  running: boolean;
  testApiRequester?: { projectId: number; gitlabUserId: number } | null;
}

type BindingFor = (runId: string, actor: SubstrateActorIdentity) => Promise<NativePreviewBinding | undefined>;
type Slot = {
  runId: string; actor: SubstrateActorIdentity; binding: NativePreviewBinding; sequence: number;
  lastFrameAt?: number; expiresAt: number; jpeg?: Buffer; timer?: NodeJS.Timeout;
  deniedOrigins?: string[];
};

function browserJpeg(base64: string): Buffer | undefined {
  const jpeg = Buffer.from(base64, "base64");
  if (jpeg.length < 24 || jpeg.length > jpegLimit || jpeg.toString("base64") !== base64
    || jpeg.readUInt16BE(0) !== 0xffd8 || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) return;
  // Chromium screenshots use a baseline JPEG. Bound the dimensions before letting the viewer decode it.
  for (let offset = 2; offset + 4 < jpeg.length && offset < 8192;) {
    if (jpeg[offset] !== 0xff) return;
    const segment = jpeg[offset + 1];
    const length = jpeg.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length >= jpeg.length || segment === 0xda || segment === 0xd9) return;
    if (segment === 0xc0) {
      if (length < 11 || jpeg[offset + 4] !== 8) return;
      const height = jpeg.readUInt16BE(offset + 5), width = jpeg.readUInt16BE(offset + 7);
      return width > 0 && width <= 1280 && height > 0 && height <= 720 ? jpeg : undefined;
    }
    offset += 2 + length;
  }
}

function decode(body: Buffer) {
  try {
    const result = update.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
    return result.success ? result.data : undefined;
  }
  catch { return undefined; }
}

export function previewExecution(runId: string, actor: SubstrateActorIdentity, binding: NativePreviewBinding, epoch = "") {
  return createHash("sha256").update(JSON.stringify([
    epoch, runId, actor.uid, binding.taskId, binding.generation, binding.runOwner, binding.targetSha, binding.managerKey,
    binding.testApiRequester,
  ])).digest("base64url");
}

export function createNativePlaywrightPreview(bindingFor: BindingFor,
  onDenials?: (actor: SubstrateActorIdentity, binding: NativePreviewBinding, origins: string[]) => Promise<void>) {
  const slots = new Map<string, Slot>();
  const processEpoch = randomUUID();
  const makeNonce = (runId: string, actor: SubstrateActorIdentity, binding: NativePreviewBinding) =>
    previewExecution(runId, actor, binding, processEpoch);

  async function nonceFor(runId: string, actor: SubstrateActorIdentity) {
    const binding = await bindingFor(runId, actor);
    return binding && makeNonce(runId, actor, binding);
  }

  async function discardClosedSlots() {
    await Promise.all([...slots].map(async ([id, slot]) => {
      const current = await bindingFor(slot.runId, slot.actor);
      if ((!current || makeNonce(slot.runId, slot.actor, current) !== makeNonce(slot.runId, slot.actor, slot.binding))
        && slots.get(id) === slot) {
        clearTimeout(slot.timer);
        slots.delete(id);
      }
    }));
  }

  async function receive(runId: string, actor: SubstrateActorIdentity, proof: ManagerProof,
    stillAuthenticated: () => Promise<boolean>) {
    const binding = await bindingFor(runId, actor);
    if (!binding?.running) return 404;
    if (!verifyManagerProof(binding.managerKey, runId, actor.uid, proof, "browser-preview")) return 403;
    const input = decode(proof.rawBody);
    if (!input || input.targetSha !== binding.targetSha) return 400;
    if (input.nonce !== makeNonce(runId, actor, binding)) return 409;
    const requester = binding.testApiRequester;
    if (input.kind === "test-api-denials" && (!requester || !Number.isSafeInteger(requester.gitlabUserId) ||
        requester.gitlabUserId <= 0)) return 404;
    const jpeg = input.kind === "frame" ? browserJpeg(input.jpegBase64) : undefined;
    if (input.kind === "frame" && !jpeg) return 400;
    if (!slots.has(binding.taskId) && slots.size >= slotLimit) await discardClosedSlots();
    if (!await stillAuthenticated() || !isDeepStrictEqual(binding, await bindingFor(runId, actor))) return 404;
    const now = performance.now();
    const previous = slots.get(binding.taskId);
    const same = previous?.runId === runId && previous.actor.uid === actor.uid && isDeepStrictEqual(previous.binding, binding)
      ? previous : undefined;
    const lastFrameAt = same?.lastFrameAt;
    if (same) {
      if (input.sequence <= same.sequence) return 409;
      if (jpeg && lastFrameAt !== undefined && now - lastFrameAt < frameInterval) return 429;
    }
    if (!previous && slots.size >= slotLimit) return 503;
    if (input.kind === "test-api-denials") {
      // A diagnostic must neither clear the last frame nor extend its visibility.
      const slot: Slot = same ?? { runId, actor, binding, sequence: input.sequence, expiresAt: 0 };
      const merged = new Set([...(slot.deniedOrigins ?? []), ...input.origins]);
      if (merged.size > maxApiOrigins) return 400;
      if (!same) clearTimeout(previous?.timer);
      slot.sequence = input.sequence;
      slot.deniedOrigins = [...merged];
      slots.set(binding.taskId, slot);
      await onDenials?.(actor, binding, slot.deniedOrigins);
      return 204;
    }
    clearTimeout(previous?.timer);
    const slot: Slot = { runId, actor, binding, sequence: input.sequence, lastFrameAt: jpeg ? now : lastFrameAt,
      expiresAt: now + frameTtl, jpeg, deniedOrigins: same?.deniedOrigins };
    if (jpeg) slot.timer = setTimeout(() => { slot.jpeg = undefined; }, frameTtl).unref();
    slots.set(binding.taskId, slot);
    return 204;
  }

  async function current(slot: Slot, lease: Readonly<PlaywrightPreviewLease>) {
    if (slot.binding.runOwner !== lease.runOwner || slot.binding.generation !== lease.generation) return false;
    const binding = await bindingFor(slot.runId, slot.actor);
    return slots.get(lease.taskId) === slot && isDeepStrictEqual(binding, slot.binding);
  }

  async function testApiDenials(lease: Readonly<PlaywrightPreviewLease>) {
    const slot = slots.get(lease.taskId);
    if (!slot?.deniedOrigins || !slot.binding.testApiRequester || !await current(slot, lease)) return;
    return { taskId: lease.taskId, runId: slot.runId, actorUid: slot.actor.uid,
      ...slot.binding.testApiRequester, origins: [...slot.deniedOrigins] };
  }

  const source: PlaywrightPreviewFrameSource = {
    async latestFrame(lease, signal) {
      const slot = slots.get(lease.taskId);
      if (!slot?.jpeg || slot.expiresAt <= performance.now() || signal.aborted) return;
      if (!await current(slot, lease) || signal.aborted || !slot.jpeg || slot.expiresAt <= performance.now()) return;
      return { ...lease, jpeg: slot.jpeg };
    },
    stillCurrent(frame) {
      const slot = slots.get(frame.taskId);
      return slot?.jpeg === frame.jpeg && slot.expiresAt > performance.now();
    },
  };
  return { source, receive, nonceFor, testApiDenials };
}

export type NativePlaywrightPreview = ReturnType<typeof createNativePlaywrightPreview>;
