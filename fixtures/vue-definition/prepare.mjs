// Reuse the locked Vue workspace, not the preinstalled trees used for caller parity.
import "../substrate-reference-index/prepare.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";

const dir = process.argv[2];
const seed = join(dir, "seed");
const guest = join(dir, "guest");
const git = (...args) => execFileSync("git", args, { cwd: seed, encoding: "utf8", env: { ...process.env,
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
} }).trim();
const commit = (file, message) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", message, "--", file);
const card = join(seed, "src/Card.vue");
writeFileSync(card, readFileSync(card, "utf8").replace("return label();", "return label().trim();"));
commit("src/Card.vue", "Trim the label");
assert.equal(git("diff", "--name-only", "HEAD^", "HEAD"), "src/Card.vue");
const head = git("rev-parse", "HEAD");
// A valid lockfile-only revision keeps the package versions and archive sources constant.
git("switch", "-qc", "lock-variant", "HEAD^");
const lock = join(seed, "pnpm-lock.yaml");
writeFileSync(lock, readFileSync(lock, "utf8") + "\n# lockfile-only revision\n");
commit("pnpm-lock.yaml", "Update lockfile only");
git("restore", "--source", head, "--", "src/Card.vue");
commit("src/Card.vue", "Trim the label");
git("switch", "-q", "--detach", head);
for (const side of ["", "^"]) {
  assert.equal(git("diff", "--name-only", "HEAD" + side, "lock-variant" + side), "pnpm-lock.yaml");
  for (const ref of ["HEAD", "lock-variant"]) {
    const sha = git("rev-parse", ref + side);
    git("archive", "--output", join(guest, sha + ".tar"), sha);
  }
}

// Record only public package archives from one frozen install. The guests have
// no network egress or pre-populated store. pnpm checks the lock on every install.
const archives = join(guest, "packages");
mkdirSync(archives);
const mirror = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  assert.match(path, /^\/[\w@./+-]+\.tgz$/);
  const download = await fetch("https://registry.npmjs.org" + path);
  if (!download.ok) return res.writeHead(download.status).end();
  const bytes = Buffer.from(await download.arrayBuffer());
  writeFileSync(join(archives, createHash("sha256").update(path).digest("hex")), bytes);
  res.end(bytes);
});
const source = join(dir, "prefetch");
mkdirSync(source);
execFileSync("tar", ["-xf", join(guest, head + ".tar"), "-C", source]);
await once(mirror.listen(0, "127.0.0.1"), "listening");
try {
  await promisify(execFile)("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile",
    "--store-dir", join(dir, "prefetch-store"), "--config.registry=http://127.0.0.1:" + mirror.address().port + "/"],
  { cwd: source, timeout: 120_000 });
  assert.ok(readdirSync(archives).length, "no package archives recorded");
} finally {
  mirror.close();
  mirror.closeAllConnections();
}
