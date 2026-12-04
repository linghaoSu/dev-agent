import type { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import { prepareAxAgentExecution } from "../../packages/runner/src/ax/execution.ts";

const executionRoot = "/workspace/.ci-agent-runtime";
const ref = { atespace: "fixture", name: "codegraph" };
const launches = [];
for (const mode of ["enabled", "disabled"] as const) {
  const executionId = `fixture-${mode}`;
  const files: Array<{ path: string; content: string }> = [];
  const guest = {
    writeFile: async (_ref, path, content) => { files.push({ path, content: Buffer.from(content).toString("base64") }); },
  } satisfies Pick<AxGuestClient, "writeFile">;
  const workspace = `${executionRoot}/repositories/${mode}`;
  const execution = await prepareAxAgentExecution(guest as AxGuestClient, ref, {
    agent: "codex", installNativeCodeGraph: true, executionId, executionRoot, workspace, projectPath: "fixture/codegraph",
    prompt: "Use the CodeGraph tool, if available, to explore graphProof and report its implementation.",
    codexConfigOverrides: [
      // The synthetic endpoint uses the standard Responses tool wire format.
      "model=gpt-5.5", "cli_auth_credentials_store=file",
      ...(mode === "enabled" ? ["mcp_optional_startup_grace_ms=0", "mcp_servers.codegraph.startup_timeout_sec=5"] : []),
      `openai_base_url=http://127.0.0.1:14189/${mode}/v1`,
    ],
    env: {
      CODEGRAPH_INSTALL_ENABLED: mode === "enabled" ? "1" : "0",
      CODEGRAPH_INIT_ENABLED: "1", CODEGRAPH_TELEMETRY: "0",
      RUST_LOG: "warn,codex_mcp_startup=debug,codex_mcp=debug,rmcp=debug",
      CODEX_HOME: `${executionRoot}/.ci-agent/executions/${executionId}/private/.codex`,
    },
    privateFiles: [{ path: ".codex/auth.json", content: JSON.stringify({ OPENAI_API_KEY: "synthetic-codegraph-fixture-key" }) }],
  });
  launches.push({ mode, workspace, execution, files });
}
process.stdout.write(JSON.stringify(launches));
