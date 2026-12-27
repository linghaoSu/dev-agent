import { Prisma, type PrismaClient } from "@prisma/client";
import { savedAddonBinding, type SubstrateActorIdentity } from "./review-receipt.ts";

export interface SessionPackRoute {
  agentAddon?: "addon-agy";
  project: { id: number; pathWithNamespace: string };
  templateVersion: string;
  gitlabOrigin: string;
}

export interface SessionPackLease {
  agentAddon?: "addon-agy";
  taskId: string;
  sessionId: string;
  gitlabUserId: number;
  projectId: number;
  projectPath: string;
  mergeRequestIid: number;
  generation: number;
  headSha: string;
  baseSha: string;
  sourceBranch: string;
  targetBranch: string;
}

// Session checkout starts before the PTY boot handshake. The trusted caller supplies
// the pinned template and project, never an Actor-provided project or repository.
// Re-read before transfer, along with live GitLab access and MR refs.
export async function sessionPackLease(
  db: Pick<PrismaClient, "$queryRaw">, actor: SubstrateActorIdentity, route: SessionPackRoute,
): Promise<SessionPackLease | undefined> {
  const { project, templateVersion, gitlabOrigin } = route;
  const repository = gitlabOrigin + "/" + project.pathWithNamespace + ".git";
  const role = route.agentAddon === "addon-agy"
    ? Prisma.sql`s.agent = 'addon' AND s."agentAddon" = 'addon-agy' AND t.agent = 'addon'
      AND t."agentAddon" = s."agentAddon" AND t.trigger IN ('MR_ASSIGNED_REVIEW', 'SLASH_REVIEW')
      AND c.agent = s."agentAddon" AND c.method = 'apikey'
      AND ${savedAddonBinding(Prisma.sql`t`, Prisma.sql`c`)}
      AND t."payloadJson"#>>'{providerResolved,gateway}' = 'gemini-apikey'
      AND t."payloadJson"#>>'{providerResolved,credentialId}' = m."credentialId"
      AND t."payloadJson"#>>'{providerResolved,model}' = m.model`
    : Prisma.sql`s.agent = 'codex' AND t.agent = 'codex' AND c.agent = 'codex' AND c.method = 'oauth'`;
  const [lease] = await db.$queryRaw<SessionPackLease[]>(Prisma.sql`
    SELECT t.id AS "taskId", s.id AS "sessionId", s."gitlabUserId", t."projectId", t."projectPath",
      t."mergeRequestIid", l.generation, t."headSha", receipt.input->>'baseSha' AS "baseSha",
      t."sourceBranch", t."targetBranch"
    FROM "SubstrateActorRun" r
    JOIN "AgentSession" s ON s.id = r."sessionId" AND s."taskId" = r."taskId"
    JOIN "SubstrateSessionModel" m ON m."sessionId" = s.id AND m."taskId" = s."taskId"
      AND m."targetSha" = r."targetSha" AND m."gitlabUserId" = s."gitlabUserId"
    JOIN "AgentCredential" c ON c.id = m."credentialId" AND c."disabledReason" IS NULL
    JOIN "Task" t ON t.id = s."taskId" AND t."headSha" = r."targetSha"
    JOIN "MergeRequestLifecycle" l ON l."projectId" = t."projectId" AND l."mergeRequestIid" = t."mergeRequestIid"
      AND l.generation = COALESCE(t.generation, 1) AND l.status = 'OPEN' AND l."headSha" = t."headSha"
    JOIN "SubstrateReviewReceipt" receipt ON receipt."taskId" = t.id AND receipt."runId" = t."substrateReviewRunId"
      AND receipt."targetSha" = t."headSha" AND receipt."managerKey" IS NOT NULL
    WHERE r."actorUid" = ${actor.uid} AND r."actorName" = ${actor.name} AND r.atespace = ${actor.atespace}
      AND r."runId" = s.id AND r."historyKey" = '' AND r.state IN ('starting', 'running')
      AND r."templateSpace" = r.atespace AND r."templateName" = ${"ci-session-" + templateVersion}
      AND r."templateVersion" = ${templateVersion} AND r."sessionTeardownUntil" IS NULL
      AND s.status = 'OPEN' AND ${role} AND s."gitlabUserId" > 0
      AND s."workspacePath" IS NULL AND s."containerId" IS NULL
      AND LEAST(s."expiresAt", m."authorizedUntil") > (clock_timestamp() AT TIME ZONE 'UTC')
      AND t."projectId" = ${project.id} AND t."projectPath" = ${project.pathWithNamespace}
      AND t.status = 'COMPLETED' AND NOT t."privateReviewQuestion"
      AND t.trigger IN ('MR_ASSIGNED_REVIEW', 'MR_UPDATED_REVIEW', 'SLASH_REVIEW')
      AND t."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb AND t."substrateReviewRunId" = t.id
      AND (t."sourceProjectId" IS NULL OR t."sourceProjectId" = t."projectId")
      AND (t."sourceProjectPath" IS NULL OR t."sourceProjectPath" = t."projectPath")
      AND t."sourceBranch" <> '' AND t."targetBranch" = receipt.input->>'targetBranch'
      AND receipt.input->>'repositoryUrl' = ${repository} AND receipt.input->>'targetSha' = t."headSha"
      AND receipt.input->>'baseSha' ~ '^[0-9a-f]{40}$' AND t."headSha" ~ '^[0-9a-f]{40}$'
      AND receipt.result->>'status' = 'completed' AND receipt.result->>'targetSha' = t."headSha"
  `);
  return lease && route.agentAddon ? { ...lease, agentAddon: route.agentAddon } : lease;
}
