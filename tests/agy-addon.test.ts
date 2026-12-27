import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const apiKey = "synthetic-gemini-key";
const google = "https://generativelanguage.googleapis.com";
const gateway = "https://gateway.example.test/internal/substrate/claude";
const placeholder = "substrate-egress-placeholder";
const prompt = "/review sum.js\nCheck addition.";
const selection = ["--model", "gemini-test", "--effort", "high"];
const flags = ["--no-server", "--log-file", "/dev/null", "--settings", '{"modelProvider":"gemini"}', ...selection];
const supervisor = {
  DEV_AGENT_AUTH_DIR: undefined, ANTHROPIC_BASE_URL: gateway, ANTHROPIC_AUTH_TOKEN: placeholder,
  SSL_CERT_FILE: "/run/ci-agent-trust/roots.pem", NODE_EXTRA_CA_CERTS: "/run/ci-agent-trust/roots.pem",
};
let root: string, workspace: string, auth: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agy-addon-"));
  workspace = join(root, "workspace");
  auth = join(root, "credential");
  mkdirSync(workspace);
  mkdirSync(auth);
  writeFileSync(join(workspace, "sum.js"), "export const sum = (a, b) => a - b;");
  writeFileSync(join(auth, "auth.json"), JSON.stringify({ apiKey }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function invoke(args: string[], env: NodeJS.ProcessEnv = {}, input = prompt) {
  const child = spawnSync(process.execPath, [
    "--import", resolve("fixtures/agy-addon-fake/preload.mjs"), resolve("docker/agy-addon.mjs"), ...args,
  ], {
    cwd: workspace, input, encoding: "utf8", timeout: 10_000,
    env: {
      HOME: workspace, DEV_AGENT_AUTH_DIR: auth, GIT_CONFIG_COUNT: "1",
      GEMINI_API_KEY: "ambient", GOOGLE_API_KEY: "ambient", AGY_ADC_AUTH: "true",
      GOOGLE_GEMINI_BASE_URL: "https://elsewhere.example.test", HTTPS_PROXY: "https://elsewhere.example.test",
      ...env,
    },
  });
  expect(child.error).toBeUndefined();
  expect(child.stdout + child.stderr).not.toContain(apiKey);
  return child;
}

it.each([200, 302, 403])("checks the mounted key with Google without following redirects (HTTP %i)", status => {
  const child = invoke(["auth", "check"], { FAKE_STATUS: String(status) });
  expect(child.status).toBe(status === 200 ? 0 : 1);
  expect(child.stdout).toBe("");
  expect(JSON.parse(readFileSync(join(workspace, "probe.json"), "utf8"))).toEqual({
    url: google + "/v1beta/models?pageSize=1", headers: { "x-goog-api-key": apiKey }, redirect: "error",
  });
  expect(readFileSync(join(auth, "auth.json"), "utf8")).toBe(JSON.stringify({ apiKey }));
});

const dockerGateway = {
  DEV_AGENT_AUTH_DIR: undefined,
  DEV_AGENT_AGY_REVIEW_TOKEN: "ci-agent-task-" + "A".repeat(43),
  DEV_AGENT_AGY_REVIEW_GATEWAY: "http://server:8787/proxy/gemini",
};

it.each(["Docker", "Docker gateway", "Substrate"])("reviews the same file on %s with isolated settings and a single stdin turn", backend => {
  const native = backend === "Substrate";
  const proxied = backend === "Docker gateway";
  const browser = native ? { CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE: "/run/ci-agent-browser-command/ready.json" }
    : { CI_AGENT_PLAYWRIGHT_SOCKET: "/tmp/fixture/browser.sock", BROWSER_TASK_ARTIFACT_DIR: "/tmp/fixture/task" };
  const child = invoke(["run", ...selection], {
    ...browser,
    BROWSER_ARTIFACT_ROOT: "/tmp/fixture", BROWSER_RECORDING_ENABLED: "1",
    SELENIUM_REMOTE_URL: "https://legacy.example.test", SELENIUM_PREVIEW_URL: "https://legacy.example.test/preview",
    ...(native ? supervisor : {
      ...(proxied && dockerGateway),
      CI_AGENT_INTEGRATION_KEYS: JSON.stringify(["VITE_API_URL", "GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY", "SELENIUM_PREVIEW_URL"]),
      VITE_API_URL: "https://preview.example.test", UNBOUND_TOKEN: "unrelated",
    }),
  });
  expect(child.status, child.stderr).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual({
    type: "result", subtype: "success", is_error: false,
    result: JSON.stringify({ comments: [{ path: "sum.js", line: 1, title: "Sum subtracts" }] }),
  });
  const { args, input, env } = JSON.parse(readFileSync(join(workspace, "invocation.json"), "utf8"));
  expect(args).toEqual([...flags, ...(native ? [] : ["--mode", "accept-edits"]),
    "--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json"]);
  expect(JSON.parse(input)).toEqual({ event: "user", message: { content: prompt } });
  expect(env.GEMINI_API_KEY).toBe(native ? placeholder : proxied ? dockerGateway.DEV_AGENT_AGY_REVIEW_TOKEN : apiKey);
  expect(env.GOOGLE_GEMINI_BASE_URL).toBe(native ? gateway : proxied ? dockerGateway.DEV_AGENT_AGY_REVIEW_GATEWAY : google);
  expect(env.SSL_CERT_FILE).toBe(native ? supervisor.SSL_CERT_FILE : undefined);
  expect(env.GIT_CONFIG_COUNT).toBe("1");
  expect(env).toMatchObject(browser);
  expect(env).not.toHaveProperty("BROWSER_ARTIFACT_ROOT");
  expect(env).not.toHaveProperty("BROWSER_RECORDING_ENABLED");
  expect(env).not.toHaveProperty("SELENIUM_REMOTE_URL");
  expect(env).not.toHaveProperty("SELENIUM_PREVIEW_URL");
  expect(env.VITE_API_URL).toBe(native ? undefined : "https://preview.example.test");
  expect(env).not.toHaveProperty("UNBOUND_TOKEN");
  expect(existsSync(env.HOME)).toBe(false);
  for (const key of ["AGY_ADC_AUTH", "GOOGLE_API_KEY", "HTTPS_PROXY", "DEV_AGENT_AUTH_DIR", "ANTHROPIC_AUTH_TOKEN"]) {
    expect(env).not.toHaveProperty(key);
  }
});

it("never switches a Docker review grant to the mounted key, a probe or a terminal", () => {
  expect(invoke(["run", ...selection], { ...dockerGateway, DEV_AGENT_AUTH_DIR: auth }).status).toBe(1);
  expect(invoke(["run", ...selection], { ...dockerGateway, DEV_AGENT_AGY_REVIEW_GATEWAY: google }).status).toBe(1);
  expect(invoke(["run", ...selection], { ...dockerGateway, DEV_AGENT_AGY_REVIEW_TOKEN: undefined }).status).toBe(1);
  expect(invoke(["auth", "check"], dockerGateway).status).toBe(1);
  expect(invoke(["session"], dockerGateway).status).toBe(1);
  expect(existsSync(join(workspace, "probe.json"))).toBe(false);
  expect(existsSync(join(workspace, "invocation.json"))).toBe(false);
});

it("starts the Docker terminal without print flags", () => {
  const child = invoke(["session", ...selection], {}, "input");
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout).toBe("Interactive session\n");
  expect(JSON.parse(readFileSync(join(workspace, "invocation.json"), "utf8"))).toMatchObject({
    args: flags, input: "input",
  });
});

it("requires the isolated native Session role with a placeholder and no mounted key", () => {
  const terminal = { ...supervisor, CI_AGENT_AGY_SESSION: "1" };
  const child = invoke(["session", ...selection], terminal, "input");
  expect(child.status, child.stderr).toBe(0);
  const invocation = JSON.parse(readFileSync(join(workspace, "invocation.json"), "utf8"));
  expect(invocation).toMatchObject({ args: flags, input: "input", env: {
    GEMINI_API_KEY: placeholder, GOOGLE_GEMINI_BASE_URL: gateway,
  } });
  expect(invocation.env).not.toHaveProperty("DEV_AGENT_AUTH_DIR");
  expect(existsSync(invocation.env.HOME)).toBe(false);
  expect(invoke(["session", ...selection], { ...terminal, DEV_AGENT_AUTH_DIR: auth }).status).toBe(1);
  expect(invoke(["session", ...selection], { ...terminal, ANTHROPIC_AUTH_TOKEN: "wrong" }).status).toBe(1);
});

it.each(["canceled", "malformed", "duplicate", "nonzero", "empty", "error", "leak", "oversize"])(
  "publishes no result when the CLI response is %s", scenario => {
    const child = invoke(["run"], {}, scenario);
    expect(child.status).toBe(1);
    expect(child.stdout).toBe("");
  },
);

it("rejects alternate providers, arbitrary options, and unsupported credentials before launching agy", () => {
  expect(invoke(["run", "--model", "gemini-api://elsewhere.example.test/models/gemini-test"]).status).toBe(1);
  expect(invoke(["run", "--dangerously-skip-permissions"]).status).toBe(1);
  expect(invoke(["auth", "login"]).status).toBe(1);
  expect(invoke(["session"], supervisor).status).toBe(1);
  expect(invoke(["run"], { ...supervisor, ANTHROPIC_AUTH_TOKEN: "other" }).status).toBe(1);
  expect(invoke(["run"], { ...supervisor, ANTHROPIC_BASE_URL: "http://gateway.example.test" }).status).toBe(1);
  writeFileSync(join(auth, "auth.json"), JSON.stringify({ apiKey: "" }));
  expect(invoke(["run"]).status).toBe(1);
  expect(existsSync(join(workspace, "invocation.json"))).toBe(false);
});
