import { buildRunnerCommand } from "../../packages/runner/src/commands.ts";
import { buildGitLabAuthPreflightRunnerCommand } from "../../packages/runner/src/docker-runner.ts";

const executionRoot = "/workspace/.ci-agent-runtime";
const launches: Array<{
  mode: string; workspace: string;
  dockerCommand: string[]; prompt: string;
  scoped?: Record<"docker" | "substrate", { name: string; prompt: string }[]>;
  config?: string; configPath?: string; env?: Record<string, string>;
}> = [];
for (const mode of ["enabled", "disabled", "configured-grace", "configured-other"] as const) {
  const executionId = `fixture-${mode}`;
  const workspace = `${executionRoot}/repositories/${mode}`;
  const prompt = "Use the CodeGraph tool, if available, to explore graphProof and report its implementation.";
  const codexConfigOverrides = [
    "model=gpt-5.5", "cli_auth_credentials_store=file",
    `openai_base_url=http://127.0.0.1:14189/${mode}/v1`,
  ];
  const dockerCommand = buildGitLabAuthPreflightRunnerCommand(buildRunnerCommand({
    agent: "codex", mode: "nonInteractive", workspace, supportsYolo: true, codexConfigOverrides,
  }), { consumePromptStdin: true, workspace, taskId: executionId, waitForCodeGraph: true });
  const config = mode === "configured-grace" ? "mcp_optional_startup_grace_ms = 25\n"
    : mode === "configured-other" ? '[mcp_servers.fixture_extra]\ncommand = "codegraph"\nargs = ["serve", "--mcp"]\n'
    : undefined;
  launches.push({ mode, workspace, dockerCommand, prompt, ...(config ? { configPath: ".codex/config.toml", config } : {}) });
}
const mode = "opencode";
const workspace = `${executionRoot}/repositories/${mode}`;
const executionId = "fixture-opencode";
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
const dockerCommand = buildGitLabAuthPreflightRunnerCommand(buildRunnerCommand({
  ...command, mode: "nonInteractive", supportsYolo: true,
}), { consumePromptStdin: true, workspace, taskId: executionId });
launches.push({ mode, workspace, dockerCommand, prompt, config, configPath, env });

const claudeId = "fixture-claude";
const claudeWorkspace = `${executionRoot}/repositories/claude`;
const claudeCommand = { agent: "claude" as const, workspace: claudeWorkspace, extraArgs: ["--model", "claude-sonnet-4-6"] };
const claudeEnv = {
  ANTHROPIC_BASE_URL: "http://127.0.0.1:14189/claude",
  ANTHROPIC_API_KEY: "synthetic-codegraph-fixture-key",
  DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false", MCP_CONNECTION_NONBLOCKING: "0",
  // Prove the source arrives from the MCP response, independently of prompt-hook preloading.
  CODEGRAPH_NO_PROMPT_HOOK: "1",
  CODEGRAPH_INIT_ENABLED: "1", CODEGRAPH_INSTALL_ENABLED: "1", CODEGRAPH_TELEMETRY: "0",
};
const claudeConfigPath = ".claude/settings.json";
const claudeConfig = JSON.stringify({ env: { CODEGRAPH_FIXTURE_SETTINGS: "preserved" } });
const claudeDockerCommand = buildGitLabAuthPreflightRunnerCommand(buildRunnerCommand({
  ...claudeCommand, mode: "nonInteractive", supportsYolo: true,
}), { consumePromptStdin: true, workspace: claudeWorkspace, taskId: claudeId });
launches.push({ mode: "claude", workspace: claudeWorkspace,
  dockerCommand: claudeDockerCommand, prompt, config: claudeConfig, configPath: claudeConfigPath, env: claudeEnv });
if (process.env.VERIFY_PROMPT_SCOPE) {
  const { workerInputs } = await import("./prompt-scope.mts");
  launches.find(item => item.mode === "disabled")!.scoped = {
    docker: await workerInputs("docker"), substrate: await workerInputs("substrate"),
  };
}
process.stdout.write(JSON.stringify(launches));
