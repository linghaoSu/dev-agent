import { isDeepStrictEqual } from "node:util";
import { CODEX_EVIDENCE_MODEL } from "@ci-agent/runner/src/agents/codex.ts";
import type { ActorRunStore } from "./actor-run-store.ts";
import { substrateActorName } from "./actor-service.ts";
import type { LiveAnswerExchange } from "./live-answer-worker.ts";
import { isManagerPublicKey } from "./review-manager-proof.ts";

type Actor = { atespace: string; name: string; uid: string };
interface Entry {
  exchange: LiveAnswerExchange;
  actor?: Actor;
  publicKey: string | null;
  consumed: boolean;
  staged: boolean;
}

export interface LiveAnswerBinding {
  kind: "terminal";
  signal: AbortSignal;
  actor: Actor;
  runId: string;
  deadline: string;
  gitlabUserId: number;
  projectId: number;
  credentialId: string;
  method: "oauth";
  model: string;
  publicKey: string | null;
  inputSha256: string | null;
  consumed: boolean;
  staged: boolean;
}

/** Only a process that still owns the reserved exchange can release its input
 * or accept a signed answer. Neither the prompt nor the answer enters the DB. */
export function createLiveAnswerBridge(runs: Pick<ActorRunStore, "get">) {
  const entries = new Map<string, Entry>();

  function register(exchange: LiveAnswerExchange) {
    const name = substrateActorName(exchange.attempt.runId);
    if (entries.has(name)) throw new Error("Answer exchange already registered");
    const entry: Entry = { exchange, publicKey: null, consumed: false, staged: false };
    entries.set(name, entry);
    return () => { if (entries.get(name) === entry) entries.delete(name); };
  }

  async function read(actor: Actor, expected?: string): Promise<LiveAnswerBinding | undefined> {
    const entry = entries.get(actor.name);
    if (!entry || !actor.uid) return;
    const { runId, taskId, scope } = entry.exchange.attempt;
    if (expected !== undefined && expected !== runId) return;
    const run = await runs.get(runId);
    if (!run || run.runId !== runId || run.taskId !== taskId || run.sessionId || run.reviewScope || run.sourceCache ||
        run.targetSha !== scope.headSha || run.actor.atespace !== actor.atespace || run.actor.name !== actor.name ||
        run.progress.actorUid !== actor.uid || !["starting", "running"].includes(run.progress.state) ||
        entries.get(actor.name) !== entry || entry.exchange.signal.aborted || Date.parse(entry.exchange.deadline) <= Date.now() ||
        (entry.actor && !isDeepStrictEqual(entry.actor, actor))) return;
    entry.actor ??= { ...actor };
    return { kind: "terminal", actor: { ...entry.actor }, runId, deadline: entry.exchange.deadline,
      signal: entry.exchange.signal, gitlabUserId: scope.gitlabUserId,
      projectId: scope.projectId, credentialId: scope.credentialId, model: CODEX_EVIDENCE_MODEL, method: "oauth",
      publicKey: entry.publicKey, inputSha256: entry.publicKey && entry.exchange.inputSha256,
      consumed: entry.consumed, staged: entry.staged };
  }

  async function lookup(binding: LiveAnswerBinding) {
    const entry = entries.get(binding.actor.name);
    if (entry && isDeepStrictEqual(binding, await read(binding.actor, binding.runId)) &&
        entries.get(binding.actor.name) === entry) return entry;
  }

  return {
    register, read,
    async input(binding: LiveAnswerBinding) {
      const entry = await lookup(binding);
      if (!entry || entry.consumed || entry.staged) return;
      const prompt = await entry.exchange.input();
      if (prompt && await lookup(binding) === entry) return { prompt, inputSha256: entry.exchange.inputSha256 };
    },
    async bind(binding: LiveAnswerBinding, key: string, digest: string) {
      const entry = await lookup(binding);
      if (!entry || entry.consumed || entry.staged || !isManagerPublicKey(key) ||
          digest !== entry.exchange.inputSha256 || (entry.publicKey && entry.publicKey !== key)) return false;
      entry.publicKey = key;
      return true;
    },
    async consume(binding: LiveAnswerBinding) {
      const entry = await lookup(binding);
      if (!entry || !binding.inputSha256 || entry.consumed || entry.staged ||
          !await entry.exchange.consume(binding.inputSha256)) return false;
      entry.consumed = true;
      return true;
    },
    async stage(binding: LiveAnswerBinding, answer: string | null) {
      const entry = await lookup(binding);
      if (!entry || !binding.inputSha256 || (answer !== null && !entry.consumed) ||
          !await entry.exchange.stage(binding.inputSha256, answer)) return false;
      entry.staged = true;
      return true;
    },
  };
}
