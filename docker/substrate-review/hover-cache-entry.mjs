import { chown, chmod, lstat } from "node:fs/promises";

export async function prepareCacheVolume(volume) {
  if (volume) {
    const stats = await lstat(volume);
    if ((stats.uid !== 0 && stats.uid !== 1000) || !stats.isDirectory()) throw new Error("Invalid dependency volume");
    if (stats.uid === 0) {
      await chmod(volume, 0o700);
      await chown(volume, 1000, 1000);
    } else if (stats.gid !== 1000 || (stats.mode & 0o777) !== 0o700) {
      throw new Error("Restored dependency volume ownership changed");
    }
  }
  process.setgroups([]);
  process.setgid(1000);
  process.setuid(1000);
}
