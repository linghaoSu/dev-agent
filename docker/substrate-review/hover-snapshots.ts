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
export async function materializeHoverSnapshots(input: { repositoryUrl: string; headSha: string; baseSha?: string; startSha?: string },
  repositoryOrigin: string, directory: string, signal: AbortSignal) {
  const url = URL.parse(input.repositoryUrl);
  if (!url || url.protocol !== "https:" || url.origin !== repositoryOrigin || url.username || url.password
    || url.search || url.hash || !url.pathname.endsWith(".git") || !sha.test(input.headSha)
    || (input.baseSha !== undefined && !sha.test(input.baseSha)) || (input.startSha !== undefined && !sha.test(input.startSha))) throw new Error("Invalid pinned hover snapshot source");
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
  const verify = async (commit: string) => {
    const read = () => git(["--git-dir", repo, "rev-parse", "--verify", `${commit}^{commit}`]);
    if (!await read().catch(() => undefined)) await fetch(commit);
    if ((await read()).stdout.trim() !== commit) throw new Error("GitLab returned another hover commit");
  };
  if (input.startSha) await verify(input.startSha);
  for (const [side, commit] of [["head", input.headSha], ["base", input.baseSha]] as const) {
    if (!commit) continue;
    signal.throwIfAborted();
    await verify(commit);
    const snapshot = join(directory, side);
    await mkdir(snapshot, { mode: 0o700 });
    const diagnostic = process.env.CI_AGENT_TEST_HOVER_ARCHIVE_PIPE;
    const src = spawn("git", [...gitArgs, "--git-dir", archiveRepo, "archive", "--format=tar", commit], {
      env, signal, stdio: ["ignore", "pipe", diagnostic ? "pipe" : "ignore"],
    });
    const sink = spawn("tar", ["-x", "-f", "-", "-C", snapshot, "--no-same-owner", "--no-same-permissions",
      ...(diagnostic === "drain" ? ["--ignore-zeros"] : [])], {
      env, signal, stdio: ["pipe", "ignore", diagnostic ? "pipe" : "ignore"],
    });
    const events: string[] = [];
    const stderr = { git: 0, tar: 0 };
    if (diagnostic) {
      src.stderr?.on("data", (chunk: Buffer) => { stderr.git += chunk.length; });
      sink.stderr?.on("data", (chunk: Buffer) => { stderr.tar += chunk.length; });
      src.stdout!.on("end", () => events.push("git.stdout:end"));
      src.on("exit", (code, name) => events.push(`git:exit:${code ?? name}`));
      sink.on("exit", (code, name) => events.push(`tar:exit:${code ?? name}`));
      sink.stdin!.on("finish", () => events.push("tar.stdin:finish"));
      sink.stdin!.on("close", () => events.push(`tar.stdin:close:finished=${sink.stdin!.writableFinished}`));
    }
    let bytes = 0;
    const measured = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > archiveLimit) callback(new Error("Pinned hover snapshot exceeds its archive budget"));
        else callback(null, chunk);
      },
      ...(diagnostic === "hold" || diagnostic === "drain" ? { flush(callback: (error?: Error) => void) {
        const release = () => {
          clearTimeout(timer);
          sink.stdin!.off("close", release);
          events.push("producer:end-released");
          callback();
        };
        const timer = setTimeout(release, 500);
        sink.stdin!.once("close", release);
      } } : {}),
    });
    const exit = (child: typeof src | typeof sink) => new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(new Error("Could not materialize pinned hover snapshot")));
    });
    const children = [exit(src), exit(sink)];
    try {
      await Promise.all([pipeline(src.stdout!, measured, sink.stdin!, { signal }), ...children]);
    } catch (error) {
      events.push("pipeline:error:" + (error as NodeJS.ErrnoException).code);
      throw error;
    } finally {
      if (src.exitCode === null) src.kill();
      if (sink.exitCode === null) sink.kill();
      if (diagnostic) {
        await Promise.allSettled(children);
        console.error(JSON.stringify({ diagnostic, bytes, stderr, events }));
      }
    }
    await removeSnapshotLinks(snapshot, signal);
  }
  if (input.baseSha && input.startSha) {
    const { stdout } = await git(["--git-dir", repo, "diff", "--name-status", "-z", "--find-renames",
      input.baseSha, input.headSha, "--"]);
    return changedSnapshotFiles(stdout);
  }
  return { head: [], base: [] };
}

export function changedSnapshotFiles(output: string) {
  const fields = output.split("\0");
  const head = new Set<string>();
  const base = new Set<string>();
  for (let offset = 0; offset < fields.length - 1;) {
    const status = fields[offset++];
    const from = fields[offset++];
    if (!from || !status) throw new Error("Invalid pinned hover file list");
    if (status.startsWith("R") || status.startsWith("C")) {
      const to = fields[offset++];
      if (!to) throw new Error("Invalid pinned hover file rename");
      base.add(from);
      head.add(to);
    } else {
      if (status !== "A") base.add(from);
      if (status !== "D") head.add(from);
    }
  }
  return { head: [...head], base: [...base] };
}

async function removeSnapshotLinks(directory: string, signal: AbortSignal) {
  signal.throwIfAborted();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) await unlink(path);
    else if (entry.isDirectory()) await removeSnapshotLinks(path, signal);
  }
}
