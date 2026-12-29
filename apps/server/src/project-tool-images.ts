import type { GitLabClient } from "@ci-agent/gitlab";
import { parseYamlDocument } from "@ci-agent/shared";
import { z } from "zod";

export const toolCommit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const pathComponent = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const registry = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::([1-9][0-9]{0,4}))?$/;

/** Keep the tag in the approved reference. Strip it only when checking registry scope. */
export function imageRepository(image: string): string | undefined {
  const repository = image.replace(/@sha256:[a-f0-9]{64}$/, "").replace(/:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/, "");
  const parts = repository.split("/");
  const host = parts[0];
  if (parts.length > 1 && (host.includes(".") || host.includes(":") || host === "localhost")) {
    const match = registry.exec(host);
    if (!match || Number(match[1]) > 65535) return;
    parts.shift();
  }
  if (repository.length <= 255 && parts.every(part => pathComponent.test(part))) return repository;
}

export const toolImage = z.string().max(512).refine(value => Boolean(imageRepository(value)));
const jobName = z.string().min(1).max(255).regex(/^[^\x00-\x1f\x7f]+$/);
export const toolDiscovery = z.object({
  commitSha: toolCommit,
  discovery: z.enum(["available", "unresolved"]),
  candidates: z.array(z.object({ image: toolImage, jobs: z.array(jobName), isDefault: z.boolean() })).max(64),
});
type Discovery = z.infer<typeof toolDiscovery>;
const lint = z.object({
  valid: z.literal(true), merged_yaml: z.string(),
  jobs: z.array(z.object({ name: jobName })).max(1024),
});

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function inherits(inherit: unknown, name: string) {
  return inherit !== false && (!Array.isArray(inherit) || inherit.includes(name));
}

// CI Lint merges includes but can leave extends intact. Merge only the maps
// used for image selection, with later parents and finally the job winning.
function resolveJob(yaml: Record<string, unknown>, name: string) {
  let visits = 0;
  function visit(key: unknown, depth: number): Record<string, unknown> | undefined {
    // GitLab limits depth to eleven. Also bound fan-out across shared parents.
    if (depth > 11 || ++visits > 256 || typeof key !== "string" || !Object.hasOwn(yaml, key)) return;
    const job = yaml[key];
    if (!record(job)) return;
    if (job.extends === undefined) return job;
    const result: Record<string, unknown> = {};
    function merge(source: Record<string, unknown>) {
      for (const field of ["image", "variables", "inherit"]) {
        if (!Object.hasOwn(source, field)) continue;
        const previous = result[field];
        const next = source[field];
        result[field] = record(previous) && record(next) ? { ...previous, ...next } : next;
      }
    }
    for (const parent of Array.isArray(job.extends) ? job.extends : [job.extends]) {
      const base = visit(parent, depth + 1);
      if (!base) return;
      merge(base);
    }
    merge(job);
    return result;
  }
  return visit(name, 0);
}

// Only the merged document and immutable task facts can supply values. Never
// resolve project secrets, runner variables, or shell parameter expressions.
function resolveImage(raw: unknown, job: Record<string, unknown>, globals: unknown, facts: Record<string, string>) {
  let image = record(raw) ? raw.name : raw;
  const local = job.variables;
  const inherit = record(job.inherit) ? job.inherit.variables : undefined;
  for (let depth = 0; depth < 8 && typeof image === "string" && image.length <= 512 && image.includes("$"); depth++) {
    image = image.replace(/\$(?:\{(\w+)\}|(\w+))/g, (token, braced, bare) => {
      const key = braced ?? bare;
      const variable = record(local) && Object.hasOwn(local, key) ? local[key]
        : inherits(inherit, key) && record(globals) && Object.hasOwn(globals, key) ? globals[key]
        : Object.hasOwn(facts, key) ? facts[key] : undefined;
      const value = record(variable) ? variable.value : variable;
      if (typeof value !== "string" && typeof value !== "number") return token;
      if (record(variable) && variable.expand === false && String(value).includes("$")) return token;
      return String(value).length <= 512 ? String(value) : token;
    });
  }
  const parsed = toolImage.safeParse(image);
  if (parsed.success) return parsed.data;
}

export type ToolImageGitLab = Pick<GitLabClient, "getCiLint"> & Partial<Pick<GitLabClient, "getProject">>;

export async function discoverToolImages(gitlab: ToolImageGitLab, projectId: number,
  commitSha?: string, signal?: AbortSignal): Promise<Discovery | undefined> {
  if (!commitSha || !toolCommit.safeParse(commitSha).success) return;
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(10_000);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const response = await gitlab.getCiLint(projectId, commitSha, bounded);
    const { merged_yaml, jobs } = lint.parse(response);
    const yaml = parseYamlDocument(merged_yaml);
    if (!record(yaml)) return;
    const facts: Record<string, string> = {
      CI_COMMIT_SHA: commitSha, CI_COMMIT_SHORT_SHA: commitSha.slice(0, 8), CI_PROJECT_ID: String(projectId),
    };
    if (gitlab.getProject && /\$\{?CI_(?:REGISTRY(?:_IMAGE)?|PROJECT_PATH)\b/.test(merged_yaml)) {
      const project = await gitlab.getProject(projectId, bounded).catch(() => undefined);
      if (project?.id === projectId) {
        facts.CI_PROJECT_PATH = project.path_with_namespace;
        const prefix = project.container_registry_image_prefix;
        if (prefix) {
          facts.CI_REGISTRY_IMAGE = prefix;
          facts.CI_REGISTRY = prefix.split("/")[0];
        }
      }
    }
    bounded.throwIfAborted();
    const fallback = record(yaml.default) ? yaml.default.image ?? yaml.image : yaml.image;
    const found = new Map<string, Discovery["candidates"][number]>();
    let unresolved = false;
    function add(raw: unknown, variables: unknown, job: Record<string, unknown>, name?: string) {
      if (raw === undefined) return;
      const image = resolveImage(raw, job, variables, facts);
      if (!image || (found.size >= 64 && !found.has(image))) { unresolved = true; return; }
      const candidate = found.get(image) ?? { image, isDefault: !name, jobs: [] as string[] };
      if (name) candidate.jobs.push(name);
      found.set(image, candidate);
    }
    add(fallback, yaml.variables, {});
    for (const { name } of jobs) {
      const job = resolveJob(yaml, name);
      if (!job) { unresolved = true; continue; }
      const inherited = !record(job.inherit) || inherits(job.inherit.default, "image");
      add(job.image ?? (inherited ? fallback : undefined), yaml.variables, job, name);
    }
    return { commitSha, discovery: unresolved ? "unresolved" : "available", candidates: [...found.values()] };
  } catch {
    signal?.throwIfAborted();
    return;
  }
}
