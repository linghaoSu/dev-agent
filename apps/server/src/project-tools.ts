import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ActorIdentity } from "@ci-agent/shared";
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { discoverToolImages, imageRepository, toolDiscovery, toolImage, type ToolImageGitLab } from "./project-tool-images.ts";

const positive = z.number().int().safe().positive();
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const pullCredential = z.object({
  id: identifier,
  projectId: positive.max(2_147_483_647),
  repositoryPrefix: z.string().max(255).refine(prefix => {
    const host = prefix.split("/")[0];
    return (host.includes(".") || host.includes(":") || host === "localhost") &&
      imageRepository(prefix + "/image") === prefix + "/image";
  }),
  dockerConfigDir: z.string().refine(path => path !== "/" && posix.isAbsolute(path) &&
    posix.normalize(path) === path && !/[\x00-\x1f]/.test(path)),
}).strict();
export type ProjectToolPullCredential = z.infer<typeof pullCredential>;

export function projectToolPolicy(env: NodeJS.ProcessEnv = process.env) {
  function number(suffix: string, fallback: number) {
    const name = "CI_AGENT_PROJECT_TOOL_" + suffix;
    const value = env[name];
    if (!value) return fallback;
    if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid " + name);
    return Number(value);
  }
  const maxBytes = number("MAX_BYTES", 100 * 1024 ** 3);
  const maxIdleDays = number("MAX_IDLE_DAYS", 30);
  const defaultMaxBytes = number("DEFAULT_MAX_BYTES", Math.min(20 * 1024 ** 3, maxBytes));
  const defaultIdleDays = number("DEFAULT_IDLE_DAYS", Math.min(14, maxIdleDays));
  if (defaultMaxBytes > maxBytes || defaultIdleDays > maxIdleDays) throw new Error("Project tool defaults exceed platform limits");
  try {
    const pullCredentials = z.array(pullCredential).parse(JSON.parse(env.CI_AGENT_PROJECT_TOOL_PULL_CREDENTIALS || "[]"));
    const ids = new Set(pullCredentials.map(item => item.projectId + ":" + item.id));
    if (ids.size !== pullCredentials.length) throw new Error();
    return { maxBytes, maxIdleDays, defaultMaxBytes, defaultIdleDays, pullCredentials };
  } catch {
    throw new Error("Invalid CI_AGENT_PROJECT_TOOL_PULL_CREDENTIALS");
  }
}

const name = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const script = z.string().refine(text => !text.includes("\0") && Buffer.byteLength(text) <= 16 * 1024).default("");
const environment = z.object({
  name, image: toolImage, prewarm: script, initialize: script, pullCredentialId: identifier.optional(),
}).strict();
export type ProjectToolEnvironment = z.infer<typeof environment>;
const settings = z.object({
  environments: z.array(environment).max(32),
  defaultEnvironment: name.optional(),
  maxBytes: positive.optional(),
  idleDays: positive.optional(),
  tools: z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/),
    z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/)).refine(tools => Object.keys(tools).length <= 64).optional(),
}).strict();
const edit = settings.extend({ revision: z.string().uuid().nullable() });
export const projectToolTaskSettings = settings.extend({
  maxBytes: positive, idleDays: positive, candidates: toolDiscovery.shape.candidates,
  discovery: toolDiscovery.shape.discovery.or(z.enum(["unavailable", "skipped"])),
});
export type ProjectToolTaskSettings = z.infer<typeof projectToolTaskSettings>;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function createProjectTools({ db, gitlab, policy = projectToolPolicy() }: {
  db: Pick<PrismaClient, "projectToolSettings" | "$transaction">;
  gitlab: ToolImageGitLab;
  policy?: ReturnType<typeof projectToolPolicy>;
}) {
  function credential(projectId: number, image: string, id: string) {
    const repo = imageRepository(image);
    if (!repo?.includes("/")) return;
    return policy.pullCredentials.find(item => item.projectId === projectId && item.id === id &&
      (repo === item.repositoryPrefix || repo.startsWith(item.repositoryPrefix + "/")));
  }

  async function read(projectId: number) {
    const row = await db.projectToolSettings.findUnique({ where: { projectId } });
    const saved = settings.parse(row?.settings ?? { environments: [] });
    return {
      revision: row?.revision ?? null,
      snapshot: row?.discovery ? toolDiscovery.parse(row.discovery) : undefined,
      current: { ...saved, maxBytes: Math.min(saved.maxBytes ?? policy.defaultMaxBytes, policy.maxBytes),
        idleDays: Math.min(saved.idleDays ?? policy.defaultIdleDays, policy.maxIdleDays) },
    };
  }

  async function discover(projectId: number, commitSha?: string, signal?: AbortSignal) {
    const [state, latest] = await Promise.all([read(projectId), discoverToolImages(gitlab, projectId, commitSha, signal)]);
    signal?.throwIfAborted();
    // The last usable snapshot stays visible to Maintainers during a GitLab outage.
    // Only the current commit's live result can affect a task's default.
    if (latest?.candidates.length && !isDeepStrictEqual(latest, state.snapshot)) {
      await db.projectToolSettings.upsert({
        where: { projectId }, create: { projectId, discovery: latest }, update: { discovery: latest },
      });
    }
    return { ...state, latest };
  }

  return {
    async forTask(projectId: number, commitSha?: string, signal?: AbortSignal): Promise<ProjectToolTaskSettings> {
      const { current, latest } = await discover(projectId, commitSha, signal);
      const candidates = latest?.candidates ?? [];
      const ciDefault = candidates.find(candidate => candidate.isDefault);
      const preferred = current.defaultEnvironment ?? current.environments.find(env => env.image === ciDefault?.image)?.name;
      return { ...current, defaultEnvironment: preferred, candidates,
        discovery: latest?.discovery ?? (commitSha ? "unavailable" as const : "skipped" as const) };
    },

    async resolvePullCredential(projectId: number, image: string, id: string) {
      const { current } = await read(projectId);
      if (current.environments.some(env => env.image === image && env.pullCredentialId === id)) return credential(projectId, image, id);
    },

    async get(projectId: number, commitSha?: string) {
      const { current, snapshot, revision, latest } = await discover(projectId, commitSha);
      const observed = latest ?? snapshot;
      const approved = new Set(current.environments.map(env => env.image));
      return {
        ...current, revision, commitSha: observed?.commitSha,
        discovery: commitSha ? latest?.discovery ?? "unavailable" : observed?.discovery ?? "skipped",
        candidates: observed?.candidates.filter(candidate => !approved.has(candidate.image)) ?? [],
        limits: { maxBytes: policy.maxBytes, maxIdleDays: policy.maxIdleDays },
        pullCredentials: policy.pullCredentials.filter(item => item.projectId === projectId)
          .map(({ id, repositoryPrefix }) => ({ id, repositoryPrefix })),
      };
    },

    async save(projectId: number, value: unknown, actor: ActorIdentity): Promise<"saved" | "invalid" | "conflict"> {
      const parsed = edit.safeParse(value);
      if (!parsed.success) return "invalid";
      const { revision, ...next } = parsed.data;
      const names = new Set(next.environments.map(env => env.name));
      if (names.size !== next.environments.length || (next.defaultEnvironment && !names.has(next.defaultEnvironment)) ||
          (next.maxBytes && next.maxBytes > policy.maxBytes) || (next.idleDays && next.idleDays > policy.maxIdleDays) ||
          next.environments.some(env => env.pullCredentialId && !credential(projectId, env.image, env.pullCredentialId))) return "invalid";
      return db.$transaction(async tx => {
        if (revision === null) await tx.projectToolSettings.createMany({ data: { projectId }, skipDuplicates: true });
        const changed = await tx.projectToolSettings.updateMany({
          where: { projectId, revision }, data: { revision: randomUUID(), settings: next },
        });
        if (changed.count !== 1) return "conflict" as const;
        await tx.auditEvent.create({ data: {
          projectId, actorJson: { ...actor }, action: "project_setting_update", source: "console", result: "updated",
          detail: JSON.stringify({ kind: "project_tool_settings", ...next,
            environments: next.environments.map(({ prewarm, initialize, ...env }) =>
              ({ ...env, prewarmSha256: digest(prewarm), initializeSha256: digest(initialize) })) }),
        } });
        return "saved" as const;
      });
    },
  };
}

export type ProjectTools = ReturnType<typeof createProjectTools>;
