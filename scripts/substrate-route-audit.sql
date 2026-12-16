-- One row per group of Task records, including failed or unclaimed tasks.
-- Task timestamps are UTC without time zone. Keep the window on the DB clock.
WITH recent AS NOT MATERIALIZED (
  SELECT id, "projectId", trigger, agent, status, "substrateReviewRunId",
    "payloadJson" AS p, "runnerExecutionJson"->>'backend' AS backend,
    nullif("containerId", '') IS NOT NULL AS container,
    "dockerRetainedExecutionJson"->>'taskId' = id AS retained
  FROM "Task"
  WHERE "createdAt" >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '48 hours'
    AND "createdAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
), bindings AS (
  SELECT id AS task, "substrateReviewRunId" AS run FROM recent WHERE "substrateReviewRunId" IS NOT NULL
  UNION ALL
  SELECT "taskId", "runId" FROM "SubstrateReviewReceipt"
  UNION ALL
  -- Prewarm partitions keep their ledger on the task, unlike on-demand hovers.
  SELECT id, ledger.run FROM recent
    CROSS JOIN LATERAL (VALUES (p#>>'{substrateViewPrewarm,input,runId}'),
      (p#>>'{substrateViewPrewarmGo,input,runId}'), (p#>>'{substrateViewPrewarmVue,input,runId}')) ledger(run)
    WHERE trigger = 'MR_REVIEW_VIEW_HOVER' AND status <> 'PENDING' AND ledger.run IS NOT NULL
  UNION ALL
  SELECT "taskId", "runId" FROM "SubstrateViewHoverReceipt"
  UNION ALL
  SELECT "taskId", "runId" FROM "SubstrateViewDiffReceipt"
  UNION ALL
  SELECT "taskId", "runId" FROM "SubstrateDependencyScanReceipt"
), native AS (
  SELECT b.task, bool_or(a."actorUid" IS NOT NULL) AS actor
  FROM bindings b JOIN recent r ON r.id = b.task
  LEFT JOIN "SubstrateActorRun" a ON a."taskId" = b.task AND a."runId" = b.run AND a."sessionId" IS NULL
  GROUP BY b.task
), evidence AS (
  SELECT t.*, n.actor, n.task IS NOT NULL AS bound,
    coalesce(n.task IS NOT NULL OR (status <> 'PENDING' AND
      (p @> '{"runnerSubstrateReview":true}' OR p @> '{"runnerSubstratePrivateQuestion":true}')), false) AS substrate,
    coalesce(backend = 'ax' OR (status <> 'PENDING' AND
      (p->>'runnerRoute' = 'ax' OR p#>>'{runnerSandbox,backend}' = 'ax' OR p ? 'runnerControlledBackend')), false) AS ax,
    coalesce(retained OR (status <> 'PENDING' AND p->>'runnerRoute' = 'docker'), false) AS docker
  FROM recent t LEFT JOIN native n ON t.id = n.task
), classified AS (
  SELECT "projectId", trigger, agent, status,
    CASE
      WHEN substrate::int + ax::int + docker::int > 1 THEN 'mixed'
      WHEN actor THEN 'substrate_actor'
      WHEN bound THEN 'substrate_run'
      WHEN substrate THEN 'substrate_marker'
      WHEN ax THEN 'legacy_ax'
      WHEN retained THEN 'docker_retained'
      WHEN docker THEN 'docker_marker'
      WHEN container THEN 'container_only'
      WHEN status = 'PENDING' THEN 'pending'
      ELSE 'no_evidence'
    END AS evidence
  FROM evidence
)
SELECT "projectId", trigger, agent, status, evidence, count(*) AS tasks
FROM classified GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5;
