/**
 * Phase 2 2.3-4: the agent input writer of a workspace on this server's own disk (the Docker runner's, and the review
 * view's snapshot). Moved verbatim from modules/review-view/run.ts (its writeInputFiles and three helpers), so what lands
 * on disk — paths, contents, modes, order, the `info/exclude` line and the refusal messages — is what it was.
 *
 * The workspace may be the MR's checkout, so anything on the input path may have been committed by the MR author. A
 * directory or file committed as a symlink would otherwise make the server write wherever it points, outside the
 * workspace. So no link is ever followed: each directory level must be a real directory (or absent, and is then
 * created), the resolved directory must still sit inside the workspace, and the files are opened with O_NOFOLLOW.
 * The refusal messages keep their original wording for existing review view callers.
 */
import { execFile as execFileCallback } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { appendFile, lstat, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import type { ProjectPlatformInputFile, ProjectPlatformInputWriter } from "./ports/project-platform-input.ts";
import type { AgentInputWriter } from "./ports/task-handler.ts";
import { dockerProjectPlatformInputPath } from "./workspace-container-path.ts";

const execFileAsync = promisify(execFileCallback);

/** Writes into `workspacePath` on this server's disk; the top level of each written directory is kept out of git. */
export function hostAgentInputWriter(workspacePath: string, options?: { skipGitExclude?: true }): AgentInputWriter {
  return {
    async writeFiles(relativeDirectory, files, remove = []) {
      const directory = await ensureRealInputDirectory(workspacePath, relativeDirectory);
      for (const name of remove) {
        // unlink never follows a symlink: at worst it removes the link itself.
        await unlink(path.join(directory, name)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
      for (const [name, content] of Object.entries(files)) {
        await writeFileNoFollow(path.join(directory, name), content);
      }
      if (!options?.skipGitExclude) await excludeFromGit(workspacePath, `/${relativeDirectory.split("/")[0]}/`);
    },
  };
}

/** The Docker runner mounts its existing project scratch directory at the work root. */
export function hostProjectPlatformInputWriter(workspacePath: string, file: ProjectPlatformInputFile): ProjectPlatformInputWriter {
  const writer = hostAgentInputWriter(workspacePath, { skipGitExclude: true });
  return {
    path: dockerProjectPlatformInputPath(file),
    writeInput: (input) => writer.writeFiles(".", { [file]: `${JSON.stringify(input, null, 2)}\n` }),
  };
}

async function ensureRealInputDirectory(workspacePath: string, relativeDirectory: string): Promise<string> {
  const root = await realpath(workspacePath);
  let current = root;
  for (const segment of relativeDirectory.split("/")) {
    current = path.join(current, segment);
    const stat = () => lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    let stats = await stat();
    if (!stats) {
      // A parallel group round (review-view-design §17.2) may create the shared levels first.
      await mkdir(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      stats = await stat();
    }
    if (!stats?.isDirectory()) {
      throw new Error(`Refusing to write review view inputs: ${path.relative(root, current)} in the workspace is not a plain directory`);
    }
  }
  const resolved = await realpath(current);
  if (resolved !== current) {
    throw new Error(`Refusing to write review view inputs: ${relativeDirectory} resolves outside the workspace`);
  }
  return current;
}

async function writeFileNoFollow(filePath: string, content: string): Promise<void> {
  // O_NOFOLLOW makes open() fail with ELOOP on a symlink instead of following it.
  const handle = await open(filePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW, 0o644)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ELOOP") {
        throw new Error(`Refusing to write review view inputs: ${path.basename(filePath)} in the workspace is a symlink`);
      }
      throw error;
    });
  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

async function excludeFromGit(workspacePath: string, pattern: string): Promise<void> {
  let excludePath: string;
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: workspacePath, timeout: 10_000 });
    excludePath = path.resolve(workspacePath, stdout.trim());
  } catch {
    return;
  }
  const current = await readFile(excludePath, "utf8").catch(() => "");
  if (current.split("\n").some((line) => line.trim() === pattern)) {
    return;
  }
  await mkdir(path.dirname(excludePath), { recursive: true });
  await appendFile(excludePath, `${current === "" || current.endsWith("\n") ? "" : "\n"}${pattern}\n`, "utf8");
}
