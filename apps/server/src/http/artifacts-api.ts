import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { isCheckMethod } from "../artifacts/registry.ts";
import type { ArtifactService } from "../artifacts/service.ts";
import { ArtifactError, type CreateSourceInput } from "../artifacts/types.ts";
import { oauthUserFromRequest } from "./gitlab-user-auth.ts";
import type { AuditAction, TaskStore } from "../store.ts";

// AuditEvent predates global resources and requires a project id. Zero denotes
// the service-wide Artifact Registry and cannot collide with a GitLab project.
const GLOBAL_ARTIFACT_AUDIT_PROJECT_ID = 0;

export function registerArtifactRoutes(
  fastify: FastifyInstance,
  input: {
    artifacts?: ArtifactService;
    store: TaskStore;
    gitlabUrl: string;
  },
): void {
  const requireService = (): ArtifactService => {
    if (!input.artifacts) {
      throw new ArtifactError("unavailable", "Artifact service is not configured (set ARTIFACT_ROOT)");
    }
    return input.artifacts;
  };

  fastify.get("/api/artifacts/v1/sources", async (request, reply) => {
    try {
      const sources = await requireService().listSources();
      return { sources: sources.map(publicSource) };
    } catch (error) {
      request.log.warn({ error }, "Artifact source list failed");
      return sendArtifactError(reply, error);
    }
  });

  fastify.post("/api/artifacts/v1/sources", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const inputBody = parseCreateSourceBody(body);
      await auditMutationRequest(request, input, "artifact_source_upsert", inputBody.sourceId);
      const source = await requireService().createSource(inputBody);
      request.log.info({ sourceId: source.sourceId, actor: oauthUserFromRequest(request)?.username }, "Artifact source upserted");
      return reply.code(201).send(publicSource(source));
    } catch (error) {
      request.log.warn({ error, sourceId: sourceIdFromBody(request.body) }, "Artifact source upsert failed");
      return sendArtifactError(reply, error);
    }
  });

  fastify.post("/api/artifacts/v1/sources/:id/enabled", async (request, reply) => {
    try {
      const params = request.params as { id: string };
      const body = (request.body ?? {}) as Record<string, unknown>;
      if (typeof body.enabled !== "boolean") {
        throw new ArtifactError("invalid-request", "enabled must be boolean");
      }
      await auditMutationRequest(request, input, "artifact_source_upsert", params.id);
      const source = await requireService().setSourceEnabled(params.id, body.enabled);
      request.log.info(
        { sourceId: source.sourceId, enabled: source.enabled, actor: oauthUserFromRequest(request)?.username },
        "Artifact source enabled flag updated",
      );
      return publicSource(source);
    } catch (error) {
      request.log.warn(
        { error, sourceId: (request.params as { id?: string }).id },
        "Artifact source enable toggle failed",
      );
      return sendArtifactError(reply, error);
    }
  });

  fastify.post("/api/artifacts/v1/sources/:id/sync", async (request, reply) => {
    try {
      const params = request.params as { id: string };
      await auditMutationRequest(request, input, "artifact_source_sync", params.id);
      const source = await requireService().syncSource(params.id);
      request.log.info({ sourceId: source.sourceId, actor: oauthUserFromRequest(request)?.username }, "Artifact source synced");
      return publicSource(source);
    } catch (error) {
      request.log.warn({ error, sourceId: (request.params as { id?: string }).id }, "Artifact source sync failed");
      return sendArtifactError(reply, error);
    }
  });

  fastify.delete("/api/artifacts/v1/sources/:id", async (request, reply) => {
    try {
      const params = request.params as { id: string };
      await auditMutationRequest(request, input, "artifact_source_delete", params.id);
      const deleted = await requireService().deleteSource(params.id);
      request.log.info(
        { sourceId: deleted.sourceId, actor: oauthUserFromRequest(request)?.username },
        "Artifact source deleted",
      );
      return { deleted: publicSource(deleted) };
    } catch (error) {
      request.log.warn(
        { error, sourceId: (request.params as { id?: string }).id },
        "Artifact source delete failed",
      );
      return sendArtifactError(reply, error);
    }
  });

  fastify.post("/api/artifacts/v1/gc", async (request, reply) => {
    try {
      const gcRequest = parseGcBody(request.body);
      await auditMutationRequest(
        request,
        input,
        "artifact_gc",
        gcRequest.dryRun ? "gc:dry-run" : "gc:execute",
      );
      const result = await requireService().garbageCollect({
        ...gcRequest,
        taskExists: async (taskId) => Boolean(await input.store.getTask(taskId)),
      });
      request.log.info(
        { actor: oauthUserFromRequest(request)?.username, ...result },
        gcRequest.dryRun ? "Artifact GC dry-run completed" : "Artifact GC completed",
      );
      return result;
    } catch (error) {
      request.log.warn({ error }, "Artifact GC failed");
      return sendArtifactError(reply, error);
    }
  });
}

async function auditMutationRequest(
  request: FastifyRequest,
  input: { store: TaskStore; gitlabUrl: string },
  action: Extract<
    AuditAction,
    | "artifact_source_upsert"
    | "artifact_source_sync"
    | "artifact_source_delete"
    | "artifact_gc"
  >,
  sourceId: string,
): Promise<void> {
  const user = oauthUserFromRequest(request);
  if (!user) {
    throw new ArtifactError("unauthorized", "GitLab authentication required");
  }
  try {
    await input.store.createAuditEvent({
      actor: actorIdentityFromOAuth(user, input.gitlabUrl),
      action,
      source: "console",
      result: "authorized",
      projectId: GLOBAL_ARTIFACT_AUDIT_PROJECT_ID,
      artifactId: sourceId.slice(0, 128),
    });
  } catch {
    throw new ArtifactError("unavailable", "Artifact source audit is unavailable");
  }
}

function parseGcBody(body: unknown): { dryRun: boolean; expectedSnapshot?: string } {
  if (body === undefined || body === null) {
    return { dryRun: true };
  }
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new ArtifactError("invalid-request", "request body must be an object");
  }
  const dryRun = (body as Record<string, unknown>).dryRun;
  const expectedSnapshot = (body as Record<string, unknown>).expectedSnapshot;
  if (expectedSnapshot !== undefined && typeof expectedSnapshot !== "string") {
    throw new ArtifactError("invalid-request", "expectedSnapshot must be a string");
  }
  if (dryRun === undefined) {
    return { dryRun: true };
  }
  if (typeof dryRun !== "boolean") {
    throw new ArtifactError("invalid-request", "dryRun must be a boolean");
  }
  return {
    dryRun,
    ...(expectedSnapshot ? { expectedSnapshot } : {}),
  };
}

function sourceIdFromBody(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const sourceId = (body as Record<string, unknown>).sourceId;
  return typeof sourceId === "string" ? sourceId.slice(0, 128) : undefined;
}

function parseCreateSourceBody(body: Record<string, unknown>): CreateSourceInput {
  const aliases = body.aliases;
  if (!Array.isArray(aliases) || !aliases.every((item) => typeof item === "string")) {
    throw new ArtifactError("invalid-request", "aliases must be a string array");
  }
  if (!isCheckMethod(body.checkMethod)) {
    throw new ArtifactError("invalid-request", "checkMethod must be etag or hash");
  }
  if (typeof body.enabled !== "boolean") {
    throw new ArtifactError("invalid-request", "enabled must be boolean");
  }
  const intervalMs = Number(body.intervalMs);
  if (!Number.isInteger(intervalMs)) {
    throw new ArtifactError("invalid-request", "intervalMs must be an integer");
  }
  return {
    sourceId: String(body.sourceId ?? ""),
    kind: String(body.kind ?? ""),
    format: String(body.format ?? ""),
    url: String(body.url ?? ""),
    aliases: aliases as string[],
    checkMethod: body.checkMethod,
    intervalMs,
    enabled: body.enabled,
  };
}

function publicSource(source: {
  sourceId: string;
  kind: string;
  format: string;
  url: string;
  aliases: string[];
  checkMethod: string;
  intervalMs: number;
  enabled: boolean;
  generation: number;
  currentDigest?: string;
  lastCheckedAt?: string;
  lastSyncedAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}) {
  return {
    sourceId: source.sourceId,
    kind: source.kind,
    format: source.format,
    url: source.url,
    aliases: source.aliases,
    checkMethod: source.checkMethod,
    intervalMs: source.intervalMs,
    enabled: source.enabled,
    generation: source.generation,
    currentDigest: source.currentDigest ?? null,
    lastCheckedAt: source.lastCheckedAt ?? null,
    lastSyncedAt: source.lastSyncedAt ?? null,
    lastError: source.lastError ?? null,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  };
}

export function sendArtifactError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ArtifactError) {
    return reply.code(error.httpStatus).send({
      code: error.code,
      message: error.message,
    });
  }
  const message = error instanceof Error ? error.message : "internal error";
  return reply.code(503).send({
    code: "unavailable",
    message: message.slice(0, 300),
  });
}
