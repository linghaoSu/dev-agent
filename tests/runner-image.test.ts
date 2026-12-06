import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { buildInteractiveRunnerCommand } from "../packages/runner/src/docker-runner.ts";

const execFileAsync = promisify(execFile);
const rootDir = process.cwd();
const packageJsonPath = path.join(rootDir, "package.json");
const pnpmWorkspacePath = path.join(rootDir, "pnpm-workspace.yaml");
const runnerDockerfilePath = path.join(rootDir, "docker/runner.Dockerfile");
const runnerEntrypointPath = path.join(rootDir, "docker/runner-entrypoint.sh");
const serverDockerfilePath = path.join(rootDir, "docker/server.Dockerfile");
const webDockerfilePath = path.join(rootDir, "docker/web.Dockerfile");
const pnpmVersion = "10.33.4";
const plannotatorVersion = "0.21.1";
const codexCliVersion = "0.174.0";
const opencodeCliVersion = "latest";
const codegraphVersion = "1.1.1";
const rtkVersion = "v0.42.4";
const glabVersion = "1.105.0";

/** 只读化的临时目录必须复原，否则 tmp 清理会失败。 */
const restoreWritable: string[] = [];

afterEach(async () => {
  for (const dir of restoreWritable.splice(0)) {
    await chmod(dir, 0o755).catch(() => undefined);
  }
});

function expectContainsBefore(source: string, first: string, second: string): void {  expect(source).toContain(first);
  expect(source).toContain(second);
  expect(source.indexOf(first)).toBeLessThan(source.indexOf(second));
}

async function createEntrypointFixture(): Promise<{
  homeDir: string;
  codexHome: string;
  fakeBin: string;
}> {
  const fixtureDir = await mkdtemp(path.join(tmpdir(), "ci-agent-entrypoint-"));
  const homeDir = path.join(fixtureDir, "home");
  const codexHome = path.join(fixtureDir, "codex-home");
  const fakeBin = path.join(fixtureDir, "bin");
  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(codexHome, { recursive: true }),
    mkdir(fakeBin, { recursive: true }),
  ]);
  const codegraphPath = path.join(fakeBin, "codegraph");
  await writeFile(codegraphPath, "#!/bin/sh\nexit 0\n");
  await chmod(codegraphPath, 0o755);
  return { homeDir, codexHome, fakeBin };
}

async function runEntrypointWithFixture(fixture: { homeDir: string; codexHome: string; fakeBin: string }): Promise<void> {
  await execFileAsync("sh", [runnerEntrypointPath, "true"], {
    env: {
      ...process.env,
      HOME: fixture.homeDir,
      CODEX_HOME: fixture.codexHome,
      CLAUDE_CONFIG_DIR: "",
      OPENCODE_CONFIG_DIR: "",
      CURSOR_CONFIG_DIR: "",
      RTK_INIT_ENABLED: "0",
      CODEGRAPH_INSTALL_ENABLED: "1",
      CI_AGENT_RUNNER_AGENT: "codex",
      PATH: `${fixture.fakeBin}:${process.env.PATH ?? ""}`,
    },
  });
}

describe("runner image release gate", () => {
  it("pins the workspace package manager to the current pnpm 10.x line", async () => {
    const [packageJsonRaw, workspaceConfig] = await Promise.all([
      readFile(packageJsonPath, "utf8"),
      readFile(pnpmWorkspacePath, "utf8"),
    ]);
    const packageJson = JSON.parse(packageJsonRaw) as { engines?: { node?: string }; packageManager?: string };

    expect(packageJson.engines?.node).toBe("26.x");
    expect(packageJson.packageManager).toBe(`pnpm@${pnpmVersion}`);
    expect(workspaceConfig).toContain("onlyBuiltDependencies:");
    expect(workspaceConfig).toContain('  - "@prisma/client"');
    expect(workspaceConfig).toContain('  - "esbuild"');
    expect(workspaceConfig).toContain('  - "prisma"');
  });

  it("defines the public runner with Codex and OpenCode", async () => {
    await expect(access(runnerDockerfilePath)).resolves.toBeUndefined();

    const dockerfile = await readFile(runnerDockerfilePath, "utf8");
    expect(dockerfile).toContain("FROM ${DOCKERHUB_MIRROR}library/node:26-bookworm-slim");
    expect(dockerfile).toContain("PNPM_HOME=/pnpm");
    expect(dockerfile).toContain("COREPACK_NPM_REGISTRY=${NPM_REGISTRY}");
    expect(dockerfile).toContain(`corepack prepare pnpm@${pnpmVersion} --activate`);
    expect(dockerfile).toContain("ARG DEBIAN_REPOSITORY_HOST=deb.debian.org");
    expect(dockerfile).toContain("ARG NPM_REGISTRY=https://registry.npmjs.org");
    expect(dockerfile).toContain("pnpm config set registry ${NPM_REGISTRY}");
    expect(dockerfile).toContain(`ARG CODEX_CLI_VERSION=${codexCliVersion}`);
    expect(dockerfile).toContain('io.dev-agent.codex-cli.version="${CODEX_CLI_VERSION}"');
    expect(dockerfile).toContain('io.dev-agent.codex-cli.registry="${NPM_REGISTRY}"');
    expect(dockerfile).toContain(`ARG OPENCODE_CLI_VERSION=${opencodeCliVersion}`);
    expect(dockerfile).toContain('io.dev-agent.opencode-cli.version="${OPENCODE_CLI_VERSION}"');
    expect(dockerfile).not.toContain("CODEX_CLI_CACHE_BUST");
    expect(dockerfile).toContain(`ARG CODEGRAPH_VERSION=${codegraphVersion}`);
    expect(dockerfile).toContain(`ARG RTK_VERSION=${rtkVersion}`);
    expect(dockerfile).toContain(`ARG GLAB_VERSION=${glabVersion}`);
    expect(dockerfile).toContain("ARG GITHUB_RELEASE_PROXY_URL=");
    expect(dockerfile).toContain("ARG TARGETARCH");
    expect(dockerfile).toContain("apt-get install -y --no-install-recommends bash ca-certificates curl git jq musl openssh-client procps python3 ripgrep util-linux");
    // legacy-skill-pack helpers (design-to-code, i18n-translator) shell out to `python3`.
    // Debian ships no `python` alias, so losing the interpreter surfaces inside a
    // skill as a bare "not found"; the build-time import check keeps it a build
    // failure instead.
    expect(dockerfile).toContain("python3 -c 'import argparse, json, pathlib, unittest, zipfile'");
    // Codex's interactive daemon uses the process start-time interface from procps.
    expect(dockerfile).toContain('ps -p "$$" -o stat= -o lstart= > /dev/null');
    // Controlled Codex assets are additive and their pins are generated at build time.
    expect(dockerfile).toContain("COPY docker/codex-controlled-bridge.mjs docker/codex-controlled-quiescence.mjs docker/codex-controlled-environment.mjs docker/ax-execute.mjs docker/codex-controlled-image-pins.mjs /opt/ci-agent/");
    expect(dockerfile).toContain("COPY docker/ax-socks-proxy.mjs docker/ax-session-history.mjs /opt/ci-agent/");
    expect(dockerfile).toContain("RUN node /opt/ci-agent/codex-controlled-image-pins.mjs --backend docker");
    // Until the controlled runtime is wired in, a pins failure must not block the runner image.
    expect(dockerfile).toContain("ARG CONTROLLED_IMAGE_PINS_REQUIRED=0");
    expect(dockerfile).toContain('|| { test "${CONTROLLED_IMAGE_PINS_REQUIRED}" != "1"');
    expect(dockerfile).toContain("https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/${glab_asset}");
    expect(dockerfile).toContain("https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/checksums.txt");
    expect(dockerfile).toContain("glab archive contains unsafe paths");
    expect(dockerfile).toContain('install -m 0755 "$glab_tmp/bin/glab" /usr/local/bin/glab');
    expect(dockerfile).toContain("glab --version");
    expect(dockerfile).toContain("https://github.com/rtk-ai/rtk/releases/download/${RTK_VERSION}/${rtk_asset}");
    expect(dockerfile).toContain("https://github.com/rtk-ai/rtk/releases/download/${RTK_VERSION}/checksums.txt");
    expect(dockerfile).toContain('rtk_url="${GITHUB_RELEASE_PROXY_URL%/}/${rtk_origin_url}"');
    expect(dockerfile).toContain("sha256sum -c -");
    expect(dockerfile).toContain('rtk_asset="rtk-x86_64-unknown-linux-musl.tar.gz"');
    expect(dockerfile).toContain('rtk_asset="rtk-aarch64-unknown-linux-gnu.tar.gz"');
    expect(dockerfile).toContain("RTK archive contains unsafe paths");
    expect(dockerfile).toContain('install -m 0755 "$rtk_tmp/rtk" /usr/local/bin/rtk');
    expect(dockerfile).toContain("rtk --version");
    expect(dockerfile).toContain("pnpm add -g");
    expect(dockerfile).toContain("@openai/codex@${CODEX_CLI_VERSION}");
    expect(dockerfile).toContain("opencode-ai@${OPENCODE_CLI_VERSION}");
    // OpenCode links its native binary from a postinstall script that pnpm 10
    // refuses to run unless the package is allowed.
    expect(dockerfile).toContain("--allow-build=opencode-ai");
    expect(dockerfile).toContain("@colbymchenry/codegraph@${CODEGRAPH_VERSION}");
    expectContainsBefore(dockerfile, "node:26-bookworm-slim", "@colbymchenry/codegraph@${CODEGRAPH_VERSION}");
    expect(dockerfile).toContain("CODEGRAPH_TELEMETRY=0");
    expect(dockerfile).toContain("command -v codex");
    expect(dockerfile).toContain("command -v opencode");
    expect(dockerfile).toContain("command -v codegraph");
    expect(dockerfile).toContain("exec /pnpm/codex");
    expect(dockerfile).toContain("exec /pnpm/opencode");
    expect(dockerfile).toContain("exec /pnpm/codegraph");
    expect(dockerfile).toContain("chmod +x /usr/local/bin/codex /usr/local/bin/opencode /usr/local/bin/codegraph");
    expect(dockerfile).toContain("codex --version");
    expect(dockerfile).toContain("opencode --version");
    expect(dockerfile).toContain("codegraph version");
    expect(dockerfile).toContain("rm -rf /root/.codex /root/.claude /root/.claude.json /root/.cursor /root/.config/cursor /root/.config/opencode");
    expectContainsBefore(dockerfile, "codegraph version", "rm -rf /root/.codex");
    // Upgrades come from rebuilding the image, never from a CLI updating itself.
    expect(dockerfile).toContain("ENV DISABLE_AUTOUPDATER=1");
    expect(dockerfile).toContain("ENV OPENCODE_DISABLE_AUTOUPDATE=1");
    // Claude Code refuses --dangerously-skip-permissions as root unless sandboxed.
    expect(dockerfile).toContain("ENV IS_SANDBOX=1");
    expect(dockerfile).not.toContain("gcompat");
    expect(dockerfile).not.toContain("apk add --no-cache");
    expect(dockerfile).toContain("git");
    expect(dockerfile).toContain("openssh-client");
    expect(dockerfile).toContain("util-linux");
    expect(dockerfile).toContain("COPY docker/runner-entrypoint.sh /usr/local/bin/ci-agent-runner-entrypoint");
    expect(dockerfile).toContain("COPY docker/ci-agent-selenium.mjs /usr/local/bin/ci-agent-selenium");
    expect(dockerfile).toContain("COPY docker/selenium-mp4.mjs /usr/local/bin/selenium-mp4.mjs");
    expect(dockerfile).toContain("chmod +x /usr/local/bin/ci-agent-runner-entrypoint /usr/local/bin/ci-agent-selenium");
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/ci-agent-runner-entrypoint"]');
    expect(dockerfile).not.toContain("CODEX_HOME=");
  });

  it("ships no optional vendor executables in the public runner or its AX base", async () => {
    const publicRunner = await readFile(runnerDockerfilePath, "utf8");
    const axRunner = await readFile(path.join(rootDir, "docker/ax-runner.Dockerfile"), "utf8");
    expect(axRunner).toContain("command -v codex && command -v opencode");
    for (const build of [publicRunner, axRunner]) {
      expect(build).not.toContain("@anthropic-ai/claude-code");
      expect(build).not.toContain("agent-cli-package.tar.gz");
      expect(build).not.toContain("/usr/local/bin/cursor-agent");
      expect(build).not.toMatch(/command -v (?:claude|agent|cursor-agent)\b/);
    }
  });

  it("installs separately pinned vendor tools while inheriting the base launcher", async () => {
    const addon = await readFile(path.join(rootDir, "docker/runner-agent-addons.Dockerfile"), "utf8");
    const lock = JSON.parse(await readFile(path.join(rootDir, "docker/agent-addons/package-lock.json"), "utf8"));
    expect(addon).toContain("FROM ${PUBLIC_RUNNER_IMAGE}");
    expect(addon).toContain("sha256sum -c -");
    expect(addon).toContain("npm ci --prefix");
    expect(addon).not.toMatch(/^(?:ENTRYPOINT|CMD|ENV HOME|WORKDIR) /m);
    expect(lock.packages["node_modules/@anthropic-ai/claude-code"].version).toBe("2.1.336");
    expect(lock.packages["node_modules/@anthropic-ai/claude-code-linux-x64"].integrity).toMatch(/^sha512-/);
  });

  it("configures npm mirrors before every Docker pnpm install", async () => {
    const [serverDockerfile, webDockerfile, runnerDockerfile] = await Promise.all([
      readFile(serverDockerfilePath, "utf8"),
      readFile(webDockerfilePath, "utf8"),
      readFile(runnerDockerfilePath, "utf8"),
    ]);

    for (const dockerfile of [serverDockerfile, webDockerfile, runnerDockerfile]) {
      expect(dockerfile).toContain("ARG NPM_REGISTRY=https://registry.npmjs.org");
      expect(dockerfile).toContain("ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY}");
      const installCorepack = "npm install --global --ignore-scripts corepack@0.36.0";
      expectContainsBefore(dockerfile, "npm config set registry ${NPM_REGISTRY}", installCorepack);
      expectContainsBefore(dockerfile, installCorepack, "corepack enable");
    }
    for (const dockerfile of [serverDockerfile, webDockerfile]) {
      expectContainsBefore(dockerfile, "pnpm config set registry ${NPM_REGISTRY}", "pnpm install");
    }
    expectContainsBefore(runnerDockerfile, "pnpm config set registry ${NPM_REGISTRY}", "pnpm add");
  });

  it("initializes RTK for the selected coding agent at runner startup", async () => {
    const entrypoint = await readFile(runnerEntrypointPath, "utf8");

    expect(entrypoint).toContain("CI_AGENT_RUNNER_AGENT");
    expect(entrypoint).toContain("rtk init -g");
    expect(entrypoint).toContain("rtk init -g --codex");
    expect(entrypoint).toContain("rtk init -g --gemini");
    expect(entrypoint).toContain('rtk init -g --agent "$agent"');
    expect(entrypoint).toContain("rtk init --agent cline");
    expect(entrypoint).toContain("rtk init --agent kilocode");
    expect(entrypoint).toContain("rtk init --agent antigravity");
    expect(entrypoint).toContain("rtk init --agent hermes");
    expect(entrypoint).toContain("RTK has no documented opencode init target");
    // `rtk init -g` writes ~/.claude/RTK.md; the image build wipes /root/.claude,
    // so the home dirs must exist (mounted or created) BEFORE RTK runs — CI job
    // 2818520 failed the claude smoke on exactly this. And a broken RTK must
    // not fail the task.
    expectContainsBefore(entrypoint, "\nprepare_agent_config_links\n", 'rtk_init_for_agent "${CI_AGENT_RUNNER_AGENT:-}"');
    expect(entrypoint).toContain('mkdir -p "$home_dir/.codex" "$home_dir/.claude" "$home_dir/.cursor" "$home_dir/.config/opencode"');
    expect(entrypoint).toContain("rtk init failed; continuing without RTK");
    expect(entrypoint).toContain('exec "$@"');
  });

  it("creates the agent home dirs even when nothing is mounted", async () => {
    const fixture = await createEntrypointFixture();
    await execFileAsync("sh", [runnerEntrypointPath, "true"], {
      env: {
        ...process.env,
        HOME: fixture.homeDir,
        CODEX_HOME: "",
        CLAUDE_CONFIG_DIR: "",
        OPENCODE_CONFIG_DIR: "",
        CURSOR_CONFIG_DIR: "",
        RTK_INIT_ENABLED: "0",
        CODEGRAPH_INSTALL_ENABLED: "0",
        CI_AGENT_RUNNER_AGENT: "claude",
        PATH: `${fixture.fakeBin}:${process.env.PATH ?? ""}`,
      },
    });
    for (const dir of [".codex", ".claude", ".cursor", ".config/opencode", ".local/share/opencode"]) {
      expect((await lstat(path.join(fixture.homeDir, dir))).isDirectory()).toBe(true);
    }
  });

  it("configures CodeGraph for the selected coding agent at runner startup", async () => {
    const entrypoint = await readFile(runnerEntrypointPath, "utf8");

    expect(entrypoint).toContain("CODEGRAPH_INSTALL_ENABLED");
    expect(entrypoint).toContain("codegraph install --target=\"$target\" --location=global --yes");
    expect(entrypoint).toContain("codegraph_target_for_agent");
    expect(entrypoint).toContain("link_agent_config_dir");
    expect(entrypoint).toContain('${CODEX_HOME:-}');
    expect(entrypoint).toContain('${CLAUDE_CONFIG_DIR:-}');
    expect(entrypoint).toContain('${OPENCODE_CONFIG_DIR:-}');
    expect(entrypoint).toContain('${CURSOR_CONFIG_DIR:-}');
    expect(entrypoint).toContain('export XDG_CONFIG_HOME="$CURSOR_CONFIG_DIR"');
    expect(entrypoint).toContain('"${OPENCODE_CONFIG_DIR}/data" "$home_dir/.local/share/opencode"');
    expect(entrypoint).toContain('rmdir "$target_path"');
    expect(entrypoint).toContain("ci-agent runner: codegraph is not installed");
    expect(entrypoint).toContain("ci-agent runner: codegraph install failed; continuing without codegraph");
    expect(entrypoint).toContain("return 0");
  });

  it.each([
    { agent: "claude", key: "CLAUDE_CONFIG_DIR", directory: ".claude" },
    { agent: "opencode", key: "XDG_CONFIG_HOME", directory: ".config" },
  ])("installs $agent CodeGraph only in the staged AX configuration home", async ({ agent, key, directory }) => {
    const fixture = await createEntrypointFixture();
    const installer = path.join(fixture.homeDir, "ax-native-codegraph-install");
    await writeFile(installer, await readFile(runnerEntrypointPath));
    const graph = path.join(fixture.fakeBin, "codegraph");
    const invocation = path.join(fixture.homeDir, "graph-invocation");
    await writeFile(graph, '#!/bin/sh\n{ printf "%s\\n" "$*"; printenv "$FIXTURE_CONFIG_KEY"; } > "$HOME/graph-invocation"\n', { mode: 0o755 });
    const configHome = path.join(fixture.homeDir, directory);
    const env = { ...process.env, HOME: fixture.homeDir, CODEX_HOME: "", CI_AGENT_RUNNER_AGENT: agent,
      FIXTURE_CONFIG_KEY: key, CODEGRAPH_INSTALL_ENABLED: "1", PATH: `${fixture.fakeBin}:${process.env.PATH ?? ""}` };

    await execFileAsync("/bin/sh", [installer], { env: { ...env, [key]: configHome,
      CODEGRAPH_INSTALL_ENABLED: "0" } });
    await execFileAsync("/bin/sh", [installer], { env: { ...env, [key]: path.join(fixture.homeDir, "other") } });
    await expect(access(invocation)).rejects.toMatchObject({ code: "ENOENT" });
    await execFileAsync("/bin/sh", [installer], { env: { ...env, [key]: configHome } });
    await expect(readFile(invocation, "utf8")).resolves.toEqual(
      `install --target=${agent} --location=global --yes\n${configHome}\n`,
    );
  });

  it.each([true, false])("keeps setup input and installer chatter out of the Docker terminal (tools succeed: %s)", async (succeeds) => {
    const fixture = await createEntrypointFixture();
    for (const name of ["rtk", "codegraph"]) {
      const executable = path.join(fixture.fakeBin, name);
      await writeFile(executable, [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >"$HOME/${name}-args"`,
        `printf '%s\\n' "${name} stdout"`,
        `printf '%s\\n' "${name} stderr" >&2`,
        "IFS= read -r input || true",
        `exit ${succeeds ? 0 : 1}`,
      ].join("\n") + "\n");
      await chmod(executable, 0o755);
    }
    const shell = path.join(fixture.fakeBin, "sh");
    await writeFile(shell, "#!/bin/sh\nIFS= read -r input || exit 1\nprintf '%s\\r\\n' \"$input\"\n", { mode: 0o755 });
    const run = execFileAsync("/bin/sh", [runnerEntrypointPath, ...buildInteractiveRunnerCommand(["claude"])], {
      env: {
        ...process.env,
        HOME: fixture.homeDir,
        CODEX_HOME: "",
        CLAUDE_CONFIG_DIR: "",
        OPENCODE_CONFIG_DIR: "",
        CURSOR_CONFIG_DIR: "",
        RTK_INIT_ENABLED: "1",
        CODEGRAPH_INSTALL_ENABLED: "1",
        CI_AGENT_RUNNER_AGENT: "claude",
        PATH: `${fixture.fakeBin}:${process.env.PATH ?? ""}`,
      },
    });
    run.child.stdin?.end("terminal input\n");
    await expect(run).resolves.toEqual({
      stdout: "terminal input\r\n",
      stderr: succeeds ? "" :
        "ci-agent runner: rtk init failed; continuing without RTK\r\n" +
        "ci-agent runner: codegraph install failed; continuing without codegraph\r\n",
    });
    await expect(readFile(path.join(fixture.homeDir, "rtk-args"), "utf8")).resolves.toBe("init -g\n");
    await expect(readFile(path.join(fixture.homeDir, "codegraph-args"), "utf8")).resolves.toBe("install --target=claude --location=global --yes\n");
  });

  it("links opencode's XDG data dir into the mounted config dir so auth.json persists", async () => {
    const fixture = await createEntrypointFixture();
    const opencodeDir = path.join(fixture.homeDir, "..", "opencode-config");
    await execFileAsync("sh", [runnerEntrypointPath, "true"], {
      env: {
        ...process.env,
        HOME: fixture.homeDir,
        CODEX_HOME: fixture.codexHome,
        CLAUDE_CONFIG_DIR: "",
        OPENCODE_CONFIG_DIR: opencodeDir,
        RTK_INIT_ENABLED: "0",
        CODEGRAPH_INSTALL_ENABLED: "0",
        CI_AGENT_RUNNER_AGENT: "opencode",
        PATH: `${fixture.fakeBin}:${process.env.PATH ?? ""}`,
      },
    });

    // Credentials written by `opencode auth login` land in ~/.local/share/opencode/
    // auth.json; that path must resolve into the one host-mounted directory.
    expect(await readlink(path.join(fixture.homeDir, ".config", "opencode"))).toBe(opencodeDir);
    expect(await readlink(path.join(fixture.homeDir, ".local", "share", "opencode"))).toBe(path.join(opencodeDir, "data"));
  });

  it("creates no dangling links when enforce sets only one agent config dir", async () => {
    // enforce 下 credentialDirEnv 只产出该 agent 的一个变量，另两个根本不存在；
    // entrypoint 必须对空变量 no-op（普通目录而非软链）并正常退出。
    const cases = [
      { variable: "CODEX_HOME", linked: ".codex", others: [".claude", ".cursor", ".config/opencode"] },
      { variable: "CLAUDE_CONFIG_DIR", linked: ".claude", others: [".codex", ".cursor", ".config/opencode"] },
      { variable: "OPENCODE_CONFIG_DIR", linked: ".config/opencode", others: [".codex", ".claude", ".cursor"] },
      { variable: "CURSOR_CONFIG_DIR", linked: ".cursor", others: [".codex", ".claude", ".config/opencode"] },
    ] as const;
    for (const testCase of cases) {
      const fixture = await createEntrypointFixture();
      const configDir = path.join(fixture.homeDir, "..", `only-${testCase.variable}`);
      await execFileAsync("sh", [runnerEntrypointPath, "true"], {
        env: {
          ...process.env,
          HOME: fixture.homeDir,
          CODEX_HOME: "",
          CLAUDE_CONFIG_DIR: "",
          OPENCODE_CONFIG_DIR: "",
          CURSOR_CONFIG_DIR: "",
          [testCase.variable]: configDir,
          RTK_INIT_ENABLED: "0",
          CODEGRAPH_INSTALL_ENABLED: "0",
          CI_AGENT_RUNNER_AGENT: "codex",
          PATH: `${fixture.fakeBin}:${process.env.PATH ?? ""}`,
        },
      });

      expect(await readlink(path.join(fixture.homeDir, testCase.linked))).toBe(configDir);
      for (const other of testCase.others) {
        const stats = await lstat(path.join(fixture.homeDir, other));
        expect(stats.isSymbolicLink()).toBe(false);
        expect(stats.isDirectory()).toBe(true);
      }
      const opencodeData = await lstat(path.join(fixture.homeDir, ".local/share/opencode"));
      expect(opencodeData.isSymbolicLink()).toBe(testCase.variable === "OPENCODE_CONFIG_DIR");
    }
  });

  it("replaces empty agent config directories and preserves non-empty ones", async () => {
    const emptyCase = await createEntrypointFixture();
    await mkdir(path.join(emptyCase.homeDir, ".codex"), { recursive: true });

    await runEntrypointWithFixture(emptyCase);

    expect((await lstat(path.join(emptyCase.homeDir, ".codex"))).isSymbolicLink()).toBe(true);
    expect(await readlink(path.join(emptyCase.homeDir, ".codex"))).toBe(emptyCase.codexHome);

    const nonEmptyCase = await createEntrypointFixture();
    const nonEmptyCodexPath = path.join(nonEmptyCase.homeDir, ".codex");
    await mkdir(nonEmptyCodexPath, { recursive: true });
    await writeFile(path.join(nonEmptyCodexPath, "config.json"), "{}\n");

    await runEntrypointWithFixture(nonEmptyCase);

    expect((await lstat(nonEmptyCodexPath)).isSymbolicLink()).toBe(false);
    await expect(readFile(path.join(nonEmptyCodexPath, "config.json"), "utf8")).resolves.toBe("{}\n");
  });



  it("keeps Plannotator out of the public base and installs verified upstream inputs in the derived server", async () => {
    const base = await readFile(serverDockerfilePath, "utf8");
    expect(base).not.toMatch(/plannotator|\bbun\b/i);

    const dockerfile = await readFile(path.join(rootDir, "docker/server-with-plannotator.Dockerfile"), "utf8");
    expect(dockerfile).toContain("FROM ${SERVER_BASE_IMAGE}");
    expect(dockerfile).toContain("AS plannotator-builder");
    expect(dockerfile).toContain(`ARG PLANNOTATOR_VERSION=${plannotatorVersion}`);
    expect(dockerfile).toContain("ARG TARGETARCH");
    expect(dockerfile).toContain("bun-linux-x64-musl-baseline");
    expect(dockerfile).toContain("bun-linux-aarch64-musl");
    expect(dockerfile).toContain("https://github.com/oven-sh/bun/releases/download/");
    expect(dockerfile).toMatch(/https:\/\/codeload\.github\.com\/backnotprop\/plannotator\/tar\.gz\/[a-f0-9]{40}/);
    expect(dockerfile.match(/sha256sum -c -/g)).toHaveLength(2);
    expect(dockerfile).toContain("--retry-max-time 900");
    expect(dockerfile).toContain("--max-time 600");
    expect(dockerfile).toContain('/usr/local/bin/bun install --frozen-lockfile --linker=hoisted --omit=peer --network-concurrency=8 --registry="$plannotator_npm_registry"');
    expect(dockerfile.match(/--omit=peer/g) ?? []).toHaveLength(4);
    expect(dockerfile.match(/--network-concurrency=8/g) ?? []).toHaveLength(4);
    expect(dockerfile).toContain("ARG NPM_REGISTRY=https://registry.npmjs.org");
    expect(dockerfile.match(/--registry="\$plannotator_npm_registry"/g) ?? []).toHaveLength(4);
    expect(dockerfile.match(/\/usr\/local\/bin\/bun pm cache rm/g) ?? []).toHaveLength(2);
    expect(dockerfile).toContain("/usr/local/bin/bun run build:review");
    expect(dockerfile).toContain("/usr/local/bin/bun run build:hook");
    expect(dockerfile).toContain('/usr/local/bin/bun install --frozen-lockfile --linker=hoisted --production --omit=peer --network-concurrency=8 --registry="$plannotator_npm_registry"');
    expect(dockerfile).toContain('"$PLANNOTATOR_HOME/apps/portal"');
    expect(dockerfile).toContain('"$PLANNOTATOR_HOME/packages/ui"');
    expect(dockerfile).toContain('exec /usr/local/bin/bun "$PLANNOTATOR_HOME/apps/hook/server/index.ts" "$@"');
    expect(dockerfile).toContain('rm -rf "$plannotator_source_tmp"');
    expect(dockerfile).toContain("COPY --from=plannotator-builder /usr/local/bin/bun /usr/local/bin/bun");
    expect(dockerfile).toContain("COPY --from=plannotator-builder /opt/plannotator /opt/plannotator");
    expect(dockerfile).toContain('test "$plannotator_version_output" = "plannotator ${PLANNOTATOR_VERSION}"');
    expect(dockerfile).toContain('/usr/local/bin/plannotator --help | grep -F "plannotator annotate "');
    expect(dockerfile).toContain('/usr/local/bin/plannotator annotate 2>&1 | grep -F "Usage: plannotator annotate "');
    expect(dockerfile).not.toContain("https://plannotator.ai/install.sh");
    expect(dockerfile).not.toContain("bun build apps/hook/server/index.ts --compile");
    expect(dockerfile).not.toMatch(/curl[^\n]*\|[^\n]*bash/);
  });








});
