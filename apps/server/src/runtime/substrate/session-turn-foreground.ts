import type { Task } from "@ci-agent/shared";
import type { InteractiveProcessHandle } from "@ci-agent/runner/src/agent-runner.ts";
import type { SessionOpening, TaskStore } from "../../store.ts";
import { isReportedCodexReview, publishedReviewOAuthCredentialId } from "../../review-question/published-review.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import type { NativeTurnAttachments } from "./session-turn-attachment.ts";
import type { SessionTurnApproval } from "./session-turn-selection.ts";
import type { SessionActorChannel } from "./session-actor-channel.ts";
import type { SubstrateIdleOwner, SubstrateSessionIdleStore } from "./session-idle-store.ts";

type Attach = (input: {
  process: InteractiveProcessHandle;
  task: Task;
  opening: SessionOpening;
  gitlabUserId: number;
  lifetime: AbortSignal;
  authorizeOwner(signal: AbortSignal): Promise<number | undefined>;
  redact(text: string): string;
}) => {
  select(): Promise<{ turnId: string; preview: { text: string; answer: string } } | undefined>;
  confirm(nonce: string): Promise<string | undefined>;
} | undefined;
type Binding = SessionTurnApproval["binding"];
type Read = Pick<SessionActorChannel, "supportsTurns" | "readLatestCompletedTurn">;
type LiveOpening = {
  owner: SubstrateIdleOwner;
  bootId: string;
  credentialId: string;
  tokenExpiresAt: number;
  channel: Read;
  window: TurnReadWindow;
};

export interface SessionTurnAnswers {
  attachments: NativeTurnAttachments;
  current(binding: Binding): Promise<boolean>;
}

/** One foreground process owns its channel. Simultaneous sockets must never
 * share another socket's permission, even while a read is in flight. */
export class TurnReadWindow {
  private pending?: (signal: AbortSignal) => Promise<boolean>;
  readonly authorize = async (signal: AbortSignal) =>
    !signal.aborted && !!await this.pending?.(signal) && !signal.aborted;

  async read(channel: Read, signal: AbortSignal, expected: string | undefined,
    authorize: (signal: AbortSignal) => Promise<boolean>) {
    if (signal.aborted || this.pending || !channel.supportsTurns) return;
    this.pending = authorize;
    try { return await channel.readLatestCompletedTurn(signal, expected); }
    finally { this.pending = undefined; }
  }
}

function sourceMatches(task: Task | undefined, binding: Pick<Binding, "taskId" | "projectId" | "mergeRequestIid" |
  "generation" | "headSha" | "gitlabUserId" | "credentialId">) {
  return isReportedCodexReview(task, { ...binding, iid: binding.mergeRequestIid }) &&
    task.id === binding.taskId && task.status === "COMPLETED" && isPinnedSubstrateReview(task) &&
    task.triggerActor?.gitlabUserId === binding.gitlabUserId && publishedReviewOAuthCredentialId(task) === binding.credentialId;
}

/** No terminal data goes into the registry. A background observer never
 * registers a process and can't opt into the live projection by polling. */
export class ForegroundSessionTurns {
  private readonly live = new WeakMap<Parameters<Attach>[0]["process"], LiveOpening>();
  constructor(private readonly answers: SessionTurnAnswers,
    private readonly store: Pick<TaskStore, "getSession" | "getTask">,
    private readonly idle: Pick<SubstrateSessionIdleStore, "inputRevision">) {}

  register(process: Parameters<Attach>[0]["process"], input: LiveOpening) {
    if (!input.channel.supportsTurns) return;
    this.live.set(process, input);
  }

  remove(process: Parameters<Attach>[0]["process"]) { this.live.delete(process); }

  readonly attach: Attach = ({ process, task, opening, gitlabUserId, lifetime, authorizeOwner, redact }) => {
    const registered = this.live.get(process);
    if (!registered || lifetime.aborted || !task.mergeRequest || !task.headSha || !task.generation) return;
    const { owner, credentialId, channel, window, bootId, tokenExpiresAt } = registered;
    const base = { ...owner, bootId, credentialId, projectId: task.project.id,
      mergeRequestIid: task.mergeRequest.iid, generation: task.generation, headSha: task.headSha };
    if (!channel.supportsTurns || owner.sessionId !== opening.id || owner.openedAt !== opening.createdAt ||
        owner.gitlabUserId !== gitlabUserId || !sourceMatches(task, base)) return;
    const active = () => !lifetime.aborted && this.live.get(process) === registered && channel.supportsTurns;
    const authorize = async (signal: AbortSignal): Promise<Binding | undefined> => {
      if (!active() || signal.aborted) return;
      const until = await authorizeOwner(signal);
      if (!until || signal.aborted || !active() || until <= Date.now()) return;
      const [current, session, inputRevision] = await Promise.all([
        this.store.getTask(owner.taskId), this.store.getSession(owner.taskId), this.idle.inputRevision(owner),
      ]);
      if (inputRevision === undefined || !sourceMatches(current, base) || !session || session.id !== owner.sessionId ||
          session.status !== "OPEN" || session.gitlabUserId !== gitlabUserId || !active() || signal.aborted) return;
      const expiresAt = Date.parse(session.expiresAt);
      const binding = { ...base, inputRevision, expiresAt, authorizedUntil: Math.min(tokenExpiresAt, expiresAt) };
      if (await this.answers.current(binding) && active() && !signal.aborted &&
          Math.min(until, binding.authorizedUntil) > Date.now()) return binding;
    };
    return this.answers.attachments.attach({
      lifetime, authorize, redact,
      read: (signal, expected, binding) => window.read(channel, signal, expected, async deadline =>
        active() && !deadline.aborted && await this.answers.current(binding) && active() && !deadline.aborted),
    });
  };
}
