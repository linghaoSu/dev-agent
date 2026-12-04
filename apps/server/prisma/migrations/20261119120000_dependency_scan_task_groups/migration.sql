-- Dependency-scan batches (docs/design/project-profile-design.md §2.7.7): a
-- dependency scan groups under `scan:<batch task id>`. Rows written before the
-- batch id existed are each their own batch, matching `taskGroupKey`.
UPDATE "Task" SET "groupKey" = 'scan:' || "id"
WHERE "trigger" = 'PROFILE_DEPENDENCY_SCAN';
