-- Extend the existing immutable ledger. Legacy/Compose events remain NULL.
ALTER TABLE "TokenUsageEvent" ADD COLUMN "controlTurnId" TEXT, ADD COLUMN "controlEpoch" INTEGER, ADD COLUMN "controlMode" TEXT;
ALTER TABLE "TokenUsageEvent" ADD CONSTRAINT "TokenUsageEvent_control_scope_check"
    CHECK (("controlTurnId" IS NULL AND "controlEpoch" IS NULL AND "controlMode" IS NULL) OR
           ("controlTurnId" IS NOT NULL AND "controlEpoch" IS NOT NULL AND "controlEpoch" >= 0 AND
            "controlMode" IS NOT NULL AND "controlMode" IN ('AUTO', 'HUMAN')));
CREATE INDEX "TokenUsageEvent_taskId_controlTurnId_controlEpoch_idx"
    ON "TokenUsageEvent"("taskId", "controlTurnId", "controlEpoch");
