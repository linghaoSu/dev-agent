// Only the disposable package producer can reach the public registry. The
// volume and checkout outlive it, but neither its HOME nor node_modules do.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { chmodSync, chownSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const cache = "/run/ci-agent-vue-cache";
if (process.argv[2] === "seed") {
  chmodSync(cache, 0o700);
  chownSync(cache, 1000, 1000);
  chownSync("/workspace", 1000, 1000);
  process.chdir("/workspace");
  process.setgroups([]);
  process.setgid(1000);
  process.setuid(1000);
  writeFileSync("package.json", JSON.stringify({
    name: "offline-mr", private: true, type: "module",
    scripts: { "test:unit": "vitest run --maxWorkers=1 --minWorkers=1", postinstall: "touch /workspace/forbidden-hook" },
    devDependencies: { "@rsbuild/core": "1.1.14", vitest: "1.6.1" },
  }));
  mkdirSync("src");
  writeFileSync("src/title.js", 'export const title = "offline-installed";');
  writeFileSync("src/title.test.js", 'import { test, expect } from "vitest"; import { title } from "./title.js"; test("restored title", () => expect(title).toBe("offline-installed"));');
  writeFileSync("src/index.js", `
    import { title } from "./title.js";
    document.body.style.background = "#16a34a";
    const heading = document.createElement("h1");
    heading.textContent = title;
    heading.style.cssText = "color:white;background:#16a34a;padding:64px";
    document.body.append(heading);
  `);
  execFileSync("pnpm", ["install", "--ignore-scripts", "--store-dir", cache + "/store", "--fetch-retries=1"],
    { env: { HOME: "/home/node", PATH: process.env.PATH, CI: "1" }, timeout: 80_000, stdio: "inherit" });
  rmSync("node_modules", { recursive: true });
  writeFileSync(".pnpmfile.cjs", 'require("node:fs").writeFileSync("/workspace/forbidden-hook", "bad");');
}

// Called by the synthetic agent only after the real supervisor's offline install.
export async function serve() {
  const { mode, uid, gid } = statSync(cache);
  assert.deepEqual([mode & 0o777, uid, gid], [0o700, 1000, 1000]);
  // Resolve the optional native dependency through pnpm's actual package links.
  const project = createRequire("/workspace/package.json");
  const builder = createRequire(project.resolve("@rsbuild/core"));
  const rspack = createRequire(builder.resolve("@rspack/core"));
  const binding = createRequire(rspack.resolve("@rspack/binding"));
  const native = "@rspack/binding-linux-x64-gnu";
  assert.equal(binding(native + "/package.json").version, "1.1.8");
  binding(native);
  const env = { npm_config_ignore_pnpmfile: "true", HOME: "/home/node", PATH: process.env.PATH, CI: "1" };
  execFileSync("pnpm", ["run", "test:unit"], { env, timeout: 15_000, stdio: ["ignore", "ignore", "inherit"] });
  const server = spawn("./node_modules/.bin/rsbuild", ["dev", "--host", "127.0.0.1", "--port", "4173"],
    { env, stdio: ["ignore", "ignore", "inherit"] });
  const signal = AbortSignal.timeout(15_000);
  while (!signal.aborted) {
    assert.equal(server.exitCode, null);
    if (await fetch("http://127.0.0.1:4173", { signal }).then(r => r.ok, () => false)) return server;
    await delay(100, null, { signal });
  }
  throw new Error("Rsbuild did not start on the isolated loopback");
}
