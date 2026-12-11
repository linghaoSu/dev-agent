#!/usr/local/bin/node
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, readlink, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

assert.equal(process.getuid(), 1000);
assert.equal(process.getgid(), 1000);
assert.equal(process.cwd(), "/workspace");
const projectInput = "/run/ci-agent-project-input/change-notice.json";
const reference = "/run/ci-agent-project-reference";
const input = JSON.parse(await readFile(projectInput, "utf8"));
assert.equal(input.projectReference.path, reference);
assert.match(input.projectReference.headSha, /^[a-f0-9]{40}$/);
assert.equal(await readFile(reference + "/evidence.txt", "utf8"), "pinned revision\n");
const denied = error => ["EACCES", "EPERM", "EROFS"].includes(error?.code);
await assert.rejects(() => appendFile(projectInput, "changed"), denied);
await assert.rejects(() => appendFile(reference + "/evidence.txt", "changed"), denied);
await assert.rejects(() => appendFile(reference + "/evidence-link.txt", "changed"), denied);
const untrusted = await mkdtemp(join(tmpdir(), "profile-uid1000-"));
await symlink(reference + "/evidence.txt", untrusted + "/local-link");
await assert.rejects(() => appendFile(untrusted + "/local-link", "changed"), denied);
for (const fd of await readdir("/proc/self/fd")) {
  const path = await readlink("/proc/self/fd/" + fd).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  assert.ok(!path?.startsWith(reference) && path !== projectInput, "trusted files must not be inherited");
}
const output = process.argv[process.argv.indexOf("--output-last-message") + 1];
await writeFile(output, JSON.stringify({
  summary: "UID 1000 read the pinned head and could not change reference or input",
  items: [{ changeId: "fixture:api", wire: "Verified immutable evidence" }],
}));
