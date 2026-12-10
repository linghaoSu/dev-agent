import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import type { AxClient } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { AxExecutionUpload } from "@ci-agent/runner/src/ax/execution.ts";
import { answerAxApprovedTurn, type AxOwnedQuestionSession } from "./codex-approved-turn.ts";
import { startAxCodexGuestRelay, startAxCodexWorkspaceExecutorRelay } from "./codex-guest-relay.ts";
import { createAxCodexSessionPolicy } from "./codex-session-policy.ts";
import { startAxCodexSessionWebSocketBridge } from "./codex-session-websocket.ts";
import { startAxCredentialAppServer, verifyAxRunningCredentialGuest } from "./credential-guest.ts";
import { ownedAxSessionRuntime, readAxSessionCheckpoint } from "./runtime.ts";
import { AX_PAIRED_SHUTDOWN_MS } from "./paired-cleanup.ts";

export type AxPairedQuestionOwner = AxOwnedQuestionSession & { runOwner: string };

/** Both byte streams are scoped to the same owned Session and stop at its input deadline. */
export async function startAxPairedTransport(input: {
  db: PrismaClient; client: AxClient; guest: AxGuestClient; claim: Parameters<typeof ownedAxSessionRuntime>[1];
  workspace: string; threadId?: string; credentialId: string; upload: AxExecutionUpload;
  reservation?: { key: string; token: string }; deadline: number; signal: AbortSignal;
}) {
  const { db, claim, client, guest, deadline, upload } = input;
  const timeoutMs = Math.floor(deadline - Date.now());
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("AX Session is closed or expired");
  const lifecycle = new AbortController();
  const signal = AbortSignal.any([input.signal, lifecycle.signal, AbortSignal.timeout(timeoutMs)]);
  const options = { db, claim, client, guest, timeoutMs, signal };
  const relays: Array<() => Promise<unknown>> = [];
  let closePromise: Promise<void> | undefined;
  const close = () => closePromise ??= (async () => {
    lifecycle.abort();
    await Promise.allSettled(relays.map(stop => stop()));
  })();
  try {
    const executor = await startAxCodexWorkspaceExecutorRelay({ ...options, workspace: input.workspace });
    relays.push(executor.close);
    const server = await startAxCredentialAppServer({ ...options, upload, reservation: input.reservation,
      timeoutMs: Math.floor(deadline - Date.now()) + AX_PAIRED_SHUTDOWN_MS });
    const credential = await startAxCodexGuestRelay({ ...options, role: "app-server" });
    relays.push(credential.close);
    const terminal = await startAxCodexGuestRelay({ ...options, role: "workspace" });
    relays.push(terminal.close);
    const recentTurns = new Map<string, string>();
    const policy = createAxCodexSessionPolicy({ workspace: input.workspace, executorId: "remote", threadId: input.threadId,
      assertOwner: async () => {
        signal.throwIfAborted();
        await ownedAxSessionRuntime(db, claim, true);
        if (Date.now() >= deadline) throw new Error("AX Session is closed or expired");
      },
      allowWorkspaceTrust: true, projectTrust: async () => undefined, requirements: async () => null,
      onCompletedTurn: (threadId, turnId) => {
        recentTurns.set(turnId, threadId);
        if (recentTurns.size > 8) recentTurns.delete(recentTurns.keys().next().value!);
      },
    });
    const bridge = await startAxCodexSessionWebSocketBridge({ workspace: terminal.stream, credential: credential.stream, policy, signal });
    const startup = setTimeout(() => { void close(); }, 30_000);
    startup.unref();
    void bridge.connected.finally(() => clearTimeout(startup)).catch(() => {});
    const registerQuestion = (allowText: (text: string) => boolean): AxPairedQuestionOwner => {
      const assertOwned = async () => {
        await policy.assertOwner();
        const current = readAxSessionCheckpoint((await ownedAxSessionRuntime(db, claim, true)).checkpointJson);
        const pair = current.credentialGuest;
        if (current.phase !== "running" || pair?.phase !== "ready" || pair.appServer?.phase !== "running" ||
            !isDeepStrictEqual(pair.appServer.execution, server.execution)) throw new Error("AX question changed its native execution");
        await verifyAxRunningCredentialGuest(client, pair, signal);
        await policy.assertOwner();
      };
      return { ...claim, credentialId: input.credentialId, assertOwned,
        latestCompletedTurn: () => signal.aborted ? undefined : [...recentTurns.keys()].at(-1),
        hasCompletedTurn: turnId => !signal.aborted && recentTurns.has(turnId),
        async answer(turnId, question, assertAuthorization, workerSignal, projectPrompt, outputLocale) {
          const threadId = recentTurns.get(turnId);
          if (!threadId || signal.aborted) return;
          const authorized = async () => { await assertAuthorization(); await policy.assertOwner(); };
          await authorized();
          await assertOwned();
          const askSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000), ...(workerSignal ? [workerSignal] : [])]);
          const peer = await startAxCodexGuestRelay({ ...options, signal: askSignal, timeoutMs: 30_000, role: "app-server" });
          try { return await answerAxApprovedTurn({ stream: peer.stream, signal: askSignal, threadId, turnId, question,
            assertAuthorization: authorized, allowText, projectPrompt, outputLocale }); }
          finally { await peer.close(); }
        },
      };
    };
    return { execution: server.execution, connected: bridge.connected, close, registerQuestion };
  } catch (error) {
    await close();
    throw error;
  }
}
