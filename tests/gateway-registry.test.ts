import { describe, expect, it } from "vitest";

import { CustomProviderError } from "../apps/server/src/custom-provider.ts";
import {
  GATEWAY_PROFILES,
  assertGatewayMethod,
  customProviderConnection,
  gatewayProfileFor,
} from "../apps/server/src/gateway-registry.ts";

describe("gateway registry", () => {
  it("maps custom methods onto named profiles", () => {
    expect(gatewayProfileFor("anthropic_messages")).toBe("claude_compatible");
    expect(gatewayProfileFor("openai_chat")).toBe("openai_compatible");
    expect(gatewayProfileFor("openai_responses")).toBe("openai_compatible");
    expect(gatewayProfileFor("copilot")).toBe("copilot");
    expect(gatewayProfileFor("apikey")).toBe("native");
  });

  it("keeps Claude-compatible on Anthropic Messages only", () => {
    expect(GATEWAY_PROFILES.claude_compatible.methods).toEqual(["anthropic_messages"]);
    expect(() => assertGatewayMethod("claude_compatible", "openai_chat")).toThrow(CustomProviderError);
    expect(() => assertGatewayMethod("claude_compatible", "openai_responses")).toThrow(CustomProviderError);
    expect(() => assertGatewayMethod("claude_compatible", "anthropic_messages")).not.toThrow();
  });

  it("keeps OpenAI-compatible off Anthropic Messages", () => {
    expect(GATEWAY_PROFILES.openai_compatible.methods).toEqual(["openai_responses", "openai_chat"]);
    expect(() => assertGatewayMethod("openai_compatible", "anthropic_messages")).toThrow(CustomProviderError);
    expect(() => assertGatewayMethod("openai_compatible", "openai_chat")).not.toThrow();
  });

  it("throws CustomProviderError 400 rather than a plain Error", () => {
    try {
      assertGatewayMethod("claude_compatible", "openai_chat");
      throw new Error("expected assertGatewayMethod to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(CustomProviderError);
      expect(error).toMatchObject({ statusCode: 400, message: "该协议不属于所选网关" });
    }
  });

  it("stamps a custom connection DTO without a model field", () => {
    expect(customProviderConnection("anthropic_messages")).toEqual({
      provider: "custom",
      method: "anthropic_messages",
      profile: "claude_compatible",
    });
    expect(customProviderConnection("openai_responses")).toEqual({
      provider: "custom",
      method: "openai_responses",
      profile: "openai_compatible",
    });
  });
});
