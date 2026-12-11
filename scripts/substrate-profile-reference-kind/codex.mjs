#!/usr/local/bin/node
import assert from "node:assert/strict";
import { appendFile, lstat, mkdtemp, readFile, readlink, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let phase = "identity";
try {
  assert.equal(process.getuid(), 1000);
  assert.equal(process.getgid(), 1000);
  assert.equal(process.cwd(), "/workspace");
  const projectInput = "/run/ci-agent-project-input/change-notice.json";
  const reference = "/run/ci-agent-project-reference";
  phase = "verify-sealed-modes";
  for (const [path, mode] of [[reference, 0o555], [join(projectInput, ".."), 0o555], [projectInput, 0o444]]) {
    const metadata = await lstat(path);
    assert.equal(metadata.uid, 0);
    assert.equal(metadata.mode & 0o777, mode);
    assert.equal(metadata.isSymbolicLink(), false);
  }
  phase = "read-input";
  const input = JSON.parse(await readFile(projectInput, "utf8"));
  assert.equal(input.projectReference.path, reference);
  assert.match(input.projectReference.headSha, /^[a-f0-9]{40}$/);
  phase = "read-reference";
  assert.equal(await readFile(reference + "/evidence.txt", "utf8"), "pinned revision\n");
  const denied = error => ["EACCES", "EPERM", "EROFS"].includes(error?.code);
  phase = "direct-input";
  await assert.rejects(() => appendFile(projectInput, "changed"), denied);
  phase = "direct-reference";
  await assert.rejects(() => appendFile(reference + "/evidence.txt", "changed"), denied);
  phase = "tracked-link";
  await assert.rejects(() => appendFile(reference + "/evidence-link.txt", "changed"), denied);
  phase = "local-link";
  const untrusted = await mkdtemp(join(tmpdir(), "profile-uid1000-"));
  await symlink(reference + "/evidence.txt", untrusted + "/local-link");
  await assert.rejects(() => appendFile(untrusted + "/local-link", "changed"), denied);
  phase = "inherited-fds";
  for (const fd of await readdir("/proc/self/fd")) {
    const path = await readlink("/proc/self/fd/" + fd).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    assert.ok(!path?.startsWith(reference) && path !== projectInput, "trusted files must not be inherited");
  }
  phase = "write-answer";
  const output = process.argv[process.argv.indexOf("--output-last-message") + 1];
  await writeFile(output, JSON.stringify({
    summary: "UID 1000 read the pinned head and could not change reference or input",
    items: [{ changeId: "fixture:api", wire: "Verified immutable evidence" }],
  }));
} catch (error) {
  console.error("profile-synthetic-phase=" + phase + " code=" + (["EACCES", "EPERM", "EROFS", "ENOENT", "ERR_ASSERTION"].includes(error?.code) ? error.code : "OTHER"));
  process.exitCode = 1;
}
