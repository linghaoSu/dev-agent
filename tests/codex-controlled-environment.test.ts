import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCodexControlledEnvironment, validateCodexControlledEnvironment, codexControlledEnvironmentFile, codexControlledTaskChildEnvironment,
  codexControlledTransportEnvironment, validateCodexControlledTransportEnvironment } from "../docker/codex-controlled-environment.mjs";

const scope = { bindingHash: "a".repeat(64), home: "/private/execution/home" };

describe("controlled task environment", () => {
  it("preserves actor attribution, task proxy and private artifact access", () => {
    const source = { GITLAB_TOKEN: "synthetic-actor", GITLAB_FE_PR_TOKEN: "synthetic-actor", GIT_AUTHOR_NAME: "task actor",
      HTTPS_PROXY: "http://localhost:3128", AGENT_CAPABILITIES_FILE: "/private/artifacts/agent-capabilities.json" };
    const value = createCodexControlledEnvironment(source, scope);
    expect(value.env).toMatchObject(source);
    expect(value.env).toMatchObject({ HOME: scope.home, CODEX_HOME: `${scope.home}/.codex`, CI_AGENT_RUNNER_AGENT: "codex" });
    expect(source).not.toHaveProperty("HOME");
  });
  it("replaces old credential mounts and does not expose other agent directories", () => {
    const value = createCodexControlledEnvironment({ CODEX_HOME: "/shared/codex", CLAUDE_CONFIG_DIR: "/shared/claude",
      OPENCODE_CONFIG_DIR: "/shared/opencode", CURSOR_CONFIG_DIR: "/shared/cursor" }, scope);
    expect(value.env).toEqual({ HOME: scope.home, CODEX_HOME: `${scope.home}/.codex`, CI_AGENT_RUNNER_AGENT: "codex" });
  });
  it.each(["PATH", "HOME", "NODE_OPTIONS", "LD_PRELOAD", "SHELL", "TMPDIR"])("rejects %s injection without reflecting the value", key => {
    expect(() => createCodexControlledEnvironment({ [key]: "synthetic-secret-value" }, scope)).toThrow("invalid_controlled_task_environment");
  });
  it("rejects cross-task, forged credential-home and extra-field capsules", () => {
    const capsule = createCodexControlledEnvironment({}, scope);
    expect(() => validateCodexControlledEnvironment(capsule, { ...scope, bindingHash: "b".repeat(64) })).toThrow();
    expect(() => validateCodexControlledEnvironment({ ...capsule, env: { ...capsule.env, CODEX_HOME: "/shared" } }, scope)).toThrow();
    expect(() => validateCodexControlledEnvironment({ ...capsule, shell: "sh" }, scope)).toThrow();
  });
  it("seals exact deterministic private bytes, including token changes", () => {
    const one = codexControlledEnvironmentFile(createCodexControlledEnvironment({ GITLAB_TOKEN: "synthetic-one", GLAB_NO_PROMPT: "true" }, scope));
    const same = codexControlledEnvironmentFile(createCodexControlledEnvironment({ GLAB_NO_PROMPT: "true", GITLAB_TOKEN: "synthetic-one" }, scope));
    const two = codexControlledEnvironmentFile(createCodexControlledEnvironment({ GITLAB_TOKEN: "synthetic-two", GLAB_NO_PROMPT: "true" }, scope));
    expect(one).toEqual(same);
    expect(one.path).toBe("bridge/task-env.json");
    expect(one.sha256).toBe(createHash("sha256").update(one.content).digest("hex"));
    expect(two.sha256).not.toBe(one.sha256);
    expect(validateCodexControlledEnvironment(JSON.parse(one.content), scope).GITLAB_TOKEN).toBe("synthetic-one");
  });
  it("rejects NUL and unbounded environment values", () => {
    expect(() => createCodexControlledEnvironment({ GITLAB_TOKEN: "synthetic\0token" }, scope)).toThrow();
    expect(() => createCodexControlledEnvironment({ GITLAB_TOKEN: "x".repeat(65 * 1024) }, scope)).toThrow();
  });
  it("uses only the sealed execution's loopback SOCKS broker", () => {
    const capsule = createCodexControlledEnvironment({ CI_AGENT_AX_SOCKS_PROXY_FILE: "/private/execution/network/socks-proxy-url",
      GITLAB_TOKEN: "synthetic-actor", NO_PROXY: ".svc,gitlab.example.test" }, scope);
    const broker = Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"].map(key => [key, "http://127.0.0.1:3129"]));
    const child = codexControlledTaskChildEnvironment(capsule, scope, { ...broker, GITLAB_TOKEN: "wrong-parent-token", NODE_OPTIONS: "injected" });
    expect(child.HTTP_PROXY).toBe("http://127.0.0.1:3129");
    expect(child.NO_PROXY).toBe(".svc,gitlab.example.test");
    expect(child.GITLAB_TOKEN).toBe("synthetic-actor");
    expect(child).not.toHaveProperty("CI_AGENT_AX_SOCKS_PROXY_FILE");
    expect(child).not.toHaveProperty("NODE_OPTIONS");
    expect(() => codexControlledTaskChildEnvironment(capsule, scope, { ...broker, HTTP_PROXY: "http://remote.example:3129" })).toThrow();
    expect(() => codexControlledTaskChildEnvironment(capsule, scope, { ...broker, https_proxy: "http://127.0.0.1:3130" })).toThrow();
    expect(() => createCodexControlledEnvironment({ CI_AGENT_AX_SOCKS_PROXY_FILE: "/other/execution/network/socks-proxy-url" }, scope)).toThrow();
  });
  it("does not inherit a broker or secrets for ordinary HTTP proxy tasks", () => {
    const capsule = createCodexControlledEnvironment({ HTTPS_PROXY: "http://proxy.example:3128" }, scope);
    expect(codexControlledTaskChildEnvironment(capsule, scope, { HTTPS_PROXY: "http://parent:3130", GITLAB_TOKEN: "parent-secret" }))
      .toEqual(capsule.env);
  });
  it("passes only the fixed SOCKS transport descriptor to the execution wrapper", () => {
    const capsule = createCodexControlledEnvironment({ CI_AGENT_AX_SOCKS_PROXY_FILE: "/private/execution/network/socks-proxy-url",
      NO_PROXY: ".svc", GITLAB_HOST: "gitlab.example.test", GITLAB_TOKEN: "synthetic-actor" }, scope);
    const transport = codexControlledTransportEnvironment(capsule, scope)!;
    expect(transport).toEqual({ GITLAB_HOST: "gitlab.example.test", NO_PROXY: ".svc" });
    expect(() => validateCodexControlledTransportEnvironment(transport, capsule, scope)).not.toThrow();
    expect(() => validateCodexControlledTransportEnvironment({ ...transport, GITLAB_TOKEN: "wrong-token" }, capsule, scope)).toThrow();
    expect(() => validateCodexControlledTransportEnvironment({ ...transport, CI_AGENT_AX_SOCKS_PROXY_FILE: capsule.env.CI_AGENT_AX_SOCKS_PROXY_FILE }, capsule, scope)).toThrow();
    expect(() => validateCodexControlledTransportEnvironment({ ...transport, NO_PROXY: "changed" }, capsule, scope)).toThrow();
    const withoutBroker = createCodexControlledEnvironment({}, scope);
    expect(() => validateCodexControlledTransportEnvironment(undefined, withoutBroker, scope)).not.toThrow();
    expect(() => validateCodexControlledTransportEnvironment({}, withoutBroker, scope)).not.toThrow();
    expect(() => validateCodexControlledTransportEnvironment({ GITLAB_TOKEN: "unexpected" }, withoutBroker, scope)).toThrow();
  });
});
