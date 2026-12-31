import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sessionInstructions } from "../apps/server/src/project-instructions.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { codexSessionCommands, installSessionInstructions } from "../docker/substrate-session/codex-commands.mjs";

const model = ["-c", 'model_provider="ci_agent_session"'];
const native = "/tmp/session/native.sock";
const terminal = "/tmp/session/terminal.sock";
const ownedThread = "01912345-6789-7000-8080-000000000001";
const permissions = ["-a", "never", "-c", 'sandbox_mode="danger-full-access"'];

describe("the pinned Codex Session launch arguments", () => {
  it("keeps the first project instructions and inherited language in only this Session's home", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      project: { id: 123, pathWithNamespace: "group/project" }, agent: "codex",
      trigger: "MR_ASSIGNED_REVIEW", payload: { object_kind: "merge_request" },
    });
    await store.updateGroupSettings("group", { promptLanguage: "en" });
    await store.updateProjectSettings(123, { projectPrompt: "Synthetic '$NAME'\n$(echo unsafe)" });
    const root = await mkdtemp(join(tmpdir(), "session-instructions-"));
    const home = join(root, "first"), next = join(root, "next");
    try {
      const initial = await sessionInstructions(store, task);
      await installSessionInstructions(home, initial);
      await store.updateProjectSettings(123, { projectPrompt: "replacement", promptLanguage: "none" });
      const replacement = await sessionInstructions(store, task);
      await installSessionInstructions(home, replacement);
      const saved = await readFile(join(home, ".codex/AGENTS.md"), "utf8");
      expect(saved).toBe(initial);
      expect(saved).toContain("Synthetic '$NAME'\n$(echo unsafe)");
      expect(saved.match(/## Project instructions/g)).toHaveLength(1);
      expect(saved.match(/in English/g)).toHaveLength(1);
      expect(saved).not.toMatch(/replacement|Playwright|project-run/);
      expect(replacement).not.toContain("Final output language");
      await store.updateProjectSettings(123, { projectPrompt: "omit this block sk-" + "x".repeat(24) });
      const omitted = await sessionInstructions(store, task);
      expect(omitted).toBe("");
      await installSessionInstructions(next, omitted);
      await installSessionInstructions(next, replacement);
      expect(await readFile(join(next, ".codex/AGENTS.md"), "utf8")).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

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
