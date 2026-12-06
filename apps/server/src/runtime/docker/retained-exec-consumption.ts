import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { SecretRedactor } from "@ci-agent/shared";
import type { AppliedReviewExecutionReceipt, ReviewExecutionReceiptResult } from "../../ports/task-execution-recovery.ts";
import { finalizeMergeRequestReviewInTransaction, type PrismaTaskStoreClient, type PrismaTaskStoreTransactionClient } from "../../prisma-store.ts";
import type {
  DockerRetainedExecutionIntent, FinalizeMergeRequestReviewTaskInput, FinalizeMergeRequestReviewTaskResult,
} from "../../store.ts";
import { withTransactionRetry } from "../../transaction-retry.ts";
import type { createRetainedExecReceipts } from "./retained-exec-receipt.ts";
import { encodeRetainedReviewTranscript } from "./retained-review-transcript.ts";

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

type FinalizeReview = Omit<FinalizeMergeRequestReviewTaskInput, "taskId" | "runOwner"> & { generation: number };
type FinalizeFromExit = Pick<FinalizeReview, "generation" | "completedAt"> & { status: "FROM_EXIT" };
type ReceiptResult = "pending" | "fenced" | "applied";

/** The callback only writes database state. On rollback, neither the receipt
 * consumption nor finalization is visible. External reporting starts after commit. */
export function consumeRetainedExecReceipt(input: ReceiptConsumption & { finalizeReview: FinalizeReview | FinalizeFromExit }):
  Promise<ReviewExecutionReceiptResult>;
export function consumeRetainedExecReceipt(input: ReceiptConsumption & { finalizeReview?: never }): Promise<ReceiptResult>;
export async function consumeRetainedExecReceipt(input: ReceiptConsumption & { finalizeReview?: FinalizeReview | FinalizeFromExit }):
  Promise<ReceiptResult | AppliedReviewExecutionReceipt> {
  const { db, intent, runOwner } = input;
  const proof = await input.receipts.read({
    taskId: intent.taskId, originalOwner: intent.runOwner, containerId: intent.containerId, imageId: intent.imageId,
    execId: intent.execId, commandHash: intent.commandHash, workspacePath: intent.workspacePath, headSha: intent.headSha,
  }, input.assertHeld);
  if (!proof) return "pending";
  const request = input.finalizeReview;
  const finalizeReview: FinalizeReview | undefined = request?.status === "FROM_EXIT"
    ? { generation: request.generation, completedAt: request.completedAt,
      ...(proof.exitCode === 0 ? { status: "COMPLETED" } :
        { status: "FAILED", errorMessage: `Agent exited with code ${proof.exitCode}` }) }
    : request;
  if (finalizeReview && (!Number.isSafeInteger(finalizeReview.generation) || finalizeReview.generation < 1 ||
      (proof.exitCode !== 0 && finalizeReview.status === "COMPLETED"))) return "fenced";

  const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
  const receiptDigest = digest(JSON.stringify([intent.execId, proof.exitCode, digest(proof.stdout), digest(proof.stderr)]));
  // The complete stream is available here, so redaction also sees secrets split
  // across any two observed Engine frames. No raw output enters the transaction.
  const output = { receiptDigest, exitCode: proof.exitCode, stdout: input.redactor.redact(proof.stdout.toString("utf8")),
    stderr: input.redactor.redact(proof.stderr.toString("utf8")) };
  const transcript = finalizeReview?.status === "COMPLETED" ? encodeRetainedReviewTranscript(output) : undefined;
  if (finalizeReview?.status === "COMPLETED" && !transcript) return "fenced";
  const expected = JSON.stringify(intent);
  const mark = JSON.stringify({ receiptDigest, exitCode: proof.exitCode });
  return withTransactionRetry(() => db.$transaction<"applied" | "fenced" | AppliedReviewExecutionReceipt>(async tx => {
    if (finalizeReview) {
      // Lock the bound Task before its lifecycle, as finalization writes them.
      // A missing or replaced lifecycle must never be recreated by recovery.
      // Legacy task rows belong to generation one.
      const [eligible] = await tx.$queryRaw<Array<{ id: string }>>`
        WITH original_task AS MATERIALIZED (
          SELECT id, "projectId", "mergeRequestIid", COALESCE(generation, 1) AS generation FROM "Task"
          WHERE id = ${intent.taskId} AND COALESCE(generation, 1) = ${finalizeReview.generation}
            AND trigger = 'SLASH_REVIEW' AND agent = 'codex' AND "mergeRequestIid" IS NOT NULL
            AND NOT "privateReviewQuestion" AND jsonb_typeof("payloadJson") = 'object'
            AND ("payloadJson"->>'runnerRoute' = 'docker' OR NOT ("payloadJson" ? 'runnerRoute'))
            AND ("payloadJson"#>>'{runnerSandbox,backend}') IS DISTINCT FROM 'ax'
            AND NOT ("payloadJson" ? 'runnerControlledBackend')
          FOR UPDATE
        )
        SELECT task.id FROM original_task AS task JOIN "MergeRequestLifecycle" AS lifecycle
          ON lifecycle."projectId" = task."projectId" AND lifecycle."mergeRequestIid" = task."mergeRequestIid"
        WHERE lifecycle.status = 'OPEN' AND lifecycle.generation = task.generation
        FOR UPDATE OF lifecycle`;
      if (!eligible) return "fenced";
    }
    const [claim] = await tx.$queryRaw<Array<{ deadline: Date }>>`UPDATE "Task"
      SET "dockerRetainedExecutionJson" = "dockerRetainedExecutionJson" || jsonb_build_object('consumed', ${mark}::jsonb)
      WHERE id = ${intent.taskId} AND status = 'RUNNING' AND "workerPhase" = 'EXECUTING'
        AND "runOwner" = ${runOwner} AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND "containerId" = ${intent.containerName} AND "workspacePath" = ${intent.workspacePath} AND "headSha" = ${intent.headSha}
        AND "runnerExecutionJson" IS NULL AND "dockerRetainedExecutionJson" = ${expected}::jsonb
        AND NOT ("dockerRetainedExecutionJson" ? 'consumed')
      RETURNING "runClaimUntil" AS deadline`;
    if (!claim) return "fenced";
    const finalized = finalizeReview && await finalizeMergeRequestReviewInTransaction(tx, {
      taskId: intent.taskId, runOwner, status: finalizeReview.status,
      completedAt: finalizeReview.completedAt, errorMessage: finalizeReview.errorMessage,
    });
    if (finalized?.task.status === "COMPLETED" && finalized.shouldReport && finalizeReview && transcript) {
      await tx.$queryRaw`INSERT INTO "DockerRetainedReviewTranscript" ("taskId", generation, "headSha", "receiptDigest", stdout, stderr)
        VALUES (${intent.taskId}, ${finalizeReview.generation}::integer, ${intent.headSha}, ${receiptDigest}, ${transcript.stdout}, ${transcript.stderr})
        RETURNING "taskId"`;
    }
    await input.apply(tx, output, finalized);
    const [clock] = await tx.$queryRaw<Array<{ active: boolean }>>`SELECT ${claim.deadline}::timestamp > (clock_timestamp() AT TIME ZONE 'UTC') AS active`;
    if (!clock?.active) throw new Error("Worker lease expired before retained Docker receipt commit");
    return finalized ? { status: "applied", finalized } : "applied";
  }, { isolationLevel: "Serializable" }));
}
