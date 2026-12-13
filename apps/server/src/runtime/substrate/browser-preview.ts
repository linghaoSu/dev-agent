import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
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
]);

export interface NativePreviewBinding extends PlaywrightPreviewLease {
  targetSha: string;
  managerKey: string;
  running: boolean;
}

type BindingFor = (runId: string, actor: SubstrateActorIdentity) => Promise<NativePreviewBinding | undefined>;
type Slot = {
  runId: string; actor: SubstrateActorIdentity; binding: NativePreviewBinding; sequence: number;
  lastFrameAt?: number; expiresAt: number; jpeg?: Buffer; timer?: NodeJS.Timeout;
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

export function createNativePlaywrightPreview(bindingFor: BindingFor) {
  const slots = new Map<string, Slot>();
  const processEpoch = randomUUID();
  const makeNonce = (runId: string, actor: SubstrateActorIdentity, binding: NativePreviewBinding) =>
    createHash("sha256").update(JSON.stringify([
      processEpoch, runId, actor.uid, binding.taskId, binding.generation, binding.runOwner, binding.targetSha, binding.managerKey,
    ])).digest("base64url");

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
    const jpeg = input.kind === "frame" ? browserJpeg(input.jpegBase64) : undefined;
    if (input.kind === "frame" && !jpeg) return 400;
    if (!slots.has(binding.taskId) && slots.size >= slotLimit) await discardClosedSlots();
    if (!await stillAuthenticated() || !isDeepStrictEqual(binding, await bindingFor(runId, actor))) return 404;
    const now = performance.now();
    const previous = slots.get(binding.taskId);
    let lastFrameAt: number | undefined;
    if (previous && previous.runId === runId && previous.actor.uid === actor.uid && isDeepStrictEqual(previous.binding, binding)) {
      if (input.sequence <= previous.sequence) return 409;
      lastFrameAt = previous.lastFrameAt;
      if (jpeg && lastFrameAt !== undefined && now - lastFrameAt < frameInterval) return 429;
    }
    if (!previous && slots.size >= slotLimit) return 503;
    clearTimeout(previous?.timer);
    const slot: Slot = { runId, actor, binding, sequence: input.sequence, lastFrameAt: jpeg ? now : lastFrameAt,
      expiresAt: now + frameTtl, jpeg };
    if (jpeg) slot.timer = setTimeout(() => { slot.jpeg = undefined; }, frameTtl).unref();
    slots.set(binding.taskId, slot);
    return 204;
  }

  const source: PlaywrightPreviewFrameSource = {
    async latestFrame(lease, signal) {
      const slot = slots.get(lease.taskId);
      if (!slot?.jpeg || slot.expiresAt <= performance.now() || slot.binding.runOwner !== lease.runOwner
        || slot.binding.generation !== lease.generation || signal.aborted) return;
      const current = await bindingFor(slot.runId, slot.actor);
      if (signal.aborted || slots.get(lease.taskId) !== slot || !slot.jpeg || slot.expiresAt <= performance.now()
        || !isDeepStrictEqual(current, slot.binding)) return;
      return { ...lease, jpeg: slot.jpeg };
    },
    stillCurrent(frame) {
      const slot = slots.get(frame.taskId);
      return slot?.jpeg === frame.jpeg && slot.expiresAt > performance.now();
    },
  };
  return { source, receive, nonceFor };
}

export type NativePlaywrightPreview = ReturnType<typeof createNativePlaywrightPreview>;
