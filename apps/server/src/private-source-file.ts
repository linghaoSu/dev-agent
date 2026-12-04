import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

export async function readPrivateSourceFile(root: string, relative: string, limit = 1024 * 1024): Promise<Buffer | undefined> {
  if (!path.isAbsolute(root) || !relative || path.isAbsolute(relative) || relative.includes("\0") || relative.includes("\\") ||
      relative.split(path.sep).some((part) => !part || part === "." || part === "..") || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("Invalid AX private source path or limit");
  }
  // Server-owned source directories may be refreshed by the credential writer;
  // each final file is opened once without following a substituted symlink.
  let directory = root;
  for (const part of ["", ...relative.split(path.sep).slice(0, -1)]) {
    directory = path.join(directory, part);
    try {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("AX private source directory must be a plain directory");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  let handle;
  try {
    handle = await open(path.join(root, relative), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("AX private source file cannot be safely opened");
  }
  try {
    const info = await handle.stat();
    // ponytail: native auth files are capped at 1 MiB; larger formats need a reviewed limit.
    if (!info.isFile() || info.size > limit) throw new Error("AX private source file is not a bounded regular file");
    const buffer = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) throw new Error("AX private source file is too large");
    if (size !== info.size) throw new Error("AX private source file changed during transfer");
    return buffer.subarray(0, size);
  } finally { await handle.close(); }
}
