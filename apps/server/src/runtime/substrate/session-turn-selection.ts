import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const uuid = z.string().uuid().refine(value => value !== "00000000-0000-0000-0000-000000000000");
const positive = z.number().int().safe().positive();
export const sessionTurnScope = z.object({
  taskId: uuid, sessionId: uuid, openedAt: z.string().datetime(), gitlabUserId: positive,
  actorUid: uuid, bootId: uuid, runOwner: uuid, credentialId: z.string().min(1),
  projectId: positive, mergeRequestIid: positive, generation: positive,
  headSha: z.string().regex(/^[a-f0-9]{40}$/), inputRevision: z.number().int().safe().nonnegative(),
  expiresAt: positive, authorizedUntil: positive,
}).strict();

type Scope = z.infer<typeof sessionTurnScope>;
type Preview = { text: string; answer: string };
type Selection = { threadId: string; turnId: string; preview: Preview };
export type SessionTurnApproval = {
  binding: Scope;
  approvalId: string;
  threadId: string;
  turnId: string;
  digest: string;
  confirmBefore: number;
};

interface SelectionDependencies {
  /** Abort on attachment loss. Revalidate owner, provider and MR access on every call. */
  lifetime: AbortSignal;
  authorize(signal: AbortSignal): Promise<Scope | undefined>;
  read(signal: AbortSignal, expectedTurnId: string | undefined, scope: Scope): Promise<Selection | undefined>;
  redact(text: string): string;
  /** Atomically recheck the live scope and deadline. Never store message text. */
  reserve(pin: SessionTurnApproval, signal: AbortSignal, replaceUnboundId?: string): Promise<boolean>;
  /** Drop this exact reservation if no canonical note has claimed it. */
  abandon(sessionId: string, approvalId: string): Promise<boolean>;
}

export function sessionTurnDigest(turn: Selection) {
  return createHash("sha256").update(JSON.stringify([
    "substrate-live-turn-v1", turn.threadId, turn.turnId, turn.preview.text, turn.preview.answer,
  ])).digest("hex");
}

/** One instance per authenticated v2 attachment. No history or transcript cache. */
export function createSessionTurnSelection(deps: SelectionDependencies) {
  let pending = false;
  let selected: { nonce: string; pin: SessionTurnApproval } | undefined;

  let granted: Pick<SessionTurnApproval, "binding" | "approvalId"> | undefined;
  deps.lifetime.addEventListener("abort", () => {
    selected = undefined;
    if (granted) void deps.abandon(granted.binding.sessionId, granted.approvalId).catch(() => {});
    granted = undefined;
  }, { once: true });

  async function authorized(signal: AbortSignal) {
    signal.throwIfAborted();
    const parsed = sessionTurnScope.safeParse(await deps.authorize(signal));
    signal.throwIfAborted();
    if (parsed.success && Math.min(parsed.data.expiresAt, parsed.data.authorizedUntil) > Date.now()) return parsed.data;
  }

  async function project(signal: AbortSignal, expected?: SessionTurnApproval) {
    const binding = await authorized(signal);
    if (!binding) return;
    if (expected && (!isDeepStrictEqual(binding, expected.binding) || expected.confirmBefore <= Date.now())) return;
    const turn = await deps.read(signal, expected?.turnId, binding);
    if (!turn || !uuid.safeParse(turn.threadId).success || !uuid.safeParse(turn.turnId).success ||
        !isDeepStrictEqual(binding, await authorized(signal))) return;
    const preview = { text: deps.redact(turn.preview.text), answer: deps.redact(turn.preview.answer) };
    if (![preview.text, preview.answer].every(text => text.trim() && text.length <= 16_384)) return;
    const digest = sessionTurnDigest({ ...turn, preview });
    return { binding, preview, threadId: turn.threadId, turnId: turn.turnId, digest };
  }

  return {
    async select() {
      if (pending) return;
      selected = undefined;
      pending = true;
      try {
        const signal = AbortSignal.any([deps.lifetime, AbortSignal.timeout(5000)]);
        const projection = await project(signal);
        if (!projection || signal.aborted) return;
        const { binding, preview, threadId, turnId, digest } = projection;
        const confirmBefore = Math.min(Date.now() + 60_000, binding.expiresAt, binding.authorizedUntil);
        if (confirmBefore <= Date.now()) return;
        // v2 echoes this opaque UUID on confirmation. A new preview, even of
        // the same turn, must not accept a delayed confirmation of the old one.
        selected = { nonce: randomUUID(), pin: { binding, approvalId: randomUUID(), threadId, turnId, digest, confirmBefore } };
        return { turnId: selected.nonce, preview };
      } catch { return; }
      finally { pending = false; }
    },

    async confirm(nonce: string) {
      if (pending || !selected || nonce !== selected.nonce) return;
      const before = selected.pin;
      selected = undefined;
      if (before.confirmBefore <= Date.now()) return;
      pending = true;
      try {
        const signal = AbortSignal.any([deps.lifetime, AbortSignal.timeout(Math.min(5000, before.confirmBefore - Date.now()))]);
        const projection = await project(signal, before);
        if (!projection || projection.turnId !== before.turnId || projection.threadId !== before.threadId ||
            projection.digest !== before.digest || signal.aborted || before.confirmBefore <= Date.now()) return;
        // Also withdraw on an ambiguous commit response. The exact UUID can
        // only release this attachment's unbound reservation.
        let withdraw = true;
        try {
          // A browser may miss the previous confirmation on this attachment.
          // Only an explicit new preview, confirmation and fresh scope check
          // can replace that exact unclaimed UUID.
          const replace = granted && isDeepStrictEqual(granted.binding, before.binding) ? granted.approvalId : undefined;
          if (!await deps.reserve(structuredClone(before), signal, replace)) {
            withdraw = false;
            return;
          }
          if (!isDeepStrictEqual(projection.binding, await authorized(signal)) || signal.aborted ||
              before.confirmBefore <= Date.now()) return;
          granted = { binding: before.binding, approvalId: before.approvalId };
          withdraw = false;
          return before.approvalId;
        } finally {
          if (withdraw) await deps.abandon(before.binding.sessionId, before.approvalId);
        }
      } catch { return; }
      finally { pending = false; }
    },
  };
}
