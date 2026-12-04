CREATE TYPE "AxToolSandboxPhase" AS ENUM ('IN_USE', 'IDLE', 'RETIRING', 'RETIRED');

CREATE TABLE "AxToolSandbox" (
  "atespace" TEXT NOT NULL,
  "scopeKey" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "phase" "AxToolSandboxPhase" NOT NULL,
  "owner" TEXT,
  "idleSince" TIMESTAMP(3),
  CONSTRAINT "AxToolSandbox_pkey" PRIMARY KEY ("atespace", "scopeKey")
);

CREATE UNIQUE INDEX "AxToolSandbox_atespace_name_key" ON "AxToolSandbox"("atespace", "name");
CREATE INDEX "AxToolSandbox_phase_idleSince_idx" ON "AxToolSandbox"("phase", "idleSince");
