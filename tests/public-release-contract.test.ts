import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const require = createRequire(new URL("../packages/shared/package.json", import.meta.url));
const yaml = require("js-yaml") as { load: (source: string) => any };
const release = yaml.load(read(".github/workflows/ci-and-release.yml"));

describe("public release workflow", () => {
  it("keeps unprivileged checks separate from release image writes", () => {
    expect(release.permissions).toEqual({ contents: "read" });
    for (const name of ["validate", "cli", "postgres"]) {
      expect(release.jobs[name].permissions).toBeUndefined();
    }
    expect(release.jobs.images.permissions).toEqual({ contents: "read", packages: "write" });
    expect(release.jobs.images.if).toContain("github.event_name == 'release'");
    expect(release.jobs.images.needs).toEqual(["validate", "cli", "postgres", "release-state"]);
    expect(release.jobs["deployment-manifest"].needs).toBe("images");
  });

  it("builds the CLI downloads before packaging the web image", () => {
    expect(release.jobs.cli.steps.some((step: { with?: { path?: string } }) => step.with?.path === "cli/dist/")).toBe(true);
    expect(read("scripts/github-build-image.sh")).toContain("REQUIRE_CLI=1");
    expect(read("docker/web.Dockerfile")).toContain("ARG REQUIRE_CLI=0");
  });

  it("verifies original digest references before retrying a published release", () => {
    const plan = release.jobs["release-state"].steps.map((step: { run?: string }) => step.run ?? "").join("\n");
    expect(plan).toContain("scripts/github-release-manifest.sh deployment-manifest.json");
    expect(plan).not.toContain("docker login");
    expect(release.jobs.images.if).toContain("needs.release-state.outputs.published == 'false'");
  });

  it("checks each digest without registry credentials before attaching the manifest", () => {
    const attach = release.jobs["deployment-manifest"].steps.find((step: { run?: string }) => step.run)?.run;
    expect(attach).toMatch(/scripts\/github-release-manifest\.sh deployment-manifest\.json[\s\S]+gh release upload/);

    const directory = mkdtempSync(join(tmpdir(), "public-release-"));
    const manifest = join(directory, "manifest.json");
    const receipt = join(directory, "requests");
    const repository = "sample/dev-agent";
    const commit = "a".repeat(40);
    const tag = "v0.1.0";
    const images = Object.fromEntries(
      ["ci-tools", "postgres", "runner", "server", "web"].map(component => [
        component, `ghcr.io/${repository}-${component}@sha256:${"b".repeat(64)}`,
      ]),
    );
    try {
      writeFileSync(manifest, JSON.stringify({ version: 1, repository, commit, tag, images }));
      writeFileSync(join(directory, "docker"), `#!/usr/bin/env bash
set -euo pipefail
[[ "$#" == 6 && "$1" == --config && "$2" != "$DOCKER_CONFIG" && "$3 $4 $5" == "buildx imagetools inspect" ]]
if printenv DOCKER_AUTH_CONFIG >/dev/null; then exit 1; fi
[[ "$BUILDX_CONFIG" == "$2/buildx" ]]
jq -e '. == {"auths":{"ghcr.io":{}}}' "$2/config.json" >/dev/null
printf '%s\\n' "$6" >> "$RECEIPT"
[[ "$6" != "$HIDDEN_IMAGE" ]]
`, { mode: 0o700 });
      const check = (hiddenImage: string) => spawnSync("bash", [
        fileURLToPath(new URL("../scripts/github-release-manifest.sh", import.meta.url)), manifest,
      ], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: [directory, process.env.PATH].join(":"),
          DOCKER_CONFIG: join(directory, "authenticated-docker"),
          DOCKER_AUTH_CONFIG: JSON.stringify({ auths: { "ghcr.io": { auth: "fixture-only" } } }),
          BUILDX_CONFIG: join(directory, "authenticated-buildx"),
          GITHUB_REPOSITORY: repository,
          GITHUB_SHA: commit,
          RELEASE_TAG: tag,
          RECEIPT: receipt,
          HIDDEN_IMAGE: hiddenImage,
        },
      });
      expect(check("").status).toBe(0);
      expect(readFileSync(receipt, "utf8").trim().split("\n")).toEqual(Object.values(images));
      const inaccessible = check(images.runner);
      expect(inaccessible.status).toBe(1);
      expect(inaccessible.stderr).toContain(`Cannot read ${images.runner} anonymously`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
