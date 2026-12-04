import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";


/**
 * 系统设置 · 版本信息 reads the commit each image was built from (consolidation-plan-2026-11
 * exception, 内核 · 设置). These are read-only build args, never runtime settings: the server
 * keeps them in a file, the web bundle inlines them, and the runner image carries labels.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string) => readFile(path.join(root, file), "utf8");

describe("build provenance injection", () => {


  it("writes the server's build-info.json in the last layer, and only when a commit was given", async () => {
    const dockerfile = await read("docker/server.Dockerfile");
    const at = dockerfile.indexOf("ARG BUILD_SHA=");
    // After every install and generate step, so a new commit invalidates no cached layer.
    expect(at).toBeGreaterThan(dockerfile.lastIndexOf("RUN pnpm --filter @ci-agent/server prisma:generate"));
    expect(dockerfile.slice(at)).toContain('if [ -n "$BUILD_SHA" ]; then');
    expect(dockerfile.slice(at)).toContain("> /app/build-info.json");
    // A file, not an environment variable a deployment could override.
    expect(dockerfile).not.toMatch(/^ENV .*BUILD_SHA/m);
  });

  it("declares the web commit just before the vite build and inlines it as a constant", async () => {
    const dockerfile = await read("docker/web.Dockerfile");
    const at = dockerfile.indexOf("ARG BUILD_SHA=");
    expect(at).toBeGreaterThan(dockerfile.indexOf("RUN pnpm config set registry"));
    expect(at).toBeLessThan(dockerfile.indexOf("RUN pnpm --filter @ci-agent/web build"));
    expect(await read("apps/web/vite.config.ts")).toContain('__CI_AGENT_BUILD_SHA__: JSON.stringify(process.env.BUILD_SHA ?? "")');
  });

  it("labels the runner image with its CodeGraph version beside the agent CLI versions", async () => {
    const dockerfile = await read("docker/runner.Dockerfile");
    expect(dockerfile).toContain('io.dev-agent.codegraph.version="${CODEGRAPH_VERSION}"');
    expect(dockerfile.indexOf("io.dev-agent.codegraph.version")).toBeGreaterThan(dockerfile.indexOf("LABEL io.dev-agent.codex-cli.version"));
  });
});
