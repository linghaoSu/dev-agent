-- Dedicated copy of the synthetic baseline. The archived work must never reach the running stack.
CREATE TEMP TABLE cases AS
SELECT iid, gen_random_uuid()::text AS task, gen_random_uuid()::text AS planned, gen_random_uuid()::text AS artifact,
       jsonb_build_object('gitlabUserId', 77, 'username', 'fixture') AS actor
FROM generate_series(21, 32) AS iid;

INSERT INTO "Task" (id, "trigger", status, "projectId", "projectPath", "mergeRequestIid", "headSha", generation,
                    "sourceBranch", "targetBranch", "dedupeKey", "payloadJson")
SELECT planned, 'MR_FIX_PLAN', 'COMPLETED', 7, 'synthetic/rollback', iid, :'base', 1,
       'feature/inspect', 'main', planned, '{}' FROM cases;

INSERT INTO "Task" (id, "trigger", status, "projectId", "projectPath", "mergeRequestIid", "headSha", generation,
                    "sourceBranch", "targetBranch", "dedupeKey", "sourceProjectId", "sourceProjectPath",
                    "approvalActorJson", "projectWebUrl", "payloadJson")
SELECT task, 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION', 'RUNNING', 7, 'synthetic/rollback', iid, :'base', 1,
       'feature/inspect', 'main', task, CASE WHEN iid = 26 THEN 17 ELSE 7 END, 'synthetic/rollback',
       actor, 'https://archive-only.example.invalid/project',
       jsonb_build_object('approvedPlan', jsonb_build_object('artifactId', artifact, 'planHash', repeat('a', 64),
         'approvalNoteId', iid::text, 'headSha', :'base', 'generation', 1),
         'webhook', jsonb_build_object('note', E'archive-only\tmessage\nwith a backslash \\')) ||
       CASE WHEN iid IN (22, 25, 27) THEN jsonb_build_object(
         'runnerSubstrateReview', true,
         'substrateApprovedMrPublication', jsonb_build_object(
           'artifactId', artifact, 'planHash', repeat('a', 64), 'approvalNoteId', iid::text, 'approverUserId', 77,
           'baseSha', :'base', 'sourceBranch', 'feature/inspect', 'headSha', :'published', 'published', iid <> 25,
           'candidateTree', CASE WHEN iid = 27 THEN :'base' ELSE :'tree' END, 'bundleSha256', repeat('b', 64)))
       WHEN iid = 31 THEN jsonb_build_object('runnerRoute', 'docker', 'fixPreview',
         jsonb_build_object('taskId', task, 'sha', :'published', 'count', 1, 'pipelineId', 41))
       ELSE jsonb_build_object('fixPreviewRetry',
         jsonb_build_object('taskId', CASE WHEN iid = 30 THEN planned ELSE task END,
                            'sha', CASE WHEN iid = 32 THEN :'base' ELSE :'published' END)) END
FROM cases WHERE iid <> 24;

-- Two unresolved runs for one MR. The preview must preserve both, newest first.
INSERT INTO "Task" (id, "trigger", status, "projectId", "projectPath", "mergeRequestIid", "headSha", generation,
                    "sourceBranch", "targetBranch", "dedupeKey", "payloadJson", "createdAt")
SELECT gen_random_uuid()::text, 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION', 'RUNNING', 7, 'synthetic/rollback', 33,
       :'base', n, 'feature/inspect', 'main', 'archive-only-' || n, '{}'::jsonb, timestamp '2026-01-01' + n * interval '1 day'
FROM generate_series(1, 2) AS n;

INSERT INTO "MergeRequestPlanArtifact" (id, "taskId", "projectId", "mergeRequestIid", "headSha", generation,
    "sourceBranch", "targetBranch", "planHash", "sourcePath", "sourceTokenHash", "publicSourceUrl", "plannotatorUrl",
    "approvalStatus", "approvalNoteId", "approvalActorJson", "implementationTaskId", "approvedAt", "updatedAt")
SELECT artifact, planned, 7, iid, :'base', 1, 'feature/inspect', 'main', repeat('a', 64),
       '/archive-only/plan', artifact, 'archive-only', 'archive-only', 'APPROVED',
       CASE WHEN iid = 28 THEN '999' ELSE iid::text END,
       CASE WHEN iid = 23 THEN '{"gitlabUserId":88}'::jsonb ELSE actor END, task, now(), now()
FROM cases WHERE iid <> 29;

INSERT INTO "GitLabUserCredential" ("gitlabUserId",username,"encryptedAccessToken","encryptedRefreshToken",
    "accessTokenExpiresAt",scopes,"selectorHash","updatedAt")
VALUES (77,'fixture','archive-only','archive-only',now()+interval '1 hour',ARRAY['api'],'archive-only',now());
INSERT INTO "AgentCredential" (id,agent,method,label,"ownerGitlabUserId","ownerUsername","storageDir","updatedAt")
VALUES ('archive-only','codex','oauth','fixture',77,'fixture','archive-only',now());
INSERT INTO "CredentialBinding" (id,"credentialId","runnerAgent","targetKind","targetRef","boundByUserId")
VALUES ('archive-only','archive-only','codex','project','7',77),
       ('archive-only-system','archive-only','codex','system',NULL,77),
       ('archive-only-group','archive-only','codex','group','synthetic',77),
       ('archive-only-other-group','archive-only','codex','group','synthetic/other',77),
       ('archive-only-other-project','archive-only','codex','project','8',77);
INSERT INTO "ProxyTaskToken" ("tokenHash","taskId","credentialId","expiresAt")
SELECT 'archive-only',task,'archive-only',now()+interval '1 hour' FROM cases WHERE iid = 21;
INSERT INTO "WebhookInbox" (id,"eventKind","projectId","mergeRequestIid","payloadJson","updatedAt")
VALUES ('archive-only','note',7,21,'{"note":"archive-only"}', now());
