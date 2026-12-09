BEGIN;

SET LOCAL lock_timeout = '15s';

LOCK TABLE "Task", "AgentSession" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE "TokenUsageEvent", "AgentCredential", "CredentialBinding", "RunPreference",
    "ProfileHarvestState" IN SHARE MODE;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM "Task" WHERE "agent" = 'cursor')
       OR EXISTS (SELECT 1 FROM "AgentSession" WHERE "agent" = 'cursor')
       OR EXISTS (SELECT 1 FROM "TokenUsageEvent" WHERE "agent" = 'cursor')
       OR EXISTS (SELECT 1 FROM "AgentCredential" WHERE "agent" = 'cursor')
       OR EXISTS (SELECT 1 FROM "CredentialBinding" WHERE "runnerAgent" = 'cursor')
       OR EXISTS (SELECT 1 FROM "RunPreference"
                  WHERE "defaultAgent" = 'cursor' OR "perAgent"::jsonb ? 'cursor')
       OR EXISTS (SELECT 1 FROM "ProfileHarvestState" WHERE "modelOverride"->>'agent' = 'cursor')
    THEN
        RAISE EXCEPTION 'Cannot remove Cursor while Cursor tasks, sessions, credentials, usage, or preferences exist'
            USING HINT = 'Back up and explicitly resolve the remaining Cursor data before redeploying. See the upgrade guide.';
    END IF;
END $$;

CREATE TYPE "AgentName_new" AS ENUM ('codex', 'claude', 'opencode');
ALTER TABLE "Task" ALTER COLUMN "agent" DROP DEFAULT;
ALTER TABLE "Task" ALTER COLUMN "agent" TYPE "AgentName_new" USING ("agent"::text::"AgentName_new");
ALTER TABLE "AgentSession" ALTER COLUMN "agent" TYPE "AgentName_new" USING ("agent"::text::"AgentName_new");
DROP TYPE "AgentName";
ALTER TYPE "AgentName_new" RENAME TO "AgentName";
ALTER TABLE "Task" ALTER COLUMN "agent" SET DEFAULT 'codex';

COMMIT;
