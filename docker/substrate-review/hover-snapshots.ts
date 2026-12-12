import { execFile, spawn } from "node:child_process";
import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { promisify } from "node:util";

const exec = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
const archiveLimit = 256 * 1024 * 1024;

/** Materialize exact files, ignoring repository export filters and never invoking checkout hooks. */
export async function materializeHoverSnapshots(input: { repositoryUrl: string; headSha: string; baseSha?: string },
  repositoryOrigin: string, directory: string, signal: AbortSignal) {
  const url = URL.parse(input.repositoryUrl);
  if (!url || url.protocol !== "https:" || url.origin !== repositoryOrigin || url.username || url.password
    || url.search || url.hash || !url.pathname.endsWith(".git") || !sha.test(input.headSha)
    || (input.baseSha !== undefined && !sha.test(input.baseSha))) throw new Error("Invalid pinned hover snapshot source");
  const repo = join(directory, "pinned.git");
  const archiveRepo = join(directory, "archive.git");
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: directory, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false",
    ...(process.env.SSL_CERT_FILE ? { GIT_SSL_CAINFO: process.env.SSL_CERT_FILE } : {}) };
  const gitArgs = ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never",
    "-c", "protocol.https.allow=always", "-c", "http.followRedirects=false", "-c", "credential.helper="];
  const git = (args: string[]) => exec("git", [...gitArgs, ...args], { cwd: directory, signal, env, maxBuffer: 256 * 1024 });
  await git(["init", "--bare", "--quiet", "--template=", "--object-format=sha1", repo]);
  await git(["init", "--bare", "--quiet", "--template=", "--object-format=sha1", archiveRepo]);
  const objectDir = join(repo, "objects");
  if (!isAbsolute(objectDir)) throw new Error("Hover snapshot directory must be absolute");
  await mkdir(join(archiveRepo, "info"), { mode: 0o700, recursive: true });
  await mkdir(join(archiveRepo, "objects", "info"), { mode: 0o700, recursive: true });
  await writeFile(join(archiveRepo, "info", "attributes"), "* -export-ignore -export-subst\n", { mode: 0o600, flag: "wx" });
  await writeFile(join(archiveRepo, "objects", "info", "alternates"), `${objectDir}\n`, { mode: 0o600, flag: "wx" });
  const fetch = (commit: string) => git(["--git-dir", repo, "-c", "http.extraHeader=Authorization: Bearer substrate-egress-placeholder",
    "fetch", "--no-tags", "--recurse-submodules=no", "--", url.href, commit]);
  await fetch(input.headSha);
  for (const [side, commit] of [["head", input.headSha], ["base", input.baseSha]] as const) {
    if (!commit) continue;
    signal.throwIfAborted();
    const read = () => git(["--git-dir", repo, "rev-parse", "--verify", `${commit}^{commit}`]);
    if (!await read().catch(() => undefined)) await fetch(commit);
    if ((await read()).stdout.trim() !== commit) throw new Error("GitLab returned another hover commit");
    const snapshot = join(directory, side);
    await mkdir(snapshot, { mode: 0o700 });
    const src = spawn("git", [...gitArgs, "--git-dir", archiveRepo, "archive", "--format=tar", commit], {
      env, signal, stdio: ["ignore", "pipe", "ignore"],
    });
    const sink = spawn("tar", ["-x", "-f", "-", "-C", snapshot, "--no-same-owner", "--no-same-permissions"], {
      env, signal, stdio: ["pipe", "ignore", "ignore"],
    });
    let bytes = 0;
    const measured = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > archiveLimit) callback(new Error("Pinned hover snapshot exceeds its archive budget"));
        else callback(null, chunk);
      },
    });
    const exit = (child: typeof src | typeof sink) => new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(new Error("Could not materialize pinned hover snapshot")));
    });
    try {
      await Promise.all([pipeline(src.stdout, measured, sink.stdin, { signal }), exit(src), exit(sink)]);
    } finally {
      if (src.exitCode === null) src.kill();
      if (sink.exitCode === null) sink.kill();
    }
    await removeSnapshotLinks(snapshot, signal);
  }
}

async function removeSnapshotLinks(directory: string, signal: AbortSignal) {
  signal.throwIfAborted();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) await unlink(path);
    else if (entry.isDirectory()) await removeSnapshotLinks(path, signal);
  }
}
