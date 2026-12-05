import type { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import { prepareAxAgentExecution } from "../../packages/runner/src/ax/execution.ts";
import { buildRunnerCommand } from "../../packages/runner/src/commands.ts";
import { buildGitLabAuthPreflightRunnerCommand } from "../../packages/runner/src/docker-runner.ts";

const executionRoot = "/workspace/.ci-agent-runtime";
const ref = { atespace: "fixture", name: "codegraph" };
const launches = [];
for (const mode of ["enabled", "disabled", "configured-grace", "configured-other"] as const) {
  const executionId = `fixture-${mode}`;
  const files: Array<{ path: string; content: string }> = [];
  const guest = {
    writeFile: async (_ref, path, content) => { files.push({ path, content: Buffer.from(content).toString("base64") }); },
  } satisfies Pick<AxGuestClient, "writeFile">;
  const workspace = `${executionRoot}/repositories/${mode}`;
  const prompt = "Use the CodeGraph tool, if available, to explore graphProof and report its implementation.";
  const codexConfigOverrides = [
    "model=gpt-5.5", "cli_auth_credentials_store=file",
    `openai_base_url=http://127.0.0.1:14189/${mode}/v1`,
  ];
  const dockerCommand = buildGitLabAuthPreflightRunnerCommand(buildRunnerCommand({
    agent: "codex", mode: "nonInteractive", workspace, supportsYolo: true, codexConfigOverrides,
  }), { consumePromptStdin: true, workspace, taskId: executionId, waitForCodeGraph: true });
  const execution = await prepareAxAgentExecution(guest as AxGuestClient, ref, {
    agent: "codex", installNativeCodeGraph: true, executionId, executionRoot, workspace, projectPath: "fixture/codegraph",
    prompt, codexConfigOverrides,
    env: {
      CODEGRAPH_INSTALL_ENABLED: mode === "disabled" ? "0" : "1",
      CODEGRAPH_INIT_ENABLED: "1", CODEGRAPH_TELEMETRY: "0",
      RUST_LOG: "warn,codex_mcp_startup=debug,codex_mcp=debug,rmcp=debug",
      CODEX_HOME: `${executionRoot}/.ci-agent/executions/${executionId}/private/.codex`,
    },
    privateFiles: [
      { path: ".codex/auth.json", content: JSON.stringify({ OPENAI_API_KEY: "synthetic-codegraph-fixture-key" }) },
      ...(mode === "configured-grace" ? [{
        path: ".codex/config.toml", content: "mcp_optional_startup_grace_ms = 25\n",
      }] : []),
      ...(mode === "configured-other" ? [{
        path: ".codex/config.toml",
        content: '[mcp_servers.fixture_extra]\ncommand = "codegraph"\nargs = ["serve", "--mcp"]\n',
      }] : []),
    ],
  });
  launches.push({ mode, workspace, execution, files, dockerCommand, prompt });
}
process.stdout.write(JSON.stringify(launches));
