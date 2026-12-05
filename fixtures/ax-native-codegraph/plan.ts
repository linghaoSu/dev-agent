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
const mode = "opencode";
const workspace = `${executionRoot}/repositories/${mode}`;
const executionId = "fixture-opencode";
const home = `${executionRoot}/.ci-agent/executions/${executionId}/private`;
const files: Array<{ path: string; content: string }> = [];
const guest = {
  writeFile: async (_ref, path, content) => { files.push({ path, content: Buffer.from(content).toString("base64") }); },
} satisfies Pick<AxGuestClient, "writeFile">;
const prompt = "Use CodeGraph to explore graphProof.";
const command = { agent: "opencode" as const, workspace, extraArgs: ["--model", "fixture/proof"] };
const env = {
  OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
  CODEGRAPH_INIT_ENABLED: "1", CODEGRAPH_INSTALL_ENABLED: "1", CODEGRAPH_TELEMETRY: "0",
};
const config = JSON.stringify({
  provider: { fixture: {
    npm: "@ai-sdk/openai-compatible", name: "Fixture",
    options: { baseURL: "http://127.0.0.1:14189/opencode/v1", apiKey: "synthetic-codegraph-fixture-key" },
    models: { proof: { name: "Fixture Proof", tool_call: true } },
  } },
});
const configPath = ".config/opencode/opencode.json";
const execution = await prepareAxAgentExecution(guest as AxGuestClient, ref, {
  ...command,
  installNativeCodeGraph: true, executionId, executionRoot, projectPath: "fixture/codegraph", prompt,
  env: { ...env, XDG_CONFIG_HOME: `${home}/.config`, XDG_DATA_HOME: `${home}/.local/share`, XDG_CACHE_HOME: `${home}/.cache` },
  privateFiles: [{ path: configPath, content: config }],
});
const dockerCommand = buildGitLabAuthPreflightRunnerCommand(buildRunnerCommand({
  ...command, mode: "nonInteractive", supportsYolo: true,
}), { consumePromptStdin: true, workspace, taskId: executionId });
process.stdout.write(JSON.stringify([...launches, { mode, workspace, execution, files, dockerCommand, prompt, config, configPath, env }]));
