import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { SecretRedactor } from "@ci-agent/shared";
import { finalizeMergeRequestReviewInTransaction, type PrismaTaskStoreClient, type PrismaTaskStoreTransactionClient } from "../../prisma-store.ts";
import type {
  DockerRetainedExecutionIntent, FinalizeMergeRequestReviewTaskInput, FinalizeMergeRequestReviewTaskResult,
} from "../../store.ts";
import { withTransactionRetry } from "../../transaction-retry.ts";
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

interface ReceiptConsumption {
  db: Pick<PrismaTaskStoreClient, "$transaction">;
  receipts: Pick<ReturnType<typeof createRetainedExecReceipts>, "read">;
  intent: DockerRetainedExecutionIntent & { execId: string; commandHash: string };
  runOwner: string;
  assertHeld: () => Promise<void>;
  redactor: Pick<SecretRedactor, "redact">;
  apply(tx: PrismaTaskStoreTransactionClient, result: RecoveredOutput, finalized?: FinalizeMergeRequestReviewTaskResult): Promise<void>;
}

type FinalizeReview = Omit<FinalizeMergeRequestReviewTaskInput, "taskId" | "runOwner">;
type FinalizedReceipt = { status: "applied"; finalized: FinalizeMergeRequestReviewTaskResult };
type ReceiptResult = "pending" | "fenced" | "applied";

/** The callback only writes database state. On rollback, neither the receipt
 * consumption nor finalization is visible. External reporting starts after commit. */
export function consumeRetainedExecReceipt(input: ReceiptConsumption & { finalizeReview: FinalizeReview }):
  Promise<"pending" | "fenced" | FinalizedReceipt>;
export function consumeRetainedExecReceipt(input: ReceiptConsumption & { finalizeReview?: never }): Promise<ReceiptResult>;
export async function consumeRetainedExecReceipt(input: ReceiptConsumption & { finalizeReview?: FinalizeReview }):
  Promise<ReceiptResult | FinalizedReceipt> {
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
  return withTransactionRetry(() => db.$transaction<"applied" | "fenced" | FinalizedReceipt>(async tx => {
    const [claim] = await tx.$queryRaw<Array<{ deadline: Date }>>`UPDATE "Task"
      SET "dockerRetainedExecutionJson" = "dockerRetainedExecutionJson" || jsonb_build_object('consumed', ${mark}::jsonb)
      WHERE id = ${intent.taskId} AND status = 'RUNNING' AND "workerPhase" = 'EXECUTING'
        AND "runOwner" = ${runOwner} AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND "containerId" = ${intent.containerName} AND "workspacePath" = ${intent.workspacePath} AND "headSha" = ${intent.headSha}
        AND "runnerExecutionJson" IS NULL AND "dockerRetainedExecutionJson" = ${expected}::jsonb
        AND NOT ("dockerRetainedExecutionJson" ? 'consumed')
      RETURNING "runClaimUntil" AS deadline`;
    if (!claim) return "fenced";
    const finalized = input.finalizeReview && await finalizeMergeRequestReviewInTransaction(tx, {
      ...input.finalizeReview, taskId: intent.taskId, runOwner,
    });
    await input.apply(tx, output, finalized);
    const [clock] = await tx.$queryRaw<Array<{ active: boolean }>>`SELECT ${claim.deadline}::timestamp > (clock_timestamp() AT TIME ZONE 'UTC') AS active`;
    if (!clock?.active) throw new Error("Worker lease expired before retained Docker receipt commit");
    return finalized ? { status: "applied", finalized } : "applied";
  }, { isolationLevel: "Serializable" }));
}
