-- Additive internal storage. No controlled runtime is enabled by this migration.
CREATE TABLE "TaskControl" (
    "taskId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "epoch" INTEGER NOT NULL DEFAULT 0,
    "mode" TEXT NOT NULL DEFAULT 'AUTO',
    "bindingHash" TEXT NOT NULL,
    "stateJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TaskControl_pkey" PRIMARY KEY ("taskId"),
    CONSTRAINT "TaskControl_revision_check" CHECK ("revision" >= 0),
    CONSTRAINT "TaskControl_epoch_check" CHECK ("epoch" >= 0),
    CONSTRAINT "TaskControl_mode_check" CHECK ("mode" IN ('AUTO', 'REQUESTING', 'HUMAN', 'RETURNING', 'UNKNOWN')),
    CONSTRAINT "TaskControl_bindingHash_check" CHECK ("bindingHash" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "TaskControl_state_check" CHECK (jsonb_typeof("stateJson") = 'object'),
    -- UNKNOWN/HUMAN runtimes cannot be silently removed by ordinary retention.
    CONSTRAINT "TaskControl_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

ALTER TABLE "AgentLog" ADD COLUMN "controlTurnId" TEXT, ADD COLUMN "controlEpoch" INTEGER;
ALTER TABLE "AgentLog" ADD CONSTRAINT "AgentLog_control_scope_check"
    CHECK (("controlTurnId" IS NULL AND "controlEpoch" IS NULL) OR
           ("controlTurnId" IS NOT NULL AND "controlEpoch" IS NOT NULL AND "controlEpoch" >= 0));
CREATE INDEX "AgentLog_taskId_controlTurnId_controlEpoch_sequence_idx"
    ON "AgentLog"("taskId", "controlTurnId", "controlEpoch", "sequence");
