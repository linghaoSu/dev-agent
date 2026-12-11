/** Source-file references from the dependency symbol scanner's `ci-agent-goindex refs`. */
export type GoRefs = Record<string, Array<{ spec: string; name: string; line: number }>>;

export const DEPENDENCY_SCAN_AUDIENCE = "dev-agent-substrate-scan-v1";
export const GO_SCAN_INPUT_MAX_BYTES = 64 * 1024;
export const GO_SCAN_RESULT_MAX_BYTES = 9 * 1024 * 1024;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseGoReferenceFiles(value: unknown): GoRefs | undefined {
  if (!object(value)) return undefined;
  const files: GoRefs = Object.create(null);
  for (const [path, refs] of Object.entries(value)) {
    if (!path || path.startsWith("/") || path.split("/").includes("..") || !Array.isArray(refs)) return undefined;
    const parsed: GoRefs[string] = [];
    for (const ref of refs) {
      if (!object(ref) || typeof ref.spec !== "string" || !ref.spec || typeof ref.name !== "string" || !ref.name
        || typeof ref.line !== "number" || !Number.isSafeInteger(ref.line) || ref.line <= 0) return undefined;
      parsed.push({ spec: ref.spec, name: ref.name, line: ref.line });
    }
    files[path] = parsed;
  }
  return files;
}

export function parseGoDependencyScanInput(value: unknown, repositoryOrigin: string) {
  if (!object(value)) return undefined;
  const { runId, targetSha, repositoryUrl, modules } = value;
  if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(runId)
    || typeof targetSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(targetSha)
    || typeof repositoryUrl !== "string" || !Array.isArray(modules) || !modules.length
    || modules.some(module => typeof module !== "string" || !module || /[\s\u0000-\u001f]/.test(module))) return undefined;
  const repository = URL.parse(repositoryUrl);
  if (!repository || repository.protocol !== "https:" || repository.origin !== repositoryOrigin
    || repository.username || repository.password || repository.search || repository.hash
    || !repository.pathname.endsWith(".git")) return undefined;
  return { runId, targetSha, repositoryUrl: repository.href, modules: modules as string[] };
}

export function parseGoDependencyScanResult(value: unknown) {
  if (!object(value)) return undefined;
  const { targetSha, status } = value;
  if (typeof targetSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(targetSha)) return undefined;
  if (status === "failed") return { targetSha, status } as const;
  const files = status === "completed" ? parseGoReferenceFiles(value.files) : undefined;
  return files ? { targetSha, status: "completed", files } as const : undefined;
}
