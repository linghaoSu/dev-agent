import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const require = createRequire(new URL("../packages/shared/package.json", import.meta.url));
const yaml = require("js-yaml") as { load: (source: string) => any };
const release = yaml.load(read(".github/workflows/ci-and-release.yml"));

describe("public release workflow", () => {
  it.each([1, 3, 4])("bounds registry readback when availability requires attempt %s", succeedsOn => {
    const dir = mkdtempSync(join(tmpdir(), "release-image-readback-"));
    const attempts = join(dir, "attempts");
    const image = `registry.example.test/server@sha256:${"a".repeat(64)}`;
    try {
      writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash
set -eu
test "$*" = "buildx imagetools inspect ${image}"
count=$(cat "$READBACK_ATTEMPTS_FILE" 2>/dev/null || echo 0)
count=$((count + 1))
echo "$count" > "$READBACK_ATTEMPTS_FILE"
if (( count < READBACK_SUCCEEDS_ON )); then echo 'manifest not found' >&2; exit 1; fi
echo 'manifest available'
`, { mode: 0o755 });
      writeFileSync(join(dir, "sleep"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
      const result = spawnSync("bash", ["scripts/github-inspect-image.sh", image], { encoding: "utf8",
        env: { ...process.env, PATH: [dir, process.env.PATH].join(":"), READBACK_ATTEMPTS_FILE: attempts, READBACK_SUCCEEDS_ON: String(succeedsOn) } });
      expect(result.status, result.stderr).toBe(succeedsOn > 3 ? 1 : 0);
      expect(Number(readFileSync(attempts, "utf8"))).toBe(Math.min(succeedsOn, 3));
      expect(result.stdout.includes("manifest available")).toBe(succeedsOn <= 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { succeedsOn: 1, error: "unknown blob", copyFails: false, status: 0, copies: 0 },
    { succeedsOn: 3, error: "unknown blob", copyFails: false, status: 0, copies: 0 },
    { succeedsOn: 4, error: "unknown blob", copyFails: false, status: 0, copies: 1 },
    { succeedsOn: 4, error: "unknown blob", copyFails: true, status: 29, copies: 1 },
    { succeedsOn: 4, error: "unauthorized", copyFails: false, status: 1, copies: 0 },
  ])("bounds upload retries and recovery ($succeedsOn, $error, copyFails=$copyFails)", ({ succeedsOn, error, copyFails, status, copies }) => {
    const dir = mkdtempSync(join(tmpdir(), "release-image-upload-"));
    const attempts = join(dir, "attempts");
    const copyCalls = join(dir, "copies");
    const image = "registry.example.test/server:fixed";
    try {
      writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash
set -eu
test "$*" = "push ${image}"
count=$(cat "$PUSH_ATTEMPTS_FILE" 2>/dev/null || echo 0)
count=$((count + 1))
echo "$count" > "$PUSH_ATTEMPTS_FILE"
if (( count < PUSH_SUCCEEDS_ON )); then echo "$PUSH_ERROR"; exit 1; fi
echo 'uploaded: digest: sha256:${"a".repeat(64)} size: 123'
`, { mode: 0o755 });
      writeFileSync(join(dir, "skopeo"), `#!/usr/bin/env bash
set -eu
case "$1" in
  copy)
    test "$2" = --digestfile
    test "$4" = "docker-daemon:${image}"
    test "$5" = "docker://${image}"
    echo copy >> "$COPY_CALLS_FILE"
    if [[ "$COPY_FAILS" = 1 ]]; then exit 29; fi
    echo 'sha256:${"a".repeat(64)}' > "$3"
    ;;
  inspect)
    test "$*" = "inspect --raw docker://${image}"
    printf '{"schemaVersion":2}'
    ;;
  *) exit 28 ;;
esac
`, { mode: 0o755 });
      writeFileSync(join(dir, "sleep"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
      const result = spawnSync("bash", ["scripts/github-push-image.sh", image], { encoding: "utf8",
        env: { ...process.env, PATH: [dir, process.env.PATH].join(":"), PUSH_ATTEMPTS_FILE: attempts, PUSH_SUCCEEDS_ON: String(succeedsOn),
          PUSH_ERROR: error, COPY_CALLS_FILE: copyCalls, COPY_FAILS: copyFails ? "1" : "0" } });
      expect(result.status, result.stderr).toBe(status);
      expect(Number(readFileSync(attempts, "utf8"))).toBe(Math.min(succeedsOn, 3));
      expect(existsSync(copyCalls) ? readFileSync(copyCalls, "utf8").trim().split("\n").length : 0).toBe(copies);
      expect(result.stdout).not.toContain("unknown blob");
      expect(result.stdout.includes("digest:")).toBe(status === 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps unprivileged checks separate from release image writes", () => {
    expect(release.permissions).toEqual({ contents: "read" });
    for (const name of ["validate", "cli", "postgres"]) {
      expect(release.jobs[name].permissions).toBeUndefined();
    }
    expect(release.jobs.images.permissions).toEqual({ actions: "read", contents: "read", packages: "write" });
    expect(release.jobs.images.if).toContain("github.event_name == 'release'");
    expect(release.jobs.images.needs).toEqual(["validate", "cli", "postgres", "codex-native", "release-state", "prerelease-state"]);
    expect(release.jobs["deployment-manifest"].needs).toBe("images");
  });

  it("keeps Docker and Substrate checks independent of retired AX releases and rollout fixtures", () => {
    const lifecycle = read(".github/workflows/docker-workspace.yml");
    expect(lifecycle).toContain("fixtures/docker-workspace/prepare-host.mts");
    expect(lifecycle).toContain("fixtures/docker-workspace/session-lifecycle.mts");
    expect(lifecycle).not.toContain("create-kind-cluster.sh");
    const cache = read(".github/workflows/substrate-data-cache.yml");
    const checks = yaml.load(cache);
    expect(checks.on.pull_request.paths).not.toContain("apps/server/src/worker.ts");
    expect(checks.jobs["isolated-data-cache"].strategy).toBeUndefined();
    expect(cache).toContain("TestPrivateDataTagReuse");
    expect(cache).not.toContain("ax-runner.Dockerfile");
    const images = read(".github/workflows/substrate-worker-image-cache.yml");
    expect(images).toContain("TestWorkerImageCachePrewarm");
    expect(images).not.toContain("AX_RELEASED_RUNNER");
    const vue = read(".github/workflows/substrate-reference-vue-index.yml");
    expect(vue).toContain("bash fixtures/substrate-reference-index/run.sh");
    expect(vue).not.toContain("AX_REFERENCE_PROFILE_WORKER");
  });

  it("publishes Claude add-ons manually from main or from a private caller", () => {
    const addon = yaml.load(read(".github/workflows/operator-claude-addon.yml"));
    expect(Object.keys(addon.on).sort()).toEqual(["workflow_call", "workflow_dispatch"]);
    expect(addon.jobs.build.if).toContain("github.event.repository.private == true");
    expect(addon.jobs.build.permissions).toEqual({ contents: "read", packages: "write" });
    expect(addon.jobs.build.steps.at(-1).with.path).toBe("claude-addon-docker.json");
    const { publish } = addon.jobs;
    expect(publish.if).toBe("github.event_name == 'workflow_dispatch' && github.repository == 'linghaoSu/dev-agent' && github.ref == 'refs/heads/main'");
    expect(publish.permissions).toEqual({ contents: "write", packages: "write" });
    const commands = publish.steps.filter((step: { run?: string }) => step.run).map((step: { run: string }) => step.run);
    expect(publish.env.ADDON_REPOSITORY).toBe("ghcr.io/linghaosu/claude-runner-addon");
    expect(commands[0]).toContain('gh release view "$RELEASE_TAG"');
    expect(commands[1]).toContain("scripts/build-nightly-claude-addon.sh");
    expect(commands[2]).toContain('docker --config "$docker_config" buildx imagetools inspect "$image"');
    expect(commands[3]).toContain('gh release upload "$RELEASE_TAG" claude-addon-images.json');
    expect(commands[3]).not.toContain("--clobber");
    expect(publish.steps.at(-2).with.path.trim().split("\n")).toEqual([
      "claude-addon-docker.json",
    ]);
    expect(publish.steps.at(-1).run).toContain("gh release upload");
    const smoke = yaml.load(read(".github/workflows/nightly-addon-provenance.yml"));
    expect(smoke.permissions).toEqual({ contents: "read" });
  });

  it("builds independent Substrate roles alongside core images and attaches only verified receipts after publication", () => {
    const prepare = release.jobs["prepare-substrate-addons"];
    const addons = release.jobs["substrate-addons"];
    expect(prepare.needs).toEqual(["validate", "cli", "postgres", "prerelease-state"]);
    expect(prepare.permissions).toEqual({ contents: "read", packages: "write", attestations: "write", "id-token": "write" });
    expect(prepare.strategy.matrix).toEqual(addons.strategy.matrix);
    expect(prepare.steps.at(-2).uses).toMatch(/^actions\/attest@/);
    expect(prepare.steps.at(-1).with.name).toBe(addons.steps[1].with.name);
    expect(prepare.steps.at(-1).with.path).toBe("${{ steps.prepare.outputs.receipt }}");
    expect(addons.needs).toEqual(["prerelease-state", "prepare-substrate-addons", "publish-prerelease"]);
    expect(addons.permissions).toEqual({ contents: "write", attestations: "read" });
    expect(addons.if).toContain("needs.publish-prerelease.result == 'success' || needs.prerelease-state.outputs.published == 'true'");
    expect(addons.steps.at(-1).run).toMatch(/verify-substrate-addon-image\.sh[\s\S]+gh release upload/);
    expect(addons.steps.at(-1).run).not.toContain("--clobber");
    expect(addons.strategy.matrix.component).toEqual(
      expect.arrayContaining([
        "manager",
        "rebase-manager",
        "checkout",
        "profile-checkout",
        "codex",
        "codex-playwright",
        "playwright",
        "claude-review",
      ]),
    );
    const session = release.jobs["substrate-codex-session"];
    expect(session.needs).toEqual(["prerelease-state", "substrate-addons"]);
    expect(session.env.COMPONENT).toBe("codex-session");
  });

  it("prepares and attaches durable Vue independently of the standard Substrate roles", () => {
    const prepare = release.jobs["prepare-vue-hover-durable"];
    const publish = release.jobs["publish-vue-hover-durable"];
    const standard = release.jobs["prepare-substrate-addons"];
    expect(prepare.if).toBe(standard.if);
    expect(prepare.needs).toEqual(standard.needs);
    expect(publish.needs).toEqual(["prerelease-state", "prepare-vue-hover-durable", "publish-prerelease"]);
    expect(publish.env.SUBSTRATE_ADDON_SIGNER_WORKFLOW).toBe(".github/workflows/ci-and-release.yml");
    expect(publish.if).toContain("needs.publish-prerelease.result == 'success' || needs.prerelease-state.outputs.published == 'true'");
    for (const [vue, roles] of [[prepare, standard], [publish, release.jobs["substrate-addons"]]]) {
      expect(vue.strategy.matrix.component).toEqual(["vue-hover-durable"]);
      expect(roles.strategy.matrix.component).not.toContain("vue-hover-durable");
      expect(vue.permissions).toEqual(roles.permissions);
      expect(vue.env).toEqual(roles.env);
      expect(vue.steps).toEqual(roles.steps);
    }
    for (const name of Object.keys(release.jobs)) {
      if (name === "publish-vue-hover-durable") continue;
      const dependencies = [release.jobs[name].needs].flat();
      expect(dependencies).not.toContain("prepare-vue-hover-durable");
      expect(dependencies).not.toContain("publish-vue-hover-durable");
    }
  });

  it.each(["manager", "vue-hover-durable", "codex"])("holds %s until publication and retries without replacing or rebuilding an asset", component => {
    const root = mkdtempSync(join(tmpdir(), "staged-addon-"));
    const sha = "a".repeat(40);
    const tag = "v0.0.0-dev." + sha;
    const cliVersion = component === "codex" ? "1.2.3" : "";
    const asset = `substrate-${component}-${cliVersion || tag}-${sha}.json`;
    const output = join(root, "outputs");
    const staged = join(root, "substrate-receipt", asset);
    const releaseFile = join(root, "release.json");
    const published = { id: 7, tag_name: tag, target_commitish: sha, prerelease: true, draft: false, published_at: "2027-01-01", assets: [] };
    const run = (phase: string, extra: Record<string, string> = {}) => {
      writeFileSync(output, "");
      return spawnSync("bash", ["scripts/publish-substrate-addon-image.sh", phase], { encoding: "utf8", env: {
        PATH: root + ":" + process.env.PATH, RUNNER_TEMP: root, GITHUB_OUTPUT: output, GITHUB_SHA: sha,
        GITHUB_REPOSITORY: "linghaoSu/dev-agent", GITHUB_REF: "refs/heads/main", GH_TOKEN: "fixture",
        GITHUB_WORKFLOW_REF: "linghaoSu/dev-agent/.github/workflows/ci-and-release.yml@refs/heads/main",
        GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", GITHUB_ACTOR: "fixture", CODEX_VERSION: cliVersion,
        COMPONENT: component, RELEASE_TAG: tag, RELEASE_ID: "7", RELEASE_PUBLISHED: "false", ...extra,
      } });
    };
    try {
      mkdirSync(join(root, "substrate-receipt"));
      writeFileSync(join(root, "git"), '#!/bin/sh\n[ "$*" = "rev-parse HEAD" ] && echo "$GITHUB_SHA"\n', { mode: 0o755 });
      writeFileSync(join(root, "gh"), `#!/usr/bin/env bash
set -eu
case "$*" in
  "api repos/$GITHUB_REPOSITORY/releases/tags/$RELEASE_TAG") cat "$RUNNER_TEMP/release.json" ;;
  "api repos/$GITHUB_REPOSITORY/commits/$RELEASE_TAG --jq .sha") echo "$GITHUB_SHA" ;;
  "release download "*) cp "$RUNNER_TEMP/substrate-receipt/${asset}" "\${!#}/" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
      writeFileSync(join(root, "docker"), `#!/usr/bin/env bash
set -eu
case "$1 $2" in
  "login ghcr.io") cat >/dev/null ;;
  "buildx create") ;;
  "buildx build")
    if [[ "$COMPONENT" == codex ]]; then [[ "$*" == *"--build-arg CODEX_CLI_VERSION=$CODEX_VERSION "* ]]; fi
    while [[ $1 != --metadata-file ]]; do shift; done
    echo '{"containerimage.digest":"sha256:${"b".repeat(64)}"}' > "$2"
    echo build >> "$RUNNER_TEMP/builds" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
      expect(run("--prepare", { GITHUB_REF: "refs/heads/topic" }).status).not.toBe(0);
      const build = run("--prepare");
      expect(build.status, build.stderr).toBe(0);
      const source = readFileSync(output, "utf8").match(/^receipt=(.+)$/m)![1]!;
      expect(source.endsWith("/" + asset)).toBe(true);
      const receipt = readFileSync(source);
      writeFileSync(staged, receipt);
      const image = `ghcr.io/linghaosu/dev-agent-substrate-${component}@sha256:${"b".repeat(64)}`;
      const verify = spawnSync("bash", ["scripts/verify-substrate-addon-image.sh", "--schema-only",
        staged, component, tag, sha, sha, cliVersion || tag, image], { encoding: "utf8" });
      expect(verify.stdout, verify.stderr).toBe(`${image}\n`);
      for (const invalid of [{ draft: true }, { id: 8 }, { tag_name: "v0.0.0-nightly.20270101" }, { target_commitish: "c".repeat(40) }]) {
        writeFileSync(releaseFile, JSON.stringify({ ...published, ...invalid }));
        expect(run("--attach").status).not.toBe(0);
      }
      writeFileSync(releaseFile, JSON.stringify(published));
      expect(run("--attach", { COMPONENT: "checkout" }).status).not.toBe(0);
      const attach = run("--attach");
      expect(attach.status, attach.stderr).toBe(0);
      expect(readFileSync(output, "utf8")).toContain("upload=true");
      const digest = "sha256:" + createHash("sha256").update(receipt).digest("hex");
      writeFileSync(releaseFile, JSON.stringify({ ...published, assets: [{ name: asset, digest, state: "uploaded" }] }));
      expect(run("--attach").status).toBe(0);
      expect(readFileSync(output, "utf8")).toContain("upload=false");
      expect(run("--prepare", { RELEASE_PUBLISHED: "true" }).status).toBe(0);
      expect(readFileSync(output, "utf8")).toContain("built=false");
      writeFileSync(staged, "{}");
      expect(run("--attach").status).not.toBe(0);
      expect(readFileSync(join(root, "builds"), "utf8")).toBe("build\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { component: "review-index", recipe: "docker/substrate-review-index.Dockerfile", cliVersion: undefined },
    { component: "rebase-manager", recipe: "docker/substrate-rebase-manager.Dockerfile", cliVersion: undefined },
    { component: "view-diff", recipe: "docker/substrate-view-diff.Dockerfile", cliVersion: undefined },
    { component: "view-hover", recipe: "docker/substrate-view-hover.Dockerfile", cliVersion: undefined },
    { component: "plannotator", recipe: "docker/server-with-plannotator.Dockerfile", cliVersion: undefined },
    { component: "go-hover", recipe: "docker/substrate-go-hover-prewarm.Dockerfile", cliVersion: undefined },
    { component: "go-hover-durable", recipe: "docker/substrate-go-hover-prewarm.Dockerfile", cliVersion: undefined },
    { component: "vue-hover", recipe: "docker/substrate-vue-hover.Dockerfile", cliVersion: undefined },
    { component: "vue-hover-durable", recipe: "docker/substrate-vue-hover.Dockerfile", cliVersion: undefined },
    { component: "profile-checkout", recipe: "docker/substrate-project-reference.Dockerfile", cliVersion: undefined },
    { component: "playwright", recipe: "docker/runner.Dockerfile", cliVersion: undefined },
    { component: "codex-playwright", recipe: "docker/substrate-codex-runner.Dockerfile", cliVersion: "1.2.3" },
    { component: "claude-review", recipe: "docker/substrate-claude-runner.Dockerfile", cliVersion: "2.1.336" },
    { component: "codex-session", recipe: "docker/substrate-codex-session.Dockerfile", cliVersion: "1.2.3" },
  ])("publishes a $component receipt only for the approved recipe, release and digest", ({ component, recipe, cliVersion }) => {
    const addon = yaml.load(read(".github/workflows/substrate-addon-image.yml"));
    expect(addon.on.workflow_dispatch.inputs.component.options).toContain(component);
    expect(addon.jobs.publish.if).toContain("github.ref == 'refs/heads/main'");
    const caseLabel = component === "codex-playwright" ? "codex|codex-playwright" : component;
    const roleSource = read("scripts/publish-substrate-addon-image.sh").split(`  ${caseLabel})`)[1]?.split(";;")[0];
    expect(roleSource).toContain(`recipe=${recipe}`);
    if (component.endsWith("-hover-durable")) {
      expect(roleSource).toContain("--target durable");
      expect(read(recipe)).toContain("AS durable");
    }
    if (component === "plannotator") expect(roleSource).toContain("--target substrate-plannotator --build-arg SERVER_BASE_IMAGE=scratch");
    if (component === "playwright") expect(roleSource).toContain("--target substrate-playwright");
    if (component === "codex-playwright") expect(roleSource).toContain("--target substrate-codex-playwright-client");

    const directory = mkdtempSync(join(tmpdir(), "substrate-addon-receipt-"));
    const receipt = join(directory, "receipt.json");
    const releaseTag = "v0.0.0-dev.fixture";
    const releaseCommit = "a".repeat(40);
    const recipeCommit = "b".repeat(40);
    const image = `ghcr.io/linghaosu/dev-agent-substrate-${component}@sha256:${"c".repeat(64)}`;
    const imageVersion = cliVersion ?? releaseTag;
    const base = component === "codex-session" ? {
      baseImage: `ghcr.io/linghaosu/dev-agent-substrate-codex@sha256:${"e".repeat(64)}`,
      baseRecipeCommit: "f".repeat(40),
    } : undefined;
    const baseArgs = base ? [base.baseImage, base.baseRecipeCommit] : [];
    const document = { version: 1, platform: "linux/amd64", component, repository: "linghaoSu/dev-agent",
      releaseTag, releaseCommit, recipeCommit, imageVersion, image, ...base };
    const verifier = fileURLToPath(new URL("../scripts/verify-substrate-addon-image.sh", import.meta.url));
    const verify = (version: string, approval = baseArgs) => spawnSync("bash", [
      verifier, "--schema-only", receipt, component, releaseTag, releaseCommit, recipeCommit, version, image, ...approval,
    ], { encoding: "utf8" });
    try {
      writeFileSync(receipt, JSON.stringify(document));
      expect(verify(imageVersion).stdout).toBe(`${image}\n`);
      expect(verify(cliVersion ? releaseTag : "1.0.0").status).not.toBe(0);
      if (base) {
        expect(verify(imageVersion, []).status).not.toBe(0);
        expect(verify(imageVersion, [base.baseImage, "1".repeat(40)]).status).not.toBe(0);
        expect(verify(imageVersion, [base.baseImage.replace(/e{64}$/, "0".repeat(64)), base.baseRecipeCommit]).status).not.toBe(0);
        writeFileSync(receipt, JSON.stringify({ ...document, imageVersion: "1.2.4" }));
        expect(verify(imageVersion).status).not.toBe(0);
        expect(verify("1.2.4").stdout).toBe(`${image}\n`);
      }
      writeFileSync(receipt, JSON.stringify({ ...document, recipeCommit: "d".repeat(40) }));
      expect(verify(imageVersion).status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("builds the CLI downloads before packaging the web image", () => {
    expect(release.jobs.cli.steps.some((step: { with?: { path?: string } }) => step.with?.path === "cli/dist/")).toBe(true);
    expect(read("scripts/github-build-image.sh")).toContain("REQUIRE_CLI=1");
    expect(read("docker/web.Dockerfile")).toContain("ARG REQUIRE_CLI=0");
  });

  it("uses one tested Codex version for the Runner and every Substrate release stage", () => {
    const native = release.jobs["codex-native"];
    expect(native.uses).toBe("./.github/workflows/docker-private-evidence.yml");
    expect(native.with["codex-version"]).toBe("${{ needs.codex-readonly-sandbox.outputs.version }}");
    expect(release.jobs.postgres.steps.at(-1).env.CODEX_CLI_VERSION).toBe(native.with["codex-version"]);
    const tested = "${{ needs.codex-native.outputs.version }}";
    const image = release.jobs.images.steps.find((step: { env?: { GHCR_TOKEN?: string } }) => step.env?.GHCR_TOKEN);
    expect(image.env.CODEX_CLI_VERSION).toBe(tested);
    expect(release.jobs["prerelease-state"].outputs["codex-version"])
      .toBe("${{ steps.prerelease.outputs.codex-version || needs.codex-native.outputs.version }}");
    for (const role of ["prepare-substrate-addons", "substrate-addons", "substrate-codex-session"]) {
      expect(release.jobs[role].env.CODEX_VERSION).toContain("needs.prerelease-state.outputs.codex-version");
    }
  });

  it("refreshes Codex on each build and checks the installed binary and native capabilities", () => {
    const runner = read("docker/runner.Dockerfile");
    const substrate = read("docker/substrate-codex-runner.Dockerfile");
    const version = "1.2.3";
    for (const recipe of [runner, substrate]) {
      expect(recipe).toMatch(/^ARG CODEX_CLI_VERSION$/m);
      expect(recipe).toContain('io.dev-agent.codex-cli.version="${CODEX_CLI_VERSION}"');
      expect(recipe).toContain('codex --version)" = "codex-cli ${CODEX_CLI_VERSION}"');
    }
    expect(runner).toContain('io.dev-agent.private-question.responses="1"');
    expect(runner).toContain('io.dev-agent.private-question.reads="1"');
    expect(runner).toContain('io.dev-agent.native-codex-peer="2"');
    expect(substrate).toContain('io.dev-agent.substrate.private-question="v1"');
    const dir = mkdtempSync(join(tmpdir(), "runner-build-"));
    try {
      writeFileSync(join(dir, "curl"), `#!/bin/bash
case "\${!#}" in
  https://registry.example.test/@openai/codex/latest) printf '{"version":"%s"}' "$LATEST" ;;
  https://registry.example.test/opencode-ai/latest) echo '{"version":"9.8.7"}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
      writeFileSync(join(dir, "docker"), `#!/bin/bash
set -eu
case "$*" in
  "build "*) printf '%s\\n' "$@" > "$ARGS" ;;
  *private-question.responses*native-codex-peer*codex-cli.version*) echo "$LABELS" ;;
  *opencode-cli.version*) echo 9.8.7 ;;
  *--entrypoint*/usr/local/bin/codex*--version) echo "codex-cli $BINARY" ;;
  "run "*) exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
      const args = join(dir, "args");
      const build = (overrides: Record<string, string> = {}) => spawnSync("bash", [
        "scripts/github-build-image.sh", "runner", "fixture:test",
      ], { encoding: "utf8", env: {
        PATH: `${dir}:${process.env.PATH}`, ARGS: args, GITHUB_SHA: "a".repeat(40), GITHUB_REPOSITORY: "sample/runner",
        NPM_REGISTRY: "https://registry.example.test", LATEST: version, LABELS: `1 2 ${version} 1`, BINARY: version, ...overrides,
      } });
      expect(build({ LATEST: "invalid" }).status).not.toBe(0);
      expect(existsSync(args)).toBe(false);
      const result = build();
      expect(result.status, result.stderr).toBe(0);
      const passed = readFileSync(args, "utf8").split("\n");
      expect(passed).toContain(`CODEX_CLI_VERSION=${version}`);
      expect(passed).toContain("OPENCODE_CLI_VERSION=9.8.7");
      expect(build({ LATEST: "1.2.4", LABELS: "1 2 1.2.4 1", BINARY: "1.2.4" }).status).toBe(0);
      expect(readFileSync(args, "utf8")).toContain("CODEX_CLI_VERSION=1.2.4");
      expect(build({ LATEST: "1.2.4", CODEX_CLI_VERSION: version }).status).toBe(0);
      expect(build({ LABELS: `1 1 ${version} 1` }).status).not.toBe(0);
      expect(build({ LABELS: `1 2 ${version}` }).status).not.toBe(0);
      expect(build({ LABELS: "1 2 0.180.0 1" }).status).not.toBe(0);
      expect(build({ BINARY: "0.180.0" }).status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies original digest references before retrying a published release", () => {
    const plan = release.jobs["release-state"].steps.map((step: { run?: string }) => step.run ?? "").join("\n");
    expect(plan).toContain("scripts/github-release-manifest.sh deployment-manifest.json --published");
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
      ["postgres", "runner", "server", "web"].map(component => [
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
      const check = (hiddenImage: string, ...args: string[]) => spawnSync("bash", [
        fileURLToPath(new URL("../scripts/github-release-manifest.sh", import.meta.url)), manifest, ...args,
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
      writeFileSync(manifest, "{}\n" + readFileSync(manifest, "utf8"));
      expect(check("", "--published").status).not.toBe(0);

      const tools = images.server.replace("-server@", "-ci-tools@");
      const writeImages = (extra: Record<string, string>) => writeFileSync(manifest, JSON.stringify({
        version: 1, repository, commit, tag, images: { ...images, ...extra },
      }));
      writeImages({ "ci-tools": tools });
      expect(check("").status).not.toBe(0);
      expect(check("", "--published").status).toBe(0);
      expect(check(tools, "--published").status).not.toBe(0);
      writeImages({ "ci-tools": images.server });
      expect(check("", "--published").status).not.toBe(0);
      writeImages({ extra: tools.replace("-ci-tools@", "-extra@") });
      expect(check("", "--published").status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("nightly prerelease", () => {
  it("replays the same tagged public instructions in both locales without an installer overlay", () => {
    const compose = yaml.load(read(".github/workflows/compose-release.yml"));
    const guide = compose.jobs["published-guide"];
    expect(guide.needs).toBe("nightly");
    expect(guide.if).toContain("needs.nightly.outputs.commit == github.sha");
    expect(guide.permissions).toEqual({});
    const run = guide.steps[0].run;
    expect(run).toContain('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
    expect(run).not.toMatch(/cp .*deploy|GH_TOKEN|\beval\b/);
    for (const locale of ["", "zh/"]) {
      const manual = read(`docs/${locale}operations/deploy.md`);
      for (const command of [
        'git clone --depth 1 --branch "${tag:?Set tag to a release tag}" https://github.com/linghaoSu/dev-agent.git dev-agent',
        'bash deploy/release.sh guide "$tag"', 'bash deploy/release.sh targets --routes',
        'bash deploy/release.sh check "$tag" --receiver',
      ]) {
        expect(manual).toContain(command);
        expect(run).toContain(command);
      }
      expect(manual).toContain('bash deploy/release.sh upgrade "$tag" "$previous"');
      expect(manual).not.toMatch(/bash deploy\/release\.sh (guide|init|upgrade|check|up) ["']?(?:v[0-9]|main\b|latest\b)/);
      expect(read(`docs/${locale}operations/disk-and-images.md`)).toContain('inspect-restore deployment-manifest.json --expect-manifest "$digest"');
    }
  });

  it("reads an archived Codex version only from a unique ordinary receipt for the recipe", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-codex-"));
    try {
      const sha = "a".repeat(40);
      writeFileSync(join(dir, "gh"), '#!/bin/bash\necho "$RELEASE"\n', { mode: 0o755 });
      const resolve = (...names: string[]) => spawnSync("bash", ["scripts/released-codex-version.sh", "v1.0.0", sha], {
        encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, RELEASE: JSON.stringify({ assets: names.map(name => ({ name })) }) },
      });
      const receipt = `substrate-codex-1.2.3-${sha}.json`;
      expect(resolve(receipt, `substrate-codex-session-4.5.6-${sha}.json`, receipt.replace(sha, "b".repeat(40))).stdout).toBe("1.2.3\n");
      expect(resolve(receipt, `substrate-codex-1.2.4-${sha}.json`).status).not.toBe(0);
      expect(resolve(`substrate-codex-latest-${sha}.json`).status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks a new scheduled nightly in an isolated read-only Compose job", () => {
    const caller = release.jobs["nightly-receiver"];
    const compose = yaml.load(read(".github/workflows/compose-release.yml"));
    expect(caller.uses).toBe("./.github/workflows/compose-release.yml");
    expect(caller.if).toContain("github.event_name == 'schedule'");
    expect(caller.if).toContain("github.run_attempt == 1");
    expect(caller.if).toContain("needs.publish-prerelease.result == 'success'");
    expect(caller.if).toContain("needs.substrate-addons.result == 'success'");
    expect(caller.with["nightly-tag"]).toBe("${{ needs.prerelease-state.outputs.tag }}");
    const job = compose.jobs.nightly;
    expect(job["runs-on"]).toBe("ubuntu-24.04");
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    expect(job.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(job.if).not.toContain("pull_request");
    expect(job.permissions).toEqual({ contents: "read", attestations: "read" });
    expect(caller.permissions).toEqual(job.permissions);
    const verify = job.steps.find((step: { env?: { GH_TOKEN?: string } }) => step.env?.GH_TOKEN).run;
    expect(verify).toContain('bash scripts/released-codex-version.sh "$NIGHTLY_TAG" "$commit"');
    expect(verify).toContain('codex "$NIGHTLY_TAG"');
    const upload = job.steps.at(-1).with;
    expect(upload.name).toContain("${{ github.event_name }}");
    expect(upload.path).toBe("${{ runner.temp }}/nightly-receipt.json");
    expect(upload["if-no-files-found"]).toBe("error");
  });

  it("requires verification and the four core images before publishing without an AX build", () => {
    expect(release.on.schedule).toEqual([{ cron: "17 18 * * *" }]);
    expect(release.concurrency.group).toContain("&& 'nightly'");
    expect(release.on.workflow_dispatch.inputs["publish-nightly"].default).toBe(false);
    expect(release.jobs["prerelease-state"].if).toContain("github.event_name == 'push' && needs.change-scope.outputs.product == 'true'");
    expect(release.concurrency.group).toContain("github.event_name == 'push' && github.sha");
    expect(release.concurrency["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
    expect(release.jobs["release-state"].if).toContain("!startsWith(github.event.release.tag_name, 'v0.0.0-dev.')");
    expect(release.jobs["prerelease-state"].if).toContain("github.ref == 'refs/heads/main'");
    expect(release.jobs["prerelease-state"].if).toContain("inputs.publish-nightly == true");
    expect(release.jobs["prerelease-state"].needs).toEqual(["change-scope", "validate", "cli", "postgres", "codex-native"]);
    expect(release.jobs["build-main-images"].if).toContain("github.repository != 'linghaoSu/dev-agent'");
    expect(release.jobs["build-main-images"].strategy.matrix.component).toEqual(["server", "web", "runner"]);
    expect(release.jobs.images.strategy.matrix.component).toEqual(["server", "web", "runner", "postgres"]);
    expect(release.jobs["prerelease-ax-runner"]).toBeUndefined();
    expect(read(".github/workflows/ci-and-release.yml")).not.toMatch(/ax-runner|ax-control|axRunner/);
    expect(release.jobs["publish-prerelease"].needs).toEqual(["prerelease-state", "images"]);
    expect(release.jobs["publish-prerelease"].if).toContain("needs.prerelease-state.outputs.published");
  });

  it("bypasses implicit skipped ancestry without bypassing failures or cancellation", () => {
    const workflowJobs = ["prerelease-state", "images", "publish-prerelease", "deployment-manifest",
      "prepare-substrate-addons", "substrate-addons", "prepare-vue-hover-durable", "publish-vue-hover-durable", "nightly-receiver"];
    for (const name of workflowJobs) {
      const job = release.jobs[name];
      const condition = job.if.replace(/\s+/g, " ");
      expect(condition).toMatch(/^\$\{\{ !cancelled\(\) && /);
      expect(condition).not.toContain("always()");
      for (const dependency of [job.needs].flat()) {
        expect(condition).toContain(`needs.${dependency}.result == 'success'`);
      }
    }
    // The source gate for the opposite release mode is skipped by design.
    const images = release.jobs.images.if.replace(/\s+/g, " ");
    expect(images).toContain("(github.event_name == 'release' && needs.release-state.result == 'success' && needs.release-state.outputs.published == 'false') || (needs.prerelease-state.result == 'success' && needs.prerelease-state.outputs.published == 'false')");
  });

  it("skips a new Dev draft only when its ancestor target differs in workflow files", () => {
    const dir = mkdtempSync(join(tmpdir(), "superseded-dev-release-"));
    const upstream = join(dir, "upstream");
    const checkout = join(dir, "checkout");
    const output = join(dir, "output");
    const trace = join(dir, "trace");
    const draft = join(dir, "draft.json");
    const workflow = join(upstream, ".github", "workflows", "ci.yml");
    const script = fileURLToPath(new URL("../scripts/github-prerelease.sh", import.meta.url));
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync("git", args, { cwd, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    const commit = (message: string) => {
      git(upstream, "add", ".");
      git(upstream, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
        "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", message);
      return git(upstream, "rev-parse", "HEAD");
    };
    const env = { ...process.env, PATH: [dir, process.env.PATH].join(":"),
      GITHUB_REPOSITORY: "sample/dev-agent", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
      GITHUB_OUTPUT: output, DRAFT: draft, TRACE: trace,
    };
    const run = (sha: string, overrides = {}) => {
      git(checkout, "checkout", "--quiet", "--detach", sha);
      writeFileSync(output, "");
      writeFileSync(trace, "");
      return spawnSync("bash", [script, "state"], { cwd: checkout, encoding: "utf8",
        env: { ...env, GITHUB_SHA: sha, ...overrides },
      });
    };
    const tag = (sha: string) => `v0.0.0-dev.${sha}`;
    const ready = (sha: string) => `tag=${tag(sha)}\nid=7\npublished=false\n`;
    try {
      git(dir, "init", "--quiet", "--initial-branch=main", upstream);
      mkdirSync(join(upstream, ".github", "workflows"), { recursive: true });
      writeFileSync(workflow, "name: Earlier workflow\n");
      const superseded = commit("Earlier workflow");
      git(dir, "clone", "--quiet", pathToFileURL(upstream).href, checkout);
      writeFileSync(workflow, "name: Updated workflow\n");
      const sameWorkflow = commit("Update the workflow");
      writeFileSync(join(upstream, "product"), "Current product\n");
      const current = commit("Advance main without changing workflows");
      writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "api --paginate repos/$GITHUB_REPOSITORY/releases")
    if [[ -f "$DRAFT" ]]; then jq -s . "$DRAFT"; else echo '[]'; fi ;;
  "api repos/$GITHUB_REPOSITORY/compare/$GITHUB_SHA...${current} --jq .status")
    echo compare >> "$TRACE"
    echo "\${COMPARE_STATUS:-ahead}" ;;
  "api --method POST repos/$GITHUB_REPOSITORY/releases --input -")
    echo create >> "$TRACE"
    if [[ "\${REJECT_POST:-}" == true ]]; then
      echo 'gh: Resource not accessible by integration (HTTP 403)' >&2
      exit 1
    fi
    jq -ce --arg sha "$GITHUB_SHA" '
      select(.target_commitish == $sha and .tag_name == ("v0.0.0-dev." + $sha)
        and .draft == true and .prerelease == true) | .id=7
    ' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });

      expect(run(superseded).status).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("superseded=true\n");
      expect(readFileSync(trace, "utf8")).toBe("compare\n");

      git(checkout, "fetch", "--quiet", "--depth=3", "origin", "refs/heads/main");
      for (const sha of [current, sameWorkflow]) {
        expect(run(sha).status).toBe(0);
        expect(readFileSync(output, "utf8")).toBe(ready(sha));
        expect(readFileSync(trace, "utf8")).toBe("create\n");
      }

      for (const [sha, traceExpected] of [[current, "create\n"], [superseded, "compare\ncreate\n"]]) {
        const rejected = run(sha, { COMPARE_STATUS: "diverged", REJECT_POST: "true" });
        expect(rejected.status).not.toBe(0);
        expect(rejected.stderr).toContain("HTTP 403");
        expect(readFileSync(output, "utf8")).toBe("");
        expect(readFileSync(trace, "utf8")).toBe(traceExpected);
      }

      writeFileSync(draft, JSON.stringify({ id: 7, tag_name: tag(superseded), target_commitish: superseded, draft: true, prerelease: true }));
      expect(run(superseded).status).toBe(0);
      expect(readFileSync(output, "utf8")).toBe(ready(superseded));
      expect(readFileSync(trace, "utf8")).toBe("");
      rmSync(draft);

      git(upstream, "tag", tag(superseded), superseded);
      expect(run(superseded).status).toBe(0);
      expect(readFileSync(output, "utf8")).toBe(ready(superseded));
      expect(readFileSync(trace, "utf8")).toBe("create\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps one Shanghai-date draft across attempts and never publishes incomplete images", () => {
    const dir = mkdtempSync(join(tmpdir(), "nightly-release-"));
    const sha = "a".repeat(40);
    const tag = "v0.0.0-nightly.20261204";
    const repository = "sample/dev-agent";
    const image = (part: string) => `ghcr.io/${repository}-${part}@sha256:${"b".repeat(64)}`;
    const manifest = {
      version: 1, repository, tag, commit: sha,
      images: Object.fromEntries(["server", "web", "runner", "postgres"].map(part => [part, image(part)])),
    };
    const output = join(dir, "output");
    const trace = join(dir, "trace");
    const env = { ...process.env, PATH: [dir, process.env.PATH].join(":"),
      GITHUB_REPOSITORY: repository, GITHUB_SHA: sha, GITHUB_OUTPUT: output,
      GITHUB_EVENT_NAME: "schedule", GITHUB_REF: "refs/heads/main", GITHUB_RUN_ID: "1",
      RELEASE_ID: "7", RELEASE_TAG: tag, TRACE: trace,
    };
    const files = (name: string, script: string) => writeFileSync(join(dir, name), `#!/usr/bin/env bash
set -euo pipefail
${script}
`, { mode: 0o700 });
    const run = (command: string, attempt: string, invisible = "", overrides = {}) => spawnSync("bash", [
      "scripts/github-prerelease.sh", command,
    ], { cwd: dir, encoding: "utf8", env: { ...env, GITHUB_RUN_ATTEMPT: attempt, INVISIBLE: invisible, ...overrides } });
    try {
      symlinkSync(fileURLToPath(new URL("../scripts", import.meta.url)), join(dir, "scripts"));
      files("git", `case "$1" in
  rev-parse) printf '%s\\n' "$GITHUB_SHA" ;;
  fetch) ;;
  ls-remote) if [[ "\${EXISTING_TAG:-}" ]]; then printf '%s\\trefs/tags/%s\\n' "$EXISTING_TAG" "$RELEASE_TAG"; fi ;;
  *) exit 2 ;;
esac`);
      files("docker", `case "$1" in
  --config) [[ "$6" != "$INVISIBLE" ]] ;;
  pull) [[ "$*" == "pull --platform linux/amd64 ${manifest.images.runner}" ]] ;;
  image)
    [[ "$*" == *"io.dev-agent.codex-cli.version"* && "\${!#}" == "${manifest.images.runner}" ]]
    echo "\${RUNNER_VERSION:-1.2.3}" ;;
  *) exit 1 ;;
esac`);
      files("gh", `case "$1 $2" in
  "api repos/$GITHUB_REPOSITORY/actions/runs/1")
    jq -n --arg sha "$GITHUB_SHA" --arg event "$GITHUB_EVENT_NAME" '{event:$event,head_branch:"main",head_sha:$sha,created_at:"2026-12-03T18:17:00Z"}' ;;
  "api --paginate")
    case "$3" in
      */assets) if [[ -f stored.json ]]; then printf '%s\\n' '[{"name":"deployment-manifest.json","id":8}]'; else echo '[]'; fi ;;
      */releases) if [[ -f release.json ]]; then jq -s . release.json; else echo '[]'; fi ;;
      *) exit 2 ;;
    esac ;;
  "api repos/$GITHUB_REPOSITORY/releases/7") cat release.json ;;
  "api repos/$GITHUB_REPOSITORY/commits/$RELEASE_TAG") echo "$GITHUB_SHA" ;;
  "api --method")
    case "$3" in
      POST)
        [[ "$4" == "repos/$GITHUB_REPOSITORY/releases" && ! -f release.json ]]
        jq -ce --arg tag "$RELEASE_TAG" --arg sha "$GITHUB_SHA" '
          select(.draft == true and .prerelease == true and .make_latest == "false" and
                 .tag_name == $tag and .target_commitish == $sha and (.body | contains($sha))) |
          .id=7
        ' > release.json
        echo create >> "$TRACE"
        cat release.json ;;
      PATCH)
        [[ "$4" == "repos/$GITHUB_REPOSITORY/releases/7" ]]
        if [[ "$*" != *draft=false* ]]; then
          [[ " $* " == *" target_commitish=$GITHUB_SHA "* && ! -f stored.json &&
             "$*" == *"Daily test build from $GITHUB_SHA"* ]]
          tag=untagged-fixture
          if [[ " $* " == *" tag_name=$RELEASE_TAG "* ]]; then tag=$RELEASE_TAG; fi
          jq --arg sha "$GITHUB_SHA" --arg tag "$tag" '
            select(.draft == true) | .target_commitish=$sha | .tag_name=$tag
          ' release.json > updated.json
          mv updated.json release.json
          echo retarget >> "$TRACE"
          cat release.json
          exit
        fi
        [[ "$#" == 6 && "$5" == "-F" && "$6" == "draft=false" && -f stored.json ]]
        if [[ "\${PATCH_RESPONSE_TAG:-}" ]]; then
          jq --arg tag "$PATCH_RESPONSE_TAG" '.draft=false | .tag_name=$tag' release.json
          exit
        fi
        echo publish >> "$TRACE"
        jq '.draft=false' release.json > public.json; mv public.json release.json
        cat release.json ;;
      *) exit 2 ;;
    esac ;;
  "release upload") echo upload >> "$TRACE"; cp deployment-manifest.json stored.json ;;
  "api -H")
    [[ "$4" == "repos/$GITHUB_REPOSITORY/releases/assets/8" && "$3" == "Accept: application/octet-stream" ]]
    cat stored.json ;;
  *) exit 2 ;;
esac`);
      expect(run("state", "1", "", { GITHUB_EVENT_NAME: "workflow_dispatch" }).status).not.toBe(0);
      const previousSha = "c".repeat(40);
      const manual = { GITHUB_EVENT_NAME: "workflow_dispatch", NIGHTLY_MANUAL: "true" };
      expect(run("state", "1", "", { GITHUB_SHA: previousSha }).status).toBe(0);
      const notes = JSON.parse(readFileSync(join(dir, "release.json"), "utf8")).body;
      expect(notes).toContain("`tag=" + tag + "`");
      for (const locale of ["", "zh/"]) {
        expect(notes).toContain(`https://github.com/${repository}/blob/${tag}/docs/${locale}operations/deploy.md`);
      }
      expect(run("state", "2").status).not.toBe(0);
      expect(run("state", "2", "", { ...manual, EXISTING_TAG: previousSha }).status).not.toBe(0);
      writeFileSync(join(dir, "stored.json"), JSON.stringify(manifest));
      expect(run("state", "2", "", manual).status).not.toBe(0);
      rmSync(join(dir, "stored.json"));
      expect(run("state", "2", "", manual).status).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, "release.json"), "utf8"))).toMatchObject({
        id: 7, draft: true, prerelease: true, tag_name: tag, target_commitish: sha,
      });
      expect(readFileSync(output, "utf8").trim().split("\n")).toEqual(
        Array(2).fill([`tag=${tag}`, "id=7", "published=false"]).flat(),
      );
      writeFileSync(join(dir, "deployment-manifest.json"), JSON.stringify({ ...manifest, images: { ...manifest.images, runner: undefined } }));
      expect(run("publish", "2").status).not.toBe(0);
      writeFileSync(join(dir, "deployment-manifest.json"), JSON.stringify(manifest));
      expect(run("publish", "2", manifest.images.runner).status).not.toBe(0);
      expect(readFileSync(trace, "utf8")).toBe("create\nretarget\n");

      expect(run("publish", "2", "", { PATCH_RESPONSE_TAG: "untagged-fixture" }).status).not.toBe(0);
      expect(run("publish", "2").status).toBe(0);
      expect(run("publish", "3").status).toBe(0);
      expect(run("state", "3", "", { RUNNER_VERSION: "latest" }).status).not.toBe(0);
      expect(run("state", "3", "", { RUNNER_VERSION: "1.2.4" }).status).toBe(0);
      expect(readFileSync(output, "utf8")).toContain("codex-version=1.2.4\n");
      expect(readFileSync(output, "utf8")).toMatch(/published=true\n$/);
      expect(readFileSync(trace, "utf8")).toBe("create\nretarget\nupload\npublish\n");
      for (const path of ["release.json", "stored.json", "output", "trace"]) rmSync(join(dir, path));
      const devTag = `v0.0.0-dev.${sha}`;
      const dev = { GITHUB_EVENT_NAME: "push", RELEASE_TAG: devTag };
      expect(run("state", "1", "", dev).status).toBe(0);
      expect(readFileSync(output, "utf8")).toBe(`tag=${devTag}\nid=7\npublished=false\n`);
      writeFileSync(join(dir, "deployment-manifest.json"), JSON.stringify({ ...manifest, tag: devTag, axRunner: image("ax-runner") }));
      expect(run("publish", "1", "", dev).status).not.toBe(0);
      writeFileSync(join(dir, "deployment-manifest.json"), JSON.stringify({ ...manifest, tag: devTag }));
      expect(run("publish", "1", "", dev).status).toBe(0);
      expect(run("state", "2", "", dev).status).toBe(0);
      expect(readFileSync(trace, "utf8")).toBe("create\nupload\npublish\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
