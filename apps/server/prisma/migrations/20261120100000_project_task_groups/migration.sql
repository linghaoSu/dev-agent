-- Project-level task groups (docs/design/task-list-grouping.md): a task with
-- neither MR nor issue groups with the project's other tasks of the same
-- trigger under `project:<projectId>:<trigger>`, matching `taskGroupKey` in
-- packages/shared/src/task-groups.ts. Dependency scans keep their batches.
UPDATE "Task" SET "groupKey" = 'project:' || "projectId" || ':' || "trigger"::text
WHERE "mergeRequestIid" IS NULL
  AND "issueIid" IS NULL
  AND "trigger" <> 'PROFILE_DEPENDENCY_SCAN';
