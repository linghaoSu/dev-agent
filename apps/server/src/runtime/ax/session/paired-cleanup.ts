import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import type { RunnerExecutionCheckpoint } from "@ci-agent/shared";
import type { AxClient } from "@ci-agent/runner/src/ax/client.ts";
import { readAxExecutionReceipt } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { assertAxBorrowedTask, retireAxBorrowedSessionGuest } from "./borrowed-retirement.ts";
import { verifyAxRunningCredentialGuest } from "./credential-guest.ts";
import { checkpointAxSessionRuntime, ownedClosedAxSessionRuntime, readAxSessionCheckpoint, type AxSessionCheckpoint } from "./runtime.ts";
import { AX_PAIRED_SHUTDOWN_MS } from "./paired-transport.ts";

/** Verify an exact final result before retiring either Guest. A stopped native RPC without a sealed result keeps both fences. */
export async function settleAxPairedSession(input: {
  db: PrismaClient; claim: Parameters<typeof ownedClosedAxSessionRuntime>[1]; client: AxClient; guest: AxGuestClient;
  settleCredential(appServer?: RunnerExecutionCheckpoint): Promise<void>;
  releaseWriter(checkpoint: AxSessionCheckpoint): Promise<void>;
  revoke(): Promise<unknown>;
}) {
  const { db, claim, client, guest } = input;
  const read = async () => readAxSessionCheckpoint((await ownedClosedAxSessionRuntime(db, claim)).checkpointJson);
  let saved = await read();
  const assertOwned = async () => {
    if (!isDeepStrictEqual(await read(), saved)) throw new Error("AX paired Session cleanup checkpoint changed");
  };
  const save = async (patch: Partial<AxSessionCheckpoint>) => {
    await assertOwned();
    saved = readAxSessionCheckpoint((await checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
      ...saved, ...patch, revision: saved.revision + 1,
    } })).checkpointJson);
  };
  const borrowed = saved.borrowedWorkspace;
  if (!borrowed?.actorUid || !saved.sandboxTaskGeneration) throw new Error("AX paired Session has no original Workspace binding");
  const workspace = { task: saved.execution.task, template: borrowed.template, generation: saved.sandboxTaskGeneration, actorUid: borrowed.actorUid };
  const exactExit = async (stage: RunnerExecutionCheckpoint, verify: () => Promise<unknown>) => {
    if (stage.phase === "prepared" || stage.phase === "exited") return stage;
    await verify();
    const { execution, processId } = stage;
    let result = await readAxExecutionReceipt(guest, execution);
    if (!result && processId) {
      await assertOwned();
      const process = await guest.getProcess(execution.task, processId);
      if (process.processId !== processId || !isDeepStrictEqual(process.command,
          ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash])) {
        throw new Error("AX paired Session process binding changed");
      }
      const stopped = process.state === "PROCESS_STATE_EXITED" ? process
        : await guest.stopProcess(execution.task, processId, AX_PAIRED_SHUTDOWN_MS);
      result = await readAxExecutionReceipt(guest, execution);
      if (!result || stopped.processId !== processId || stopped.state !== "PROCESS_STATE_EXITED" || stopped.exitCode !== result.exitCode) {
        throw new Error("AX paired Session native stop has no matching sealed result");
      }
    }
    if (!result) throw new Error("AX paired Session exit is unconfirmed");
    return { ...stage, phase: "exited" as const, exitCode: result.exitCode };
  };
  const stoppedWorkspace = await exactExit(saved, async () => {
    const native = await client.getTask(workspace.task);
    assertAxBorrowedTask(native, workspace);
    if (native.spec.image !== saved.sandboxImage || !await client.verifyRunningPinnedActor(native)) {
      throw new Error("AX paired Session Workspace Actor changed");
    }
  });
  if (stoppedWorkspace !== saved) await save(stoppedWorkspace);

  let pair = saved.credentialGuest;
  if (pair?.phase === "planned" && !pair.neverCreated) {
    if (await client.getTask(pair.task)) throw new Error("AX paired Session credential Guest creation is unconfirmed");
    await save({ credentialGuest: { ...pair, neverCreated: true } });
    pair = saved.credentialGuest;
  }
  if (pair && !pair.neverCreated && pair.retirement?.phase !== "retired") {
    if (!pair.actorUid || !pair.generation) throw new Error("AX paired Session has no exact credential Actor binding");
    const bound = pair;
    if (bound.appServer) {
      const stage = await exactExit(bound.appServer, () => verifyAxRunningCredentialGuest(client, bound, AbortSignal.timeout(10_000)));
      if (stage !== bound.appServer) await save({ credentialGuest: { ...bound, appServer: { ...stage, revision: stage.revision + 1 } } });
    }
    pair = saved.credentialGuest!;
    if (!pair.retirement) await input.settleCredential(pair.appServer);
    await retireAxBorrowedSessionGuest({ task: pair.task, template: pair.template, actorUid: bound.actorUid!, generation: bound.generation!,
      retirement: pair.retirement, client, assertOwned, save: retirement => save({ credentialGuest: { ...pair!, retirement } }) });
  }
  await retireAxBorrowedSessionGuest({ ...workspace, retirement: borrowed.retirement, client, assertOwned,
    save: retirement => save({ borrowedWorkspace: { ...borrowed, retirement } }) });
  await assertOwned();
  await input.releaseWriter(saved);
  await input.revoke();
  return saved;
}
