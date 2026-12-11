import { chown, chmod, lstat } from "node:fs/promises";

const volume = "/run/ci-agent-go-cache";
if (process.env.CI_AGENT_GO_CACHE === volume) {
  const stats = await lstat(volume);
  if ((stats.uid !== 0 && stats.uid !== 1000) || !stats.isDirectory()) throw new Error("Invalid Go dependency volume");
  if (stats.uid === 0) {
    await chmod(volume, 0o700);
    await chown(volume, 1000, 1000);
  } else if (stats.gid !== 1000 || (stats.mode & 0o777) !== 0o700) {
    throw new Error("Restored Go dependency volume ownership changed");
  }
}
process.setgroups([]);
process.setgid(1000);
process.setuid(1000);
await import("./actor.mjs");
