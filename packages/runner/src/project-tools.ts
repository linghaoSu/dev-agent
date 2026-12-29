/** Shared across preparation steps. The caller's task/operation signal may expire sooner. */
export const PROJECT_TOOL_PREPARE_TIMEOUT_MS = 600_000;

/** Trusted pull-side references. Never serialize these into the tool container or task CLI. */
export interface ProjectToolPullCredential {
  id: string;
  dockerConfigDir?: string;
}

export interface ProjectToolScope {
  projectId: number;
  taskId: string;
  environment: string;
  writable: boolean;
  image: string;
  dockerNetwork?: string;
  baseDigest: string;
  version: string;
  pullCredential?: ProjectToolPullCredential;
  /** Register before start, then forget this identity only after confirmed removal. */
  track?(name: string, uid: string): Promise<() => Promise<void>>;
}

export interface ProjectToolFile {
  path: string;
  /** Canonical base64 contents of a regular project file. */
  content: string;
  executable: boolean;
}

export interface ProjectToolRun {
  files: ProjectToolFile[];
  argv: string[];
  initialize?: string;
  writable: boolean;
  signal: AbortSignal;
}

export interface ProjectToolResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  files?: ProjectToolFile[];
  deleted?: string[];
}

/** Initialization failed before any requested project command was dispatched. */
export class ProjectToolNotStartedError extends Error {}

export interface ProjectToolSession {
  run(input: ProjectToolRun): Promise<ProjectToolResult>;
  close(): Promise<void>;
}

export interface ProjectToolArtifact {
  id: string;
  bytes: number;
  temporary?: boolean;
  missReason?: string;
  digests?: Record<string, string>;
}

export interface ProjectToolReference {
  id: string;
  scope: ProjectToolScope;
  signal: AbortSignal;
}

export interface ProjectToolBackend {
  resolve(input: { image: string; pullCredential?: ProjectToolPullCredential; signal: AbortSignal }):
    Promise<{ digest: string; baseId: string }>;
  prepare(input: { baseId: string; scope: ProjectToolScope; script: string; verify: string; tools?: string[]; signal: AbortSignal;
    parent?: { id: string; version: string; bytes: number; fullScript: string } }):
    Promise<ProjectToolArtifact>;
  verify(input: ProjectToolReference & { verify: string; tools?: string[]; digests?: Record<string, string> }): Promise<boolean>;
  open(input: ProjectToolReference): Promise<ProjectToolSession>;
  remove(input: ProjectToolReference): Promise<void>;
  destroy?(resource: { name: string; uid: string; signal: AbortSignal }): Promise<void>;
}
