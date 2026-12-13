import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("requires signed ordinary Codex and an exact private launcher label, even with a matching CLI version", () => {
  const dir = mkdtempSync(join(tmpdir(), "private-question-role-"));
  const receipt = join(dir, "receipt.json");
  const verifier = fileURLToPath(new URL("../scripts/verify-substrate-addon-image.sh", import.meta.url));
  const release = "v0.0.0-dev.fixture";
  const source = "a".repeat(40);
  const recipe = "b".repeat(40);
  const version = "0.174.0";
  const image = "ghcr.io/linghaosu/dev-agent-substrate-codex@sha256:" + "e".repeat(64);
  try {
    writeFileSync(receipt, JSON.stringify({ version: 1, platform: "linux/amd64", repository: "linghaoSu/dev-agent",
      component: "codex", releaseTag: release, releaseCommit: source, recipeCommit: recipe, imageVersion: version, image }));
    writeFileSync(join(dir, "gh"), `#!/bin/bash
[[ "$1 $2 $3" == "attestation verify oci://${image}" && "$*" == *"--source-digest ${recipe}"* && "$SIGNED" == yes ]]
`, { mode: 0o700 });
    writeFileSync(join(dir, "docker"), `#!/bin/bash
[[ "\${!#}" == "${image}" ]] || exit 1
case "$*" in
  *" pull "*) exit 0 ;;
  *Architecture*) echo linux/amd64 ;;
  *image.source*) echo https://github.com/linghaoSu/dev-agent ;;
  *image.revision*) echo ${recipe} ;;
  *image.version*|*codex-cli.version*) echo ${version} ;;
  *substrate.component*) echo codex ;;
  *substrate.private-question*) echo "$LABEL" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const verify = (label: string, signed = "yes", ...flags: string[]) => spawnSync("bash", [
      verifier, ...flags, receipt, "codex", release, source, recipe, version, image,
    ], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, SIGNED: signed, LABEL: label } });
    expect(verify("").stdout).toBe(`${image}\n`);
    expect(verify("v1", "yes", "--private-question").stdout).toBe(`${image}\n`);
    for (const label of ["", "v10", "<no value>"]) {
      expect(verify(label, "yes", "--private-question").status).not.toBe(0);
    }
    expect(verify("v1", "no", "--private-question").status).not.toBe(0);
    expect(verify("v1", "yes", "--private-question", "--schema-only").status).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
