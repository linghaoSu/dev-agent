import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";

it.runIf(process.env.GITHUB_ACTIONS === "true")("uses task-owned Playwright with and without an external control plane", async () => {
  const policy = { proxyUrl: "http://browser-proxy.example.test:3128", projectOrigins: { 123: ["https://preview.example.test"] },
    directIssueOrigins: { 123: "https://preview.example.test" } };
  async function compose(...overrides: string[]) {
    const { stdout } = await promisify(execFile)("docker", [
      "compose", "--project-name", "dev-agent", "--env-file", "/dev/null", "-f", "deploy/docker-compose.yml",
      ...overrides.flatMap(file => ["-f", "deploy/examples/" + file + ".compose.yml"]), "config", "--format", "json",
    ], {
      env: { PATH: process.env.PATH, SERVER_IMAGE: "fixture:server", RUNNER_IMAGE: "fixture:runner", WEB_IMAGE: "fixture:web",
        POSTGRES_PASSWORD: "fixture", DATABASE_URL: "postgresql://fixture/db", GITLAB_OAUTH_CLIENT_ID: "fixture",
        GITLAB_OAUTH_CLIENT_SECRET: "fixture", GITLAB_USER_TOKEN_ENCRYPTION_KEY: "fixture", SUBSTRATE_CONFIG_DIR: "/fixture",
        PLAYWRIGHT_BROWSER_POLICY: JSON.stringify(policy) },
    });
    return JSON.parse(stdout).services;
  }

  const external = await compose("substrate-external");
  expect(external.server.environment.SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE).toBe("/run/secrets/substrate/config.json");
  for (const services of [await compose(), external]) {
    expect(Object.keys(services).sort()).toEqual(["docker-capture", "postgres", "redis", "server", "web"]);
    const environment = services.server.environment;
    expect(Object.keys(environment).filter(key => key.startsWith("SELENIUM_"))).toEqual([]);
    expect(loadConfig({ PLAYWRIGHT_BROWSER_POLICY: environment.PLAYWRIGHT_BROWSER_POLICY }).playwrightBrowser).toEqual(policy);
  }
});
