import { execFile } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";
import { buildDockerExecArgs } from "../packages/runner/src/docker-runner.ts";
import { buildGitLabAuthPreflightRunnerCommand, SESSION_PROJECT_INSTRUCTIONS_ENV } from "../packages/runner/src/launch-command.ts";

const exec = promisify(execFile);
const instructions = '使用项目术语。\nInclude "quoted wording" and preserve the newline.';

describe("Docker interactive project instruction launch", () => {
  it.each(["codex", "owned-codex", "claude", "opencode"] as const)("delivers native %s instructions outside the Docker command", async (agent) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "interactive-instructions-"));
    const executable = path.join(directory, "fake-agent");
    try {
      await writeFile(executable, `#!/usr/bin/env node
const fs = require("node:fs");
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}");
const file = config.instructions?.at(-1);
process.stdout.write(JSON.stringify({
  args: process.argv.slice(2), config, file,
  content: file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null,
  promptRemainedInEnvironment: Object.hasOwn(process.env, "${SESSION_PROJECT_INSTRUCTIONS_ENV}"),
}));
`, { mode: 0o700 });
      const argumentsBefore = agent === "owned-codex" ? ["supervisor.mjs", "/usr/local/bin/codex", "--yolo"] : [];
      const command = buildGitLabAuthPreflightRunnerCommand([executable, ...argumentsBefore, "--model", "synthetic"], {
        consumePromptStdin: false, codegraph: false, sessionInstructions: agent,
      });
      expect(command.join(" ")).not.toContain(instructions);
      const env = {
        PATH: process.env.PATH,
        [SESSION_PROJECT_INSTRUCTIONS_ENV]: agent.endsWith("codex") ? JSON.stringify(instructions) : instructions,
        ...(agent === "opencode" ? { OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: ["existing.md"], model: "synthetic/model" }) } : {}),
      };
      const retainedExec = buildDockerExecArgs({ containerName: "retained-fixture", command, env: {
        [SESSION_PROJECT_INSTRUCTIONS_ENV]: env[SESSION_PROJECT_INSTRUCTIONS_ENV],
      } });
      expect(retainedExec.args.slice(0, 2)).toEqual(["exec", "-i"]);
      expect(retainedExec.args.join(" ")).not.toContain(instructions);
      if (agent.endsWith("codex")) {
        expect(retainedExec.envFile).toBe(`${SESSION_PROJECT_INSTRUCTIONS_ENV}=${JSON.stringify(instructions)}\n`);
      } else {
        expect(retainedExec.env?.[SESSION_PROJECT_INSTRUCTIONS_ENV]).toBe(instructions);
      }
      const { stdout } = await exec(command[0]!, command.slice(1), { env });
      const launched = JSON.parse(stdout);
      expect(launched.promptRemainedInEnvironment).toBe(false);
      if (agent === "opencode") {
        expect(launched.args).toEqual(["--model", "synthetic"]);
        expect(launched.config).toEqual({ instructions: ["existing.md", launched.file], model: "synthetic/model" });
        expect(launched.content).toBe(instructions);
        await expect(access(launched.file)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        const flags = agent === "claude" ? ["--append-system-prompt", instructions]
          : ["-c", `developer_instructions=${JSON.stringify(instructions)}`];
        expect(launched.args).toEqual([...argumentsBefore, ...flags, "--model", "synthetic"]);
      }
    } finally { await rm(directory, { force: true, recursive: true }); }
  });
});
