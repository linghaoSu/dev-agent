import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
const toolchain = /^go1\.\d{1,3}(?:\.\d{1,3}|(?:beta|rc)\d{1,3})?$/;
const paths = { snapshots: "/run/ci-agent-go-snapshots", cache: "/run/ci-agent-go-cache", tools: "/opt/ci-agent-goindex" };

interface GoPreparedModule {
  side: "head" | "base";
  path: string;
  state: "ready" | "toolchain-unavailable" | "dependencies-incomplete";
  toolchain?: string;
  vendored?: true;
}

interface GoPrewarmResult {
  state: "ready" | "partial";
  headSha: string;
  baseSha?: string;
  toolchain: string;
  modules: GoPreparedModule[];
}

interface Config {
  snapshotRoot: string;
  cache: string;
  tools: string;
  proxy: string;
  sumDb?: string;
  caFile?: string;
}

function safeRelativeModule(path: unknown): path is string {
  return typeof path === "string" && (path === "." || /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/.test(path))
    && path.length <= 512;
}

/** No direct or private-module proxy bypass is valid in this Actor. */
export function goPrewarmEnvironment(config: Config) {
  const configured = config.proxy.split(",").map(value => value.trim());
  if (configured.at(-1) === "direct") configured.pop();
  if (!configured.length || !configured.every(value => {
    const parsed = URL.parse(value);
    return parsed?.protocol === "https:" && !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
  })) throw new Error("Native Go preparation requires a permitted HTTPS module proxy");
  const base = {
    PATH: "/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin",
    HOME: config.cache,
    GOMODCACHE: join(config.cache, "mod"),
    GOCACHE: join(config.cache, "build"),
    GOFLAGS: "-modcacherw",
    GOTOOLCHAIN: "auto",
    GOENV: "off",
    GOTELEMETRY: "off",
    CGO_ENABLED: "0",
    GOVCS: "*:off",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GOPROXY: configured.join(","),
    GONOPROXY: "none",
    GONOSUMDB: "none",
  };
  return { ...base, ...(config.sumDb ? { GOSUMDB: config.sumDb } : {}),
    ...(config.caFile ? { SSL_CERT_FILE: config.caFile } : {}) };
}

interface PrepareCommandResult {
  modules: unknown;
  toolchain?: unknown;
  buildError?: unknown;
}

type PrepareCommand = (request: string, env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<PrepareCommandResult>;

const prepare: PrepareCommand = async (request, env, timeoutMs) => {
  // GNU timeout controls the process group, including Go toolchain subprocesses.
  const { stdout } = await exec("timeout", ["--kill-after=2s", `${timeoutMs / 1000}s`, "ci-agent-goindex", "prepare", request], {
    env, maxBuffer: 1024 * 1024, encoding: "utf8",
  });
  return JSON.parse(stdout) as PrepareCommandResult;
};

export async function prewarmGoSnapshots(value: unknown, config: Config, command: PrepareCommand = prepare): Promise<GoPrewarmResult> {
  const input = value as { headSha?: string; baseSha?: string; timeoutMs?: number; modules?: Array<{ side?: string; path?: string }> } | undefined;
  if (typeof input?.headSha !== "string" || !sha.test(input.headSha)
    || (input.baseSha !== undefined && (typeof input.baseSha !== "string" || !sha.test(input.baseSha)))
    || typeof input.timeoutMs !== "number" || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1_000 || input.timeoutMs > 10 * 60_000
    || !Array.isArray(input.modules) || input.modules.length < 1 || input.modules.length > 64) {
    throw new Error("Invalid native Go preparation request");
  }
  const env = goPrewarmEnvironment(config);
  const expected = new Map<string, Pick<GoPreparedModule, "side" | "path">>();
  for (const module of input.modules) {
    const { side, path } = module ?? {};
    if ((side !== "head" && (side !== "base" || !input.baseSha)) || !safeRelativeModule(path)) {
      throw new Error("Invalid native Go snapshot module");
    }
    const root = resolve(config.snapshotRoot, side);
    const dir = resolve(root, path);
    if ((dir !== root && !dir.startsWith(root + sep)) || await realpath(dir) !== dir || expected.has(dir)) {
      throw new Error("Native Go module is outside its pinned snapshot");
    }
    const manifest = await lstat(join(dir, "go.mod"));
    if (!manifest.isFile() || manifest.size > 128 * 1024) throw new Error("Invalid pinned Go module manifest");
    expected.set(dir, { side, path });
  }
  await mkdir(config.cache, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(config.cache, "request-"));
  try {
    const request = join(scratch, "go-prepare.json");
    const binDir = join(config.cache, "bin");
    await writeFile(request, JSON.stringify({ modules: [...expected.keys()], binDir, src: config.tools }), { flag: "wx", mode: 0o600 });
    let result: PrepareCommandResult;
    try { result = await command(request, env, input.timeoutMs); }
    catch { throw new Error("Native Go preparation failed or exceeded its time budget"); }
    if (typeof result?.toolchain !== "string" || !toolchain.test(result.toolchain) || result.buildError || !Array.isArray(result.modules)) {
      throw new Error("Invalid native Go toolchain result");
    }
    const modules: GoPreparedModule[] = [];
    for (const prepared of result.modules as Array<{ dir: string; goVersion?: string; toolchainError?: string; downloadError?: string; vendored?: boolean }>) {
      const module = expected.get(prepared?.dir);
      if (!module || (!prepared.toolchainError && (typeof prepared.goVersion !== "string" || !toolchain.test(prepared.goVersion)))) {
        throw new Error("Invalid native Go module result");
      }
      expected.delete(prepared.dir);
      const state = prepared.toolchainError ? "toolchain-unavailable" : prepared.downloadError ? "dependencies-incomplete" : "ready";
      modules.push({ ...module, state, ...(prepared.goVersion ? { toolchain: prepared.goVersion } : {}),
        ...(prepared.vendored === true ? { vendored: true } : {}) });
    }
    if (expected.size) throw new Error("Go preparation did not report every requested module");
    return { headSha: input.headSha, ...(input.baseSha ? { baseSha: input.baseSha } : {}), toolchain: result.toolchain,
      state: modules.every(module => module.state === "ready") ? "ready" : "partial", modules };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main(inputFile: string | undefined) {
  if (!inputFile) throw new Error("Native Go preparation ledger is required");
  const fd = await open(inputFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let value: unknown;
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.size > 64 * 1024) throw new Error("Invalid native Go preparation ledger");
    // Bound the read even if a concurrent writer grows the file between stat and read.
    const bytes = Buffer.alloc(64 * 1024 + 1);
    const { bytesRead } = await fd.read(bytes);
    if (bytesRead > 64 * 1024) throw new Error("Invalid native Go preparation ledger");
    value = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")) as unknown;
  } finally { await fd.close(); }
  const result = await prewarmGoSnapshots(value, {
    snapshotRoot: paths.snapshots, cache: paths.cache, tools: paths.tools, proxy: process.env.CI_AGENT_GO_PROXY ?? "",
    sumDb: process.env.CI_AGENT_GO_SUMDB, caFile: process.env.SSL_CERT_FILE,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv[2]).catch(() => {
    process.stderr.write("Native Go dependency preparation failed\n");
    process.exitCode = 1;
  });
}
