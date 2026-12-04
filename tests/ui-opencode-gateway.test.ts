import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import { credentialDialogInitialState, withDialogKind, CredentialDialog } from "../apps/web/src/components/credentials/MyCredentialsSection.tsx";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

describe("opencode multi-model + bridged gateway UI (manual verification render)", () => {
  it("renders the bridged protocol option and the opencode models editor with configured models", () => {
    let state = withDialogKind({ ...credentialDialogInitialState(), agent: "opencode" }, "custom");
    state = {
      ...state,
      providerProtocol: "openai_chat_as_anthropic",
      baseUrl: "https://gw.example/v1",
      value: "sk-test",
      models: [{ id: "gpt-4o", name: "GPT-4o" }],
    };
    const html = renderToStaticMarkup(createElement(CredentialDialog, {
      existingLabels: [],
      state,
      onChange() {},
      onClose() {},
      onSubmit() {},
    }));
    expect(html).toContain("桥接为 Claude 兼容");
    expect(html).toContain("cred-opencode-models");
    expect(html).toContain("gpt-4o");
    expect(html).toContain("GPT-4o");
  });

  it("hides the models editor for openai_responses (codex-only, no opencode target)", () => {
    let state = withDialogKind({ ...credentialDialogInitialState(), agent: "codex" }, "custom");
    state = { ...state, providerProtocol: "openai_responses" };
    const html = renderToStaticMarkup(createElement(CredentialDialog, {
      existingLabels: [],
      state,
      onChange() {},
      onClose() {},
      onSubmit() {},
    }));
    expect(html).not.toContain("cred-opencode-models");
  });

  it("clears a stale providerCatalog when switching away from and back to the custom-provider kind", () => {
    // A model suggestion list fetched for one endpoint must not survive into a
    // dialog session that has moved on to a different credential kind — and
    // must not resurface if the user comes back to "custom" afterwards.
    const withCatalog = {
      ...withDialogKind(credentialDialogInitialState(), "custom"),
      providerCatalog: [{ id: "gpt-4o" }],
    };
    const switchedAway = withDialogKind(withCatalog, "apikey");
    expect(switchedAway.providerCatalog).toBeUndefined();
    const switchedBack = withDialogKind({ ...switchedAway, providerCatalog: [{ id: "gpt-4o" }] }, "custom");
    expect(switchedBack.providerCatalog).toBeUndefined();
  });

  it("also clears already-added models (not just the suggestion catalog) when switching credential kind", () => {
    // A model the user actively ADDED from endpoint A's suggestions is a
    // stronger commitment than the suggestion list itself — it must not
    // silently carry over into a dialog session that has moved to a
    // different kind (and would otherwise get submitted against endpoint B).
    const withModels = {
      ...withDialogKind(credentialDialogInitialState(), "custom"),
      models: [{ id: "gpt-4o", name: "GPT-4o" }],
    };
    const switchedAway = withDialogKind(withModels, "apikey");
    expect(switchedAway.models).toEqual([]);
    const switchedBack = withDialogKind({ ...switchedAway, models: [{ id: "gpt-4o" }] }, "custom");
    expect(switchedBack.models).toEqual([]);
  });
});
