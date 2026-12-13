import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("checks the Session capability only with the full Session and Codex base verification", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-turn-"));
  const receipt = join(dir, "receipt.json");
  const verifier = fileURLToPath(new URL("../scripts/verify-substrate-addon-image.sh", import.meta.url));
  const releaseTag = "v0.0.0-dev.fixture", releaseCommit = "a".repeat(40), recipe = "b".repeat(40);
  const baseRecipe = "c".repeat(40), version = "0.174.0";
  const base = "ghcr.io/linghaosu/dev-agent-substrate-codex@sha256:" + "d".repeat(64);
  const image = "ghcr.io/linghaosu/dev-agent-substrate-codex-session@sha256:" + "e".repeat(64);
  try {
    writeFileSync(receipt, JSON.stringify({ version: 1, platform: "linux/amd64", repository: "linghaoSu/dev-agent",
      component: "codex-session", releaseTag, releaseCommit, recipeCommit: recipe, imageVersion: version, image,
      baseImage: base, baseRecipeCommit: baseRecipe }));
    writeFileSync(join(dir, "gh"), `#!/bin/bash
[[ "$*" == *"--source-ref refs/heads/main"* && "$*" == *"--deny-self-hosted-runners"* ]] || exit 1
case "$3" in
  oci://${image}) [[ "$*" == *"--source-digest ${recipe}"* && "$UNSIGNED" != session ]] ;;
  oci://${base}) [[ "$*" == *"--source-digest ${baseRecipe}"* && "$UNSIGNED" != base ]] ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    writeFileSync(join(dir, "docker"), `#!/bin/bash
case "\${!#}" in
  "${image}") component=codex-session; rev=${recipe}; layers='["root","peer"]' ;;
  "${base}") component=codex; rev=${baseRecipe}; layers='["root"]' ;;
  *) exit 1 ;;
esac
case "$*" in
  *" pull "*) exit 0 ;;
  *Architecture*) echo linux/amd64 ;;
  *image.source*) echo https://github.com/linghaoSu/dev-agent ;;
  *image.revision*) echo "$rev" ;;
  *image.version*|*codex-cli.version*) echo ${version} ;;
  *substrate.component*) echo "$component" ;;
  *substrate.session-turn*) echo "$LABEL" ;;
  *substrate.codex-base-recipe-commit*) echo ${baseRecipe} ;;
  *substrate.codex-base*) echo ${base} ;;
  *RootFS.Layers*) echo "$layers" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const verify = (label: string, unsigned = "", flags = ["--session-turn"]) => spawnSync("bash", [
      verifier, ...flags, receipt, "codex-session", releaseTag, releaseCommit, recipe, version, image, base, baseRecipe,
    ], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, LABEL: label, UNSIGNED: unsigned } });
    expect(verify("", "", []).stdout).toBe(`${image}\n`);
    expect(verify("v1").stdout).toBe(`${image}\n`);
    for (const label of ["", "v10", "<no value>"]) expect(verify(label).status).not.toBe(0);
    for (const role of ["session", "base"]) expect(verify("v1", role).status).not.toBe(0);
    for (const flag of ["--schema-only", "--private-question"]) {
      expect(verify("v1", "", ["--session-turn", flag]).status).not.toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
