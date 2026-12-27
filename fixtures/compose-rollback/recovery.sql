-- A completed synthetic plan awaiting approval, isolated from both review tasks.
BEGIN;
INSERT INTO "Task" (id, "trigger", status, "projectId", "projectPath", "mergeRequestIid", "headSha", generation,
                    "sourceBranch", "targetBranch", "dedupeKey", "payloadJson", "substrateReviewRunId", "completedAt")
VALUES ('restore-plan', 'MR_FIX_PLAN', 'COMPLETED', 701, 'synthetic/disabled', 19, :'revision', 1,
        'feature/recovery', 'main', 'restore-plan', '{}', 'restore-run', now());
INSERT INTO "MergeRequestPlanArtifact" (id, "taskId", "projectId", "mergeRequestIid", "headSha", generation,
    "sourceBranch", "targetBranch", "planHash", "sourcePath", "sourceTokenHash", "publicSourceUrl", "plannotatorUrl",
    "approvalStatus", "updatedAt")
VALUES ('restore-approval', 'restore-plan', 701, 19, :'revision', 1, 'feature/recovery', 'main',
        repeat('c', 64), '/synthetic/disabled', 'synthetic-disabled', 'disabled', 'disabled', 'PENDING', now());
INSERT INTO "SubstrateActorRun" ("runId", "taskId", atespace, "actorName", "templateSpace", "templateName",
    "templateVersion", "targetSha", "planHash", state, "updatedAt")
VALUES ('restore-run', 'restore-plan', 'fixture', 'released', 'fixture', 'disabled', '1',
        :'revision', repeat('c', 64), 'released', now());
-- No user login, stored key or credential directory. The binding is never usable.
INSERT INTO "AgentCredential" (id, agent, method, label, "ownerGitlabUserId", "ownerUsername", "disabledReason", "updatedAt")
VALUES ('restore-disabled', 'codex', 'oauth', 'disabled', 7701, 'synthetic', 'manual', now());
INSERT INTO "CredentialBinding" (id, "credentialId", "runnerAgent", "targetKind", "targetRef", "boundByUserId")
VALUES ('restore-binding', 'restore-disabled', 'codex', 'project', '701', 7701);
COMMIT;
