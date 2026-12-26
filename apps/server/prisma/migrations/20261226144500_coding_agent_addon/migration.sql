-- Keep existing Task and AgentSession rows in place during rollout.
ALTER TYPE "AgentName" ADD VALUE 'addon';
ALTER TABLE "Task" ADD COLUMN "agentAddon" TEXT;
ALTER TABLE "AgentSession" ADD COLUMN "agentAddon" TEXT;
