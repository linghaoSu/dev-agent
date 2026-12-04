import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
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
    expect(plan).toContain('docker buildx imagetools inspect "$image"');
    expect(release.jobs.images.if).toContain("needs.release-state.outputs.published == 'false'");
  });
});
