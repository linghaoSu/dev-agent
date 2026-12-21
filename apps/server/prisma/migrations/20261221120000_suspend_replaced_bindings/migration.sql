-- Keep the last selection even when it is now disabled. Never revive an
-- older credential just because the selected one cannot currently run.
ALTER TABLE "CredentialBinding" ADD COLUMN "suspendedFor" TEXT[] NOT NULL DEFAULT '{}';

WITH ranked AS (
  SELECT b.id, runner, row_number() OVER (
    PARTITION BY b."targetKind", b."targetRef", runner
    ORDER BY (b."runnerAgent" IS NULL), b."boundAt" DESC, b.id DESC
  ) AS position
  FROM "CredentialBinding" b JOIN "AgentCredential" c ON c.id = b."credentialId"
  CROSS JOIN LATERAL unnest(CASE
    WHEN b."runnerAgent" IS NOT NULL THEN ARRAY[b."runnerAgent"]
    WHEN c.method = 'copilot' THEN ARRAY['codex','claude']
    ELSE ARRAY[c.agent] END) AS slots(runner)
), replaced AS (
  SELECT id, array_agg(runner) AS runners FROM ranked
  WHERE position > 1 AND runner IS NOT NULL GROUP BY id
)
UPDATE "CredentialBinding" b SET "suspendedFor" = replaced.runners
FROM replaced WHERE b.id = replaced.id;
