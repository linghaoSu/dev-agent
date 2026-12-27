import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import type { ConsoleAddon, ProjectConnectConfig, ProjectConnectPreviewItem } from "../apps/web/src/api.ts";
import { addonLoginMethods, CodingAgentAddons } from "../apps/web/src/coding-agent-addons.ts";
import { CredentialDialog, credentialDialogInitialState } from "../apps/web/src/components/credentials/MyCredentialsSection.tsx";
import { CredentialBindingsSection } from "../apps/web/src/components/CredentialBindingsSection.tsx";
import { accessRequest, addonReview, connectionIssue, deploymentChanged, projectHandoff, projectReference,
  repairLocations, siteCheck } from "../apps/web/src/components/onboarding/checks.ts";
import { ConnectionChecks } from "../apps/web/src/components/onboarding/ConnectionChecks.tsx";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

const config: ProjectConnectConfig = {
  gitlabUrl: "https://gitlab.example/gitlab", publicBaseUrl: "https://console.example/path",
  webhookUrl: "https://console.example/path/gitlab/webhook", sslVerification: true, botUsername: "demo-bot",
  reviewTrigger: "reviewer", requiredEvents: ["merge_requests_events", "note_events"], oauthEnabled: true,
};
const connected: ProjectConnectPreviewItem = {
  id: 71, pathWithNamespace: "demo/ui", webUrl: "https://gitlab.example/gitlab/demo/ui",
  status: "configured", missing: [], botAccessLevel: 30,
};
const addon: ConsoleAddon = {
  id: "addon-ink", displayName: "Ink", login: ["interactive"],
  capabilities: { docker: ["review", "implementation", "session"], substrate: ["review"] },
};

describe("connection and credential checks", () => {
  it("checks the public origin without claiming to have verified the OAuth registration", () => {
    expect(siteCheck(config, "https://console.example")).toEqual({
      callback: "https://console.example/api/auth/gitlab/callback", originDiffers: false,
    });
    expect(siteCheck(config, "http://console.example")?.originDiffers).toBe(true);
    expect(siteCheck(undefined, "https://console.example")).toBeUndefined();
    const html = renderToStaticMarkup(createElement(ConnectionChecks, { config, connection: connected }));
    expect(html).toContain("https://console.example/api/auth/gitlab/callback");
    expect(html).toContain(config.webhookUrl);
    expect(html).toContain("最近事件");
    expect(html).not.toContain("投递成功");
  });

  it("does not confuse denied or unavailable reads with missing bot membership or events", () => {
    const unconfirmed = { ...connected, status: "unknown" as const, botAccessLevel: 0 };
    expect(connectionIssue({ ...unconfirmed, code: "insufficient_permission" })).toBe("permission");
    expect(connectionIssue(null, "bot_token_insufficient_scope")).toBe("identity");
    expect(connectionIssue(unconfirmed)).toBe("unconfirmed");
    expect(connectionIssue({ ...connected, status: "partial", missing: ["bot_access"] })).toBe("bot");
    expect(connectionIssue({ ...connected, status: "partial", missing: ["note_event"] })).toBe("webhook");
    expect(connectionIssue(connected)).toBeUndefined();
  });

  it("links only to the inspected project's real GitLab scope and keeps deployment details out of handoffs", () => {
    const locations = repairLocations(config, connected);
    expect(locations).toEqual({
      oauth: config.gitlabUrl + "/-/user_settings/applications",
      members: connected.webUrl + "/-/project_members", hooks: connected.webUrl + "/-/hooks",
    });
    for (const webUrl of ["https://other.example/demo/ui", config.gitlabUrl + "/demo/old",
      "https://private@gitlab.example/gitlab/demo/ui"]) {
      expect(repairLocations(config, { ...connected, webUrl })?.members).toBeUndefined();
    }
    expect(repairLocations(config, { ...connected, status: "unknown" })?.hooks).toBeUndefined();
    expect(repairLocations({ ...config, gitlabUrl: "javascript:alert(1)" }, connected)).toBeUndefined();
    expect(projectHandoff(71, "bot", "zh-CN")).toBe("项目 #71 · 请维护者核对机器人的 Developer 权限。 /profile/71/connection");
    expect(projectHandoff(72, "credential", "en")).toBe("Project #72 · Ask the credential owner to check the effective binding and verification. /profile/72/connection");
    expect(deploymentChanged(config, { ...config, reviewTrigger: "assignee" })).toBe(false);
    expect(deploymentChanged(config, { ...config, webhookUrl: "https://new.example/gitlab/webhook" })).toBe(true);
  });

  it("uses only one selected repository and the specific missing access in each request", () => {
    const target = projectReference(connected.webUrl + "?account=someone#private", config.gitlabUrl);
    expect(target).toBe("demo/ui");
    expect(accessRequest(target!, "connect", "zh-CN")).toBe("请由 Maintainer 核对并接入项目 demo/ui。");
    expect(accessRequest(projectReference("72")!, "binding", "en")).toBe("Please grant Developer access to bind a credential to #72.");
    expect(accessRequest("demo/ui", "bot", "zh-CN")).toBe("请授予审查机器人项目 demo/ui 的 Developer 权限。");
    for (const input of ["demo/*", "group", "a/../b", "https://other.example/demo/ui", "https://a@people.example/demo/ui"]) {
      expect(projectReference(input, config.gitlabUrl)).toBeUndefined();
    }
  });

  it("distinguishes a supported review, an unsupported operation and missing routing evidence", () => {
    expect(addonReview("codex", [addon], "docker", "en")).toBeUndefined();
    expect(addonReview(addon.id, [addon], "docker", "en")).toEqual({
      ready: true, note: "Docker supports assigned first reviews and /review.",
    });
    expect(addonReview(addon.id, [addon], "substrate", "zh-CN")?.note).toContain("未开启实施、会话");
    expect(addonReview(addon.id, [addon], undefined, "zh-CN")).toMatchObject({ ready: false, note: expect.stringContaining("暂无法确认") });
    const unsupported: ConsoleAddon = { ...addon, capabilities: { docker: ["review"], substrate: [] } };
    expect(addonReview(addon.id, [unsupported], "substrate", "zh-CN")).toMatchObject({
      ready: false, note: expect.stringContaining("Substrate 未为 Ink 开启审查"),
    });
  });

  it("shows guidance without collecting material if login methods are absent or unrecognized", () => {
    expect(addonLoginMethods(addon)).toEqual(["interactive"]);
    expect(addonLoginMethods()).toEqual([]);
    for (const login of [[], ["new-login-protocol"], undefined]) {
      const html = renderToStaticMarkup(createElement(CodingAgentAddons.Provider, {
        value: [{ ...addon, login }],
        children: createElement(CredentialDialog, {
          existingLabels: [], state: { ...credentialDialogInitialState(), agent: addon.id },
          onChange() {}, onClose() {}, onSubmit() {},
        }),
      }));
      expect(html).toContain("未声明受支持的登录方式");
      expect(html).not.toMatch(/type="password"|<textarea|保存并登录/);
    }
  });

  it("keeps existing bindings visible after removal without accepting a new binding for that Agent", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "71" }, targetLabel: "demo/ui", heading: "凭证", currentUserId: 42,
      initialBindings: [{
        id: "existing", credentialId: "owned", runnerAgent: addon.id, label: "Stored Ink", method: "apikey",
        primary: true, ownerGitlabUserId: 42, ownerUsername: "operator", boundAt: "2026-12-01T00:00:00Z",
      }],
    }));
    expect(html).toContain("Stored Ink");
    expect(html).toContain("此 Agent 未安装");
    expect(html).toMatch(/<select[^>]*data-testid="runner-credential-addon-ink"[^>]*disabled/);
  });
});
