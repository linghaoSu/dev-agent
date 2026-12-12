import { describe, expect, it } from "vitest";
import { codexSessionCommands } from "../docker/substrate-session/codex-commands.mjs";

const model = ["-c", 'model_provider="ci_agent_session"'];
const native = "/tmp/session/native.sock";
const terminal = "/tmp/session/terminal.sock";
const ownedThread = "01912345-6789-7000-8080-000000000001";
const permissions = ["-a", "never", "-c", 'sandbox_mode="workspace-write"',
  "-c", "sandbox_workspace_write.network_access=true"];

describe("the pinned Codex Session launch arguments", () => {
  it("preserves the private server and cold terminal permissions", () => {
    const commands = codexSessionCommands(model, native, terminal);
    expect(commands.server).toEqual([...permissions, ...model, "app-server", "--listen", `unix://${native}`]);
    expect(commands.terminal).toEqual([...permissions, ...model, "--remote", `unix://${terminal}`, "-C", "/workspace"]);
  });

  it("resumes the owned thread without resending terminal permissions", () => {
    const commands = codexSessionCommands(model, native, terminal, ownedThread);
    expect(commands.server).toEqual(codexSessionCommands(model, native, terminal).server);
    expect(commands.terminal).toEqual([...model, "--remote", `unix://${terminal}`, "resume", ownedThread, "-C", "/workspace"]);
  });
});
