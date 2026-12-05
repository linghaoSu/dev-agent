import type { AgentLog, Task } from "@ci-agent/shared";
import type { PrismaTaskStoreClient } from "../../prisma-store.ts";
import { retainedExecOutputLimit } from "./retained-exec-receipt.ts";

type ReviewTask = Pick<Task, "id" | "generation" | "headSha">;
type Transcript = Record<"stdout" | "stderr", string>;

export function encodeRetainedReviewTranscript(output: Transcript) {
  const stdout = Buffer.from(output.stdout), stderr = Buffer.from(output.stderr);
  if (stdout.length + stderr.length > retainedExecOutputLimit) return;
  return { stdout, stderr };
}

/** A consumed result is the complete report source. Missing or mismatched
 * transcript data on that result prevents reporting from partial live logs. */
export async function readRetainedReviewTranscript(
  db: Pick<PrismaTaskStoreClient, "$queryRaw">,
  task: ReviewTask,
): Promise<AgentLog[] | undefined> {
  const [row] = await db.$queryRaw<Array<{
    bound: boolean; stdout: Uint8Array | null; stderr: Uint8Array | null; completedAt: Date | null;
  }>>`SELECT (
      t.status = 'COMPLETED' AND t."reportStatus" IN ('PENDING', 'SENDING', 'RETRY_SCHEDULED')
      AND t."reportableGeneration" = COALESCE(t.generation, 1)
      AND t."reportableGeneration" = ${task.generation ?? 1} AND r.generation = t."reportableGeneration"
      AND t."reportableHeadSha" = t."headSha" AND r."headSha" = t."headSha" AND t."headSha" = ${task.headSha ?? null}
      AND t."dockerRetainedExecutionJson"->>'headSha' = t."headSha"
      AND t."dockerRetainedExecutionJson"->>'taskId' = t.id
      AND t."dockerRetainedExecutionJson"#>'{consumed,exitCode}' = '0'::jsonb
      AND t."dockerRetainedExecutionJson"#>>'{consumed,receiptDigest}' = r."receiptDigest"
      ) IS TRUE AS bound,
      r.stdout, r.stderr, t."completedAt"
    FROM "Task" t LEFT JOIN "DockerRetainedReviewTranscript" r ON r."taskId" = t.id
    WHERE t.id = ${task.id} AND t."dockerRetainedExecutionJson" ? 'consumed'`;
  if (!row) return undefined;
  const { completedAt, stdout, stderr } = row;
  if (!row.bound || !completedAt || stdout === null || stderr === null) {
    throw new Error("Retained Docker review transcript is missing or has changed");
  }
  if (stdout.byteLength + stderr.byteLength > retainedExecOutputLimit) {
    throw new Error("Retained Docker review transcript is invalid");
  }
  // Report-only inputs. Live AgentLog rows and their token accounting stay separate.
  const timestamp = completedAt.toISOString();
  return (["stdout", "stderr"] as const).map((stream) => ({
    id: `retained-review-${task.id}-${stream}`,
    taskId: task.id,
    stream,
    message: Buffer.from(stream === "stdout" ? stdout : stderr).toString("utf8"),
    timestamp,
  }));
}
