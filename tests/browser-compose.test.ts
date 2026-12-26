import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";

it.runIf(process.env.GITHUB_ACTIONS === "true")("keeps Grid opt-in alongside task-owned Playwright and an external control plane", async () => {
  const policy = { proxyUrl: "http://browser-proxy.example.test:3128", projectOrigins: { 123: ["https://preview.example.test"] } };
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

  const normal = await compose();
  expect(Object.keys(normal).filter(name => name.startsWith("selenium"))).toEqual([]);
  expect(normal.server.environment.SELENIUM_REMOTE_URL).toBeFalsy();
  expect(normal.server.environment.SELENIUM_PREVIEW_URL).toBeFalsy();
  expect(loadConfig({ PLAYWRIGHT_BROWSER_POLICY: normal.server.environment.PLAYWRIGHT_BROWSER_POLICY }).playwrightBrowser).toEqual(policy);

  const legacy = await compose("substrate-external", "selenium-legacy");
  expect(legacy.server.environment).toMatchObject({
    SELENIUM_REMOTE_URL: "http://selenium:4444/wd/hub",
    PLAYWRIGHT_BROWSER_POLICY: JSON.stringify(policy),
    SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE: "/run/secrets/substrate/config.json",
  });
  expect(legacy["selenium-video"].volumes[0].source).toBe(legacy.server.environment.SELENIUM_VIDEO_DIR);
  for (const name of ["selenium", "selenium-chrome"]) expect(legacy[name].ports[0].host_ip).toBe("127.0.0.1");
});
