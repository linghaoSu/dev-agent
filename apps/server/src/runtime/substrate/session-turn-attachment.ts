import { isDeepStrictEqual } from "node:util";
import { createSessionTurnSelection, sessionTurnDigest, type SessionTurnApproval } from "./session-turn-selection.ts";
import type { SessionTurnGrants } from "./session-turn-grants.ts";

type Binding = SessionTurnApproval["binding"];
type Preview = { text: string; answer: string };
type Owner = Pick<Binding, "taskId" | "sessionId" | "gitlabUserId" | "credentialId" | "projectId" |
  "mergeRequestIid" | "generation" | "headSha">;

/** taskId is the reviewed Task. No caller-provided thread ID, turn ID or message. */
export type NativeTurnScope = Owner & { approvalId: string; noteId: number; noteDigest: string };
export interface NativeTurnPort {
  source(approvalId: string, gitlabUserId: number): { taskId: string; sessionId: string } | undefined;
  bind(scope: NativeTurnScope, signal: AbortSignal): Promise<boolean>;
  verify(scope: NativeTurnScope, signal: AbortSignal): Promise<boolean>;
  read(scope: NativeTurnScope, signal: AbortSignal): Promise<Preview | undefined>;
  finish(scope: NativeTurnScope): Promise<void>;
}

type Attachment = Pick<Parameters<typeof createSessionTurnSelection>[0], "lifetime" | "authorize" | "read" | "redact">;
type Approved = {
  source: Attachment;
  pin: SessionTurnApproval;
  note?: NativeTurnScope;
  consumed: boolean;
};

function owner(binding: Binding): Owner {
  const { taskId, sessionId, gitlabUserId, credentialId, projectId, mergeRequestIid, generation, headSha } = binding;
  return { taskId, sessionId, gitlabUserId, credentialId, projectId, mergeRequestIid, generation, headSha };
}

/** One registry for foreground v2 attachments in this process. A restart, loss of
 * the socket, or a different replica never reconstructs a grant from a Task. */
export class NativeTurnAttachments implements NativeTurnPort {
  private readonly active = new Map<string, Approved>();
  private readonly grants: Pick<SessionTurnGrants, "reserve" | "abandon" | "bind" | "clear">;

  constructor(grants: Pick<SessionTurnGrants, "reserve" | "abandon" | "bind" | "clear">) {
    this.grants = grants;
  }

  attach(source: Attachment) {
    let reservation: SessionTurnApproval | undefined;
    let published: Approved | undefined;
    const forget = () => {
      if (published && this.active.get(published.pin.approvalId) === published) this.active.delete(published.pin.approvalId);
      published = undefined;
      reservation = undefined;
    };
    source.lifetime.addEventListener("abort", () => {
      const pin = published?.pin;
      forget();
      // A detached socket can no longer supply a bound note. The durable
      // public Task, never this grant, deduplicates completed reports.
      if (pin) void this.grants.clear(pin.binding.sessionId, pin.approvalId).catch(() => {});
    }, { once: true });
    const selection = createSessionTurnSelection({
      lifetime: source.lifetime, authorize: signal => source.authorize(signal),
      read: (signal, expected, binding) => source.read(signal, expected, binding), redact: text => source.redact(text),
      reserve: async (pin, signal, replace) => {
        if (!await this.grants.reserve(pin, signal, replace)) return false;
        forget();
        if (!source.lifetime.aborted) reservation = pin;
        return true;
      },
      abandon: (sessionId, approvalId) => this.grants.abandon(sessionId, approvalId),
    });
    return {
      select: selection.select,
      confirm: async (nonce: string) => {
        const approvalId = await selection.confirm(nonce);
        if (!approvalId || source.lifetime.aborted || reservation?.approvalId !== approvalId) return;
        published = { source, pin: reservation, consumed: false };
        this.active.set(approvalId, published);
        return approvalId;
      },
    };
  }

  // Several tasks on the same MR can have an open Session. This is an
  // owner-only locator, not authorization to read or to bind the note.
  source(approvalId: string, gitlabUserId: number) {
    const entry = this.active.get(approvalId);
    if (!entry || entry.source.lifetime.aborted) return;
    const { binding } = entry.pin;
    if (binding.gitlabUserId === gitlabUserId && Math.min(binding.expiresAt, binding.authorizedUntil) > Date.now()) {
      return { taskId: binding.taskId, sessionId: binding.sessionId };
    }
  }

  // The caller verifies GitLab membership and the canonical public note. The
  // attachment then rechecks its current owner and exact database reservation.
  private async live(scope: NativeTurnScope, parent: AbortSignal, first = false) {
    const entry = this.active.get(scope.approvalId);
    if (!entry || parent.aborted || entry.source.lifetime.aborted) return;
    const { noteId, noteDigest, approvalId, ...requested } = scope;
    if (!isDeepStrictEqual(owner(entry.pin.binding), requested) ||
        (!first && !entry.note) || (entry.note && !isDeepStrictEqual(scope, entry.note))) return;
    const signal = AbortSignal.any([parent, entry.source.lifetime, AbortSignal.timeout(5000)]);
    const { binding, threadId, turnId, digest } = entry.pin;
    if (!isDeepStrictEqual(binding, await entry.source.authorize(signal)) || signal.aborted) return;
    const verified = await this.grants.bind(binding, approvalId, { noteId, noteDigest }, signal);
    if (!verified || !isDeepStrictEqual(verified, { threadId, turnId, digest }) ||
        this.active.get(approvalId) !== entry || signal.aborted || Math.min(binding.expiresAt, binding.authorizedUntil) <= Date.now()) return;
    if (first) entry.note = structuredClone(scope);
    return entry;
  }

  async bind(scope: NativeTurnScope, signal: AbortSignal) {
    try { return !!await this.live(scope, signal, true); }
    catch { return false; }
  }

  async verify(scope: NativeTurnScope, signal: AbortSignal) {
    try { return !!await this.live(scope, signal); }
    catch { return false; }
  }

  async read(scope: NativeTurnScope, parent: AbortSignal) {
    try {
      const signal = AbortSignal.any([parent, AbortSignal.timeout(5000)]);
      const entry = await this.live(scope, signal);
      if (!entry || entry.consumed || signal.aborted || entry.source.lifetime.aborted) return;
      // Claim before the first asynchronous read. Even an interrupted or
      // ambiguous projection is never retried by another Worker.
      entry.consumed = true;
      const { source, pin } = entry;
      const turn = await source.read(AbortSignal.any([source.lifetime, signal]), pin.turnId, pin.binding);
      if (!turn || turn.threadId !== pin.threadId || turn.turnId !== pin.turnId || signal.aborted || source.lifetime.aborted) return;
      const preview = { text: source.redact(turn.preview.text), answer: source.redact(turn.preview.answer) };
      if (sessionTurnDigest({ threadId: turn.threadId, turnId: turn.turnId, preview }) !== pin.digest ||
          await this.live(scope, signal) !== entry || signal.aborted || source.lifetime.aborted) return;
      return preview;
    } catch { return; }
  }

  async finish(scope: NativeTurnScope) {
    const entry = this.active.get(scope.approvalId);
    if (!entry?.note || !isDeepStrictEqual(scope, entry.note)) return;
    this.active.delete(scope.approvalId);
    await this.grants.clear(scope.sessionId, scope.approvalId);
  }
}
