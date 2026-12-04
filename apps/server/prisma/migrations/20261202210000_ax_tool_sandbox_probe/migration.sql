ALTER TABLE "AxToolSandbox" ADD COLUMN "probeAfter" TIMESTAMP(3);
CREATE INDEX "AxToolSandbox_phase_probeAfter_idx" ON "AxToolSandbox"("phase", "probeAfter");
