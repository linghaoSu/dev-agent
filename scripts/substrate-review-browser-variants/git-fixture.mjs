import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const seed = `
set -eu
path=$1
git init -q --object-format=sha1 --initial-branch=main "$path"
printf '%s\\n' 'Isolated stock Codex review fixture' > "$path/README.md"
git -C "$path" add README.md
export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid GIT_AUTHOR_DATE=2001-09-09T01:46:40Z
export GIT_COMMITTER_NAME=Fixture GIT_COMMITTER_EMAIL=fixture@example.invalid GIT_COMMITTER_DATE=2001-09-09T01:46:40Z
git -C "$path" commit -q --no-gpg-sign -m 'Seed workspace'
git -C "$path" rev-parse HEAD
`;

export function seedGitFixture() {
  const scratch = mkdtempSync(join(tmpdir(), "substrate-browser-git-"));
  const repo = join(scratch, "repo");
  const targetSha = execFileSync("/bin/sh", ["-c", seed, "seed", repo], { encoding: "utf8" }).trim();
  mkdirSync(join(scratch, "synthetic"));
  const published = join(scratch, "synthetic", "project.git");
  execFileSync("git", ["clone", "--quiet", "--bare", repo, published]);
  writeFileSync(join(published, "git-daemon-export-ok"), "");
  return { scratch, targetSha };
}

export function serveGitFixture(app, verify) {
  const { scratch, targetSha } = seedGitFixture();
  app.addContentTypeParser("application/x-git-upload-pack-request", { parseAs: "buffer" }, (_request, value, done) => done(null, value));
  app.route({
    method: ["GET", "POST"], url: "/synthetic/project.git/*", bodyLimit: 64 * 1024,
    async handler(request, reply) {
      if (!await verify(request.headers.authorization)) return reply.code(401).send();
      const url = new URL(request.url, "http://localhost");
      if (!(request.method === "GET" && url.pathname === "/synthetic/project.git/info/refs" && url.search === "?service=git-upload-pack") &&
        !(request.method === "POST" && url.pathname === "/synthetic/project.git/git-upload-pack" && !url.search)) {
        return reply.code(404).send();
      }
      const backend = spawnSync("git", ["http-backend"], {
        input: request.body,
        env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: scratch, PATH_INFO: url.pathname,
          REQUEST_METHOD: request.method, QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: request.headers["content-type"] ?? "",
          CONTENT_LENGTH: request.headers["content-length"] ?? "",
          HTTP_GIT_PROTOCOL: request.headers["git-protocol"] ?? "" },
        maxBuffer: 2 * 1024 * 1024,
        timeout: 5000,
      });
      if (backend.status !== 0) return reply.code(502).send();
      const boundary = backend.stdout.indexOf("\r\n\r\n");
      if (boundary < 0) return reply.code(502).send();
      const headers = backend.stdout.subarray(0, boundary).toString("ascii").split("\r\n");
      if (headers.some(header => header.startsWith("Status:"))) return reply.code(502).send();
      const contentType = headers.find(header => header.startsWith("Content-Type: "))?.slice("Content-Type: ".length);
      if (!contentType) return reply.code(502).send();
      return reply.type(contentType).send(backend.stdout.subarray(boundary + 4));
    },
  });
  return targetSha;
}
