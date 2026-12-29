import { z } from "zod";
import { ApiError } from "./api.ts";

const edit = z.object({
  revision: z.string().uuid().nullable(),
  environments: z.array(z.object({
    name: z.string(), image: z.string(), prewarm: z.string(), initialize: z.string(), pullCredentialId: z.string().optional(),
  })),
  defaultEnvironment: z.string().optional(),
  tools: z.record(z.string()).optional(),
  maxBytes: z.number().positive().int(),
  idleDays: z.number().positive().int(),
});
const settings = edit.extend({
  canWrite: z.boolean(),
  limits: z.object({ maxBytes: z.number(), maxIdleDays: z.number() }),
  pullCredentials: z.array(z.object({ id: z.string(), repositoryPrefix: z.string() })),
  commitSha: z.string().optional(),
  discovery: z.enum(["available", "unresolved", "unavailable", "skipped"]),
  candidates: z.array(z.object({ image: z.string(), jobs: z.array(z.string()), isDefault: z.boolean() })),
});
export type ToolSettings = z.infer<typeof settings>;
export type ToolUpdate = z.infer<typeof edit>;

export async function projectToolSettings(projectId: string, options: {
  signal?: AbortSignal; update?: ToolUpdate; commitSha?: string;
} = {}): Promise<ToolSettings> {
  const path = "/api/projects/" + encodeURIComponent(projectId) + "/tool-environments";
  const query = options.commitSha ? "?commitSha=" + encodeURIComponent(options.commitSha) : "";
  const response = await fetch(path + query, {
    signal: options.signal, credentials: "same-origin", redirect: "error", cache: "no-store",
    ...(options.update && { method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify(edit.parse(options.update)) }),
  });
  if (!response.ok) throw new ApiError(response.status, "Project tool settings unavailable");
  return settings.parse(await response.json());
}

export function toolPreferences(value: string) {
  const tools = new Map<string, string>();
  for (const raw of value.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._+-]{0,63})\s*=\s*([a-zA-Z0-9][a-zA-Z0-9._+-]{0,127})$/.exec(line);
    if (!match || tools.has(match[1]) || tools.size >= 64) return;
    tools.set(match[1], match[2]);
  }
  return Object.fromEntries(tools);
}
