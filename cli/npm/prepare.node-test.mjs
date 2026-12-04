import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";

const execute = promisify(execFile), here = path.dirname(fileURLToPath(import.meta.url));
const release = process.env.CI_AGENT_TEST_RELEASE_DIR;

test("actual packaged native binary, npm exec, watch, and integrity failure", { skip: !release, timeout: 30000 }, async () => {
  const version = path.basename(path.resolve(release)), scope = `ci-agent-test-${randomUUID().slice(0, 8)}`;
  const npmEnvironment = { ...process.env, npm_config_userconfig: "/dev/null", npm_config_registry: "https://registry.npmjs.org/" };
  const temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ci-agent-npm-"));
  let directory;
  try {
    const prepared = JSON.parse(execFileSync(process.execPath, [path.join(here, "prepare.mjs"), "--scope", scope, "--version", version, "--release-dir", release], { encoding: "utf8" }));
    directory = prepared.directory;
    const result = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", temporary], { cwd: directory, encoding: "utf8", env: npmEnvironment }))[0];
    const expected = ["README.md", "bin/ci-agent.mjs", "bin/darwin_amd64/ci-agent", "bin/darwin_arm64/ci-agent", "bin/linux_amd64/ci-agent", "bin/linux_arm64/ci-agent", "integrity.json", "package.json"];
    assert.deepEqual(result.files.map(file => file.path).sort(), expected.sort());
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
    assert.equal(manifest.version, version); assert.equal(manifest.scripts, undefined); assert.equal(manifest.dependencies, undefined);
    const executed = execFileSync("npm", ["exec", "--offline", "--yes", "--ignore-scripts", "--package", `file:${directory}`, "--", "ci-agent", "--version"], { cwd: temporary, encoding: "utf8", timeout: 20000, env: npmEnvironment });
    assert.equal(executed.trim(), `ci-agent ${version}`);
    const extracted = path.join(temporary, "extracted"); fs.mkdirSync(extracted);
    execFileSync("tar", ["-xzf", path.join(temporary, result.filename), "-C", extracted]);
    const wrapper = path.join(extracted, "package", "bin", "ci-agent.mjs");
    let watchCalls = 0;
    const server = http.createServer((request, response) => {
      assert.equal(request.method, "GET"); assert.equal(request.headers.authorization, undefined);
      assert.equal(new URL(request.url, "http://local").pathname, "/api/tasks/existing-task/watch"); watchCalls++;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ logs: [{ id: "nonce-row", sequence: "1", stream: "stdout", message: "synthetic-npm-watch-nonce\n" }], cursor: "1", status: "COMPLETED", hasMore: false, control: { mode: "AUTO", capabilities: { watch: true, takeover: false } } }));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const { stdout } = await execute(process.execPath, [wrapper, "attach", "existing-task", "--server", `http://127.0.0.1:${server.address().port}`, "--no-browser"], { timeout: 10000 });
      assert.equal(stdout, "synthetic-npm-watch-nonce\n"); assert.equal(watchCalls, 1);
      const target = `${process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`;
      fs.appendFileSync(path.join(extracted, "package", "bin", target, "ci-agent"), "tampered");
      await assert.rejects(execute(process.execPath, [wrapper, "attach", "existing-task", "--server", `http://127.0.0.1:${server.address().port}`]), error => error.code === 1 && error.stderr.includes("packaged binary verification failed"));
      assert.equal(watchCalls, 1); // Corrupted release is refused before any task request.
    } finally { await new Promise(resolve => server.close(resolve)); }
  } finally {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("preparation rejects unsafe scope and version before producing a package", () => {
  for (const [scope, version] of [["../escape", "0.2.0"], ["valid-test", "0.2.0-../../escape"], ["valid-test", "0.2.0\n3.0.0"]]) {
    assert.throws(() => execFileSync(process.execPath, [path.join(here, "prepare.mjs"), "--scope", scope, "--version", version, "--release-dir", "unused"], { stdio: "pipe" }));
  }
});
