import { Prisma, type PrismaClient } from "@prisma/client";
import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { axExecutionDirectory, planAxExecution, readAxExecutionReceipt, validateAxExecution, type AxExecution, type AxExecutionUpload } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient, AxProcess } from "@ci-agent/runner/src/ax/guest.ts";

import { AX_WORKSPACE_ROOT } from "../runtime/ax/workspace/ax-workspace.ts";
import { AX_TOOL_MAX_FILES, AX_TOOL_OUTPUT_READ_TIMEOUT_MS, AX_TOOL_REQUEST_MAX_BYTES, retryableGuestRead, toolBridgeCommand } from "./ax-tool-bridge.ts";
import type { AxToolSandboxScope, AxToolSandboxUse } from "./ax-tool-sandbox-store.ts";

const MAX_TOOL_TIMEOUT_MS = 2_147_483_647;
const TOOL_RESULT_GRACE_MS = AX_TOOL_MAX_FILES * 2 * AX_TOOL_OUTPUT_READ_TIMEOUT_MS + 40_000;

type ToolInvocation =
  | { phase: "starting"; execution: AxExecution }
  | { phase: "running"; execution: AxExecution; processId: string }
  | { phase: "exited"; execution: AxExecution; processId?: string; exitCode: number; outputLimitExceeded?: true };

function ownerFilter(use: AxToolSandboxUse) {
  return { atespace: use.atespace, scopeKey: use.scopeKey, name: use.name, owner: use.owner, phase: "IN_USE" as const };
}

function json(state: ToolInvocation) {
  return state as unknown as Prisma.InputJsonValue;
}

function assertToolExecution(use: AxToolSandboxUse, execution: AxExecution): void {
  validateAxExecution(execution);
  const id = `tool-${use.owner}`;
  const directory = axExecutionDirectory(`${AX_WORKSPACE_ROOT}/state`, id);
  const prefix = `${directory}/inputs/`;
  if (execution.task.atespace !== use.atespace || execution.task.name !== use.name ||
      execution.executionId !== id || execution.directory !== directory ||
      !execution.requestPath.startsWith(prefix) ||
      !/^[a-f0-9-]{36}\/request\.json$/.test(execution.requestPath.slice(prefix.length))) {
    throw new Error("AX tool execution differs from its durable owner");
  }
}

export function planAxToolExecution(use: AxToolSandboxUse, command: readonly string[]): AxExecutionUpload {
  const workspace = `${AX_WORKSPACE_ROOT}/state`;
  const executionId = `tool-${use.owner}`;
  const upload = planAxExecution({ atespace: use.atespace, name: use.name }, {
    workspace, executionId, cwd: `${axExecutionDirectory(workspace, executionId)}/inputs`, command: [...command],
  });
  if (Buffer.byteLength(upload.request) > AX_TOOL_REQUEST_MAX_BYTES) throw new Error("AX tool request exceeds its limit");
  return upload;
}

function assertToolUpload(use: AxToolSandboxUse, upload: AxExecutionUpload): void {
  assertToolExecution(use, upload.execution);
  if (Buffer.byteLength(upload.request) > AX_TOOL_REQUEST_MAX_BYTES) throw new Error("AX tool request exceeds its limit");
  const request = JSON.parse(upload.request);
  if (!Array.isArray(request?.command)) throw new Error("Invalid AX tool request command");
  // Reuse the planner's canonical shape. Generic agent-only fields, even if
  // empty, are excluded, and the hash must name these exact request bytes.
  const expected = planAxToolExecution(use, request.command);
  if (upload.request !== expected.request || upload.execution.requestHash !== expected.execution.requestHash ||
      upload.prompt !== undefined || upload.socksProxy !== undefined) throw new Error("AX tool request differs from its dedicated plan");
}

/**
 * A tool dispatch is journaled before StartProcess. An unknown reply leaves
 * its unique execution identity here; only a matching bridge receipt can
 * settle that operation. The journal never stores command inputs or outputs.
 */
export class AxToolSandboxInvocation {
  constructor(private readonly db: Pick<PrismaClient, "$queryRaw" | "axToolSandbox">) {}

  async start(
    use: AxToolSandboxUse,
    upload: AxExecutionUpload,
    guest: Pick<AxGuestClient, "startProcess">,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TOOL_TIMEOUT_MS) throw new Error("Invalid AX tool timeout");
    assertToolUpload(use, upload);
    const { execution } = upload;
    await this.begin(use, execution, timeoutMs);
    if (signal?.aborted) {
      const cleared = await this.db.axToolSandbox.updateMany({
        where: { ...ownerFilter(use), invocationJson: { equals: json({ phase: "starting", execution }) } },
        data: { invocationJson: Prisma.DbNull },
      });
      if (cleared.count !== 1) throw new Error("AX tool unsent start could not be cleared", { cause: signal.reason });
      signal.throwIfAborted();
    }
    const started = await guest.startProcess(execution.task, {
      command: toolBridgeCommand(execution),
      cwd: execution.directory, timeoutMs,
    }, signal);
    await this.running(use, execution, started.processId);
    return started.processId;
  }

  /** Fence preparation before its first Guest RPC. The sweep can delete this
   * exact generation after expiry while no tool invocation has been sent. */
  async beginCheckout(use: AxToolSandboxUse, timeoutMs: number): Promise<void> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("Invalid AX tool checkout timeout");
    const [saved] = await this.db.$queryRaw<Array<{ saved: boolean }>>`
      UPDATE "AxToolSandbox" SET "probeAfter" = (clock_timestamp() AT TIME ZONE 'UTC') + ${timeoutMs} * INTERVAL '1 millisecond'
      WHERE "atespace" = ${use.atespace} AND "scopeKey" = ${use.scopeKey} AND "name" = ${use.name}
        AND "owner" = ${use.owner} AND "phase" = 'IN_USE' AND "invocationJson" IS NULL AND "probeAfter" IS NULL
      RETURNING true AS "saved"
    `;
    if (!saved) throw new Error("AX tool checkout requires its current owner");
  }

  private async begin(use: AxToolSandboxUse, execution: AxExecution, timeoutMs: number): Promise<void> {
    // The current owner can still collect results after the tool exits.
    const recoverAfterMs = timeoutMs + TOOL_RESULT_GRACE_MS;
    const [saved] = await this.db.$queryRaw<Array<{ saved: boolean }>>`
      UPDATE "AxToolSandbox" SET "invocationJson" = ${JSON.stringify({ phase: "starting", execution })}::jsonb,
        "probeAfter" = (clock_timestamp() AT TIME ZONE 'UTC') + ${recoverAfterMs} * INTERVAL '1 millisecond',
        "legacyExitProbe" = NULL
      WHERE "atespace" = ${use.atespace} AND "scopeKey" = ${use.scopeKey} AND "name" = ${use.name}
        AND "owner" = ${use.owner} AND "phase" = 'IN_USE' AND "invocationJson" IS NULL
        AND ("probeAfter" IS NULL OR "probeAfter" > (clock_timestamp() AT TIME ZONE 'UTC'))
      RETURNING true AS "saved"
    `;
    if (!saved) throw new Error("AX tool start requires its current owner and a new invocation");
  }

  private async running(use: AxToolSandboxUse, execution: AxExecution, processId: string): Promise<void> {
    if (!processId || processId.includes("\0")) throw new Error("Invalid AX tool process identity");
    if (await this.advance(use, { phase: "starting", execution }, { phase: "running", execution, processId })) return;
    // A concurrent reader can recover a matching receipt before this process
    // finishes recording the Start acknowledgement. That is still this run.
    if (await this.exitState(use, execution, processId)) return;
    throw new Error("AX tool start acknowledgement no longer matches its durable owner");
  }

  /** Recovery needs the scope only. It observes a receipt without transferring ownership or releasing the sandbox. */
  async recover(scope: AxToolSandboxScope | AxToolSandboxUse, guest: Pick<AxGuestClient, "readFile">, signal?: AbortSignal): Promise<
    { status: "missing" | "preparing" | "unconfirmed" } | { status: "exited"; exitCode: number; outputLimitExceeded?: true }
  > {
    const row = await this.db.axToolSandbox.findFirst({
      where: "owner" in scope ? ownerFilter(scope) : { atespace: scope.atespace, scopeKey: scope.scopeKey, phase: "IN_USE" },
      select: { name: true, owner: true, invocationJson: true },
    });
    if (!row) return { status: "missing" };
    if (!row.invocationJson) return { status: "preparing" };
    if (!row.owner) throw new Error("AX tool invocation has no durable owner");
    const use = { ...scope, name: row.name, owner: row.owner };
    const state = row.invocationJson as unknown as ToolInvocation;
    assertToolExecution(use, state.execution);
    if (state.phase === "exited") return { status: "exited", exitCode: state.exitCode, ...(state.outputLimitExceeded ? { outputLimitExceeded: true } : {}) };
    if (state.phase !== "starting" && state.phase !== "running") throw new Error("AX tool invocation has an invalid phase");
    const receipt = await readAxExecutionReceipt(guest, state.execution, signal);
    if (!receipt) return { status: "unconfirmed" };
    const next: ToolInvocation = { ...state, phase: "exited", ...receipt };
    if (!await this.advance(use, state, next)) {
      const committed = await this.exitState(use, state.execution, next.processId);
      if (!committed || committed.exitCode !== receipt.exitCode || committed.outputLimitExceeded !== receipt.outputLimitExceeded) {
        return { status: "unconfirmed" };
      }
    }
    return { status: "exited", ...receipt };
  }

  /** A stale time permits inspection only. Retirement still requires an exact tool exit. */
  async recoverExpired(
    atespace: string,
    guest: Pick<AxGuestClient, "readFile" | "getProcess">,
    options: { limit: number; retryDelayMs: number; signal: AbortSignal; onError(ref: AxTaskRef, error: unknown): void },
  ): Promise<void> {
    const { limit, retryDelayMs, signal, onError } = options;
    signal.throwIfAborted();
    const candidates = await this.db.$queryRaw<Array<AxToolSandboxUse & { probeAfter: Date | null; legacyExitProbe: boolean | null }>>`
      SELECT "atespace", "scopeKey", "name", "owner", "probeAfter", "legacyExitProbe" FROM "AxToolSandbox"
      WHERE "atespace" = ${atespace} AND "phase" = 'IN_USE' AND "owner" IS NOT NULL
        AND "invocationJson" IS NOT NULL AND ("probeAfter" IS NULL OR "probeAfter" <= (clock_timestamp() AT TIME ZONE 'UTC'))
      ORDER BY "probeAfter" NULLS FIRST, "scopeKey" LIMIT ${limit}`;
    for (const { probeAfter, legacyExitProbe, ...use } of candidates) {
      signal.throwIfAborted();
      try {
        // Old writers have no deadline. Only a confirmed exit starts their
        // full output grace period. Until then probe at the usual cadence.
        const legacy = probeAfter === null || legacyExitProbe === true;
        const [row] = await this.db.$queryRaw<Array<{ invocationJson: Prisma.JsonValue; probeAfter: Date }>>`
          UPDATE "AxToolSandbox"
          SET "probeAfter" = (clock_timestamp() AT TIME ZONE 'UTC') + ${retryDelayMs} * INTERVAL '1 millisecond',
            "legacyExitProbe" = CASE WHEN ${legacy} THEN TRUE ELSE NULL END
          WHERE "atespace" = ${use.atespace} AND "scopeKey" = ${use.scopeKey} AND "name" = ${use.name}
            AND "owner" = ${use.owner} AND "phase" = 'IN_USE' AND "invocationJson" IS NOT NULL
            AND "probeAfter" IS NOT DISTINCT FROM ${probeAfter}
            AND "legacyExitProbe" IS NOT DISTINCT FROM ${legacyExitProbe}
          RETURNING "invocationJson", "probeAfter"`;
        if (!row) continue;
        const state = row.invocationJson as unknown as ToolInvocation;
        assertToolExecution(use, state.execution);
        if (legacy) {
          if (await this.legacyExitConfirmed(state, guest, signal)) {
            signal.throwIfAborted();
            await this.db.$queryRaw`
              UPDATE "AxToolSandbox"
              SET "probeAfter" = (clock_timestamp() AT TIME ZONE 'UTC') + ${TOOL_RESULT_GRACE_MS} * INTERVAL '1 millisecond',
                "legacyExitProbe" = NULL
              WHERE "atespace" = ${use.atespace} AND "scopeKey" = ${use.scopeKey} AND "name" = ${use.name}
                AND "owner" = ${use.owner} AND "phase" = 'IN_USE'
                AND "legacyExitProbe" IS TRUE AND "probeAfter" = ${row.probeAfter}
                AND "invocationJson"->'execution' = ${JSON.stringify(state.execution)}::jsonb
              RETURNING true`;
          }
          continue;
        }
        const recovery = await this.recover(use, guest, signal).catch(error => {
          if (!retryableGuestRead(error)) throw error;
          return { status: "unconfirmed" } as const;
        });
        signal.throwIfAborted();
        if (recovery.status === "exited") {
          await this.retireAfterExit(use, state.execution);
        } else if (recovery.status === "unconfirmed" && state.phase === "running") {
          const terminal = await guest.getProcess(state.execution.task, state.processId, signal);
          signal.throwIfAborted();
          await this.retireUnconfirmed(use, guest, terminal);
        }
      } catch (error) {
        signal.throwIfAborted();
        onError({ name: use.name, atespace: use.atespace }, error);
      }
    }
  }

  private async legacyExitConfirmed(
    state: ToolInvocation, guest: Pick<AxGuestClient, "readFile" | "getProcess">, signal: AbortSignal,
  ): Promise<boolean> {
    if (state.phase === "exited") return true;
    const receipt = await readAxExecutionReceipt(guest, state.execution, signal).catch(error => {
      if (!retryableGuestRead(error)) throw error;
      return undefined;
    });
    if (receipt) return true;
    signal.throwIfAborted();
    if (state.phase !== "running") return false;
    const process = await guest.getProcess(state.execution.task, state.processId, signal);
    return process.processId === state.processId && process.state === "PROCESS_STATE_EXITED";
  }

  private async exitState(use: AxToolSandboxUse, execution: AxExecution, processId?: string) {
    const row = await this.db.axToolSandbox.findFirst({ where: ownerFilter(use), select: { invocationJson: true } });
    const state = row?.invocationJson as unknown as ToolInvocation | undefined;
    if (state?.phase !== "exited") return;
    assertToolExecution(use, state.execution);
    if (state.execution.executionId === execution.executionId && state.execution.requestHash === execution.requestHash &&
        state.execution.requestPath === execution.requestPath && state.execution.directory === execution.directory &&
        (!state.processId || !processId || state.processId === processId)) return state;
  }

  /**
   * The current owner can abandon a terminal process without a durable tool
   * result. The old generation goes straight to retirement because its
   * scratch and descendants have not been cleared for reuse.
   */
  async retireUnconfirmed(use: AxToolSandboxUse, guest: Pick<AxGuestClient, "getProcess">, terminal?: AxProcess): Promise<boolean> {
    const where = ownerFilter(use);
    const row = await this.db.axToolSandbox.findFirst({ where, select: { invocationJson: true } });
    const state = row?.invocationJson as unknown as ToolInvocation | undefined;
    if (state?.phase !== "running") return false;
    assertToolExecution(use, state.execution);
    const process = terminal ?? await guest.getProcess(state.execution.task, state.processId);
    if (process.processId !== state.processId || process.state !== "PROCESS_STATE_EXITED") return false;
    return this.retire(use, state);
  }

  retireBeforeStart(use: AxToolSandboxUse): Promise<boolean> {
    return this.retire(use, null);
  }

  async retireAfterExit(use: AxToolSandboxUse, execution: AxExecution, terminal?: AxProcess): Promise<boolean> {
    const state = await this.exitState(use, execution);
    if (!state) return false;
    if (terminal && (terminal.state !== "PROCESS_STATE_EXITED" || !state.processId || state.processId !== terminal.processId)) return false;
    return this.retire(use, state);
  }

  private async retire(use: AxToolSandboxUse, state: ToolInvocation | null): Promise<boolean> {
    const [retired] = await this.db.$queryRaw<Array<{ retired: boolean }>>`
      UPDATE "AxToolSandbox" SET "phase" = 'RETIRING', "owner" = NULL, "invocationJson" = NULL,
        "probeAfter" = clock_timestamp() AT TIME ZONE 'UTC', "legacyExitProbe" = NULL
      WHERE "atespace" = ${use.atespace} AND "scopeKey" = ${use.scopeKey} AND "name" = ${use.name}
        AND "owner" = ${use.owner} AND "phase" = 'IN_USE'
        AND "invocationJson" IS NOT DISTINCT FROM ${state && JSON.stringify(state)}::jsonb
      RETURNING true AS "retired"
    `;
    return retired?.retired ?? false;
  }

  private async advance(use: AxToolSandboxUse, prev: ToolInvocation, next: ToolInvocation): Promise<boolean> {
    const result = await this.db.axToolSandbox.updateMany({
      where: { ...ownerFilter(use), invocationJson: { equals: json(prev) } },
      data: { invocationJson: json(next) },
    });
    return result.count === 1;
  }
}
