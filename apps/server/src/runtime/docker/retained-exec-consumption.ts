import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { SecretRedactor } from "@ci-agent/shared";
import type { PrismaTaskStoreClient, PrismaTaskStoreTransactionClient } from "../../prisma-store.ts";
import type { DockerRetainedExecutionIntent } from "../../store.ts";
import type { createRetainedExecReceipts } from "./retained-exec-receipt.ts";

type OutputStream = "stdout" | "stderr";

/** Every Engine stream owns its Unicode state. Flush only after attached EOF. */
export function createRetainedExecTextDecoder(emit: (source: OutputStream, text: string) => void) {
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  return {
    write(source: OutputStream, chunk: Buffer) {
      const text = decoders[source].write(chunk);
      if (text) emit(source, text);
    },
    end() {
      for (const source of ["stdout", "stderr"] as const) {
        const text = decoders[source].end();
        if (text) emit(source, text);
      }
    },
  };
}

interface RecoveredOutput {
  receiptDigest: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Apply only database work in the callback. A rollback must leave the
 * receipt available to a later owner. Remote reporting runs after commit. */
export async function consumeRetainedExecReceipt(input: {
  db: Pick<PrismaTaskStoreClient, "$transaction">;
  receipts: Pick<ReturnType<typeof createRetainedExecReceipts>, "read">;
  intent: DockerRetainedExecutionIntent & { execId: string; commandHash: string };
  runOwner: string;
  assertHeld: () => Promise<void>;
  redactor: Pick<SecretRedactor, "redact">;
  apply(tx: PrismaTaskStoreTransactionClient, result: RecoveredOutput): Promise<void>;
}): Promise<"pending" | "applied" | "fenced"> {
  const { db, intent, runOwner } = input;
  const proof = await input.receipts.read({
    taskId: intent.taskId, originalOwner: intent.runOwner, containerId: intent.containerId, imageId: intent.imageId,
    execId: intent.execId, commandHash: intent.commandHash, workspacePath: intent.workspacePath, headSha: intent.headSha,
  }, input.assertHeld);
  if (!proof) return "pending";

  const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
  const receiptDigest = digest(JSON.stringify([intent.execId, proof.exitCode, digest(proof.stdout), digest(proof.stderr)]));
  // The complete stream is available here, so redaction also sees secrets split
  // across any two observed Engine frames. No raw output enters the transaction.
  const output = { receiptDigest, exitCode: proof.exitCode, stdout: input.redactor.redact(proof.stdout.toString("utf8")),
    stderr: input.redactor.redact(proof.stderr.toString("utf8")) };
  const expected = JSON.stringify(intent);
  const mark = JSON.stringify({ receiptDigest, exitCode: proof.exitCode });
  return db.$transaction<"applied" | "fenced">(async tx => {
    const [claim] = await tx.$queryRaw<Array<{ deadline: Date }>>`UPDATE "Task"
      SET "dockerRetainedExecutionJson" = "dockerRetainedExecutionJson" || jsonb_build_object('consumed', ${mark}::jsonb)
      WHERE id = ${intent.taskId} AND status = 'RUNNING' AND "workerPhase" = 'EXECUTING'
        AND "runOwner" = ${runOwner} AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND "containerId" = ${intent.containerName} AND "workspacePath" = ${intent.workspacePath} AND "headSha" = ${intent.headSha}
        AND "runnerExecutionJson" IS NULL AND "dockerRetainedExecutionJson" = ${expected}::jsonb
        AND NOT ("dockerRetainedExecutionJson" ? 'consumed')
      RETURNING "runClaimUntil" AS deadline`;
    if (!claim) return "fenced";
    await input.apply(tx, output);
    const [clock] = await tx.$queryRaw<Array<{ active: boolean }>>`SELECT ${claim.deadline}::timestamp > (clock_timestamp() AT TIME ZONE 'UTC') AS active`;
    if (!clock?.active) throw new Error("Worker lease expired before retained Docker receipt commit");
    return "applied";
  });
}
