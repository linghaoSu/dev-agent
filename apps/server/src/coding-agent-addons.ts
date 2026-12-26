import { isCodingAgentAddon, type AgentName, type CodingAgentAddonId } from "@ci-agent/shared";
import { z } from "zod";

import type { AppConfig } from "./config.ts";
import { AGENT_NAMES } from "./default-agent.ts";

const pinnedImage = z.string().regex(/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/);
const addon = z.object({
  id: z.custom<CodingAgentAddonId>(isCodingAgentAddon),
  displayName: z.string().trim().min(1).max(64),
  image: pinnedImage,
  substrateAnthropicImage: pinnedImage.optional(),
  substrateGeminiImage: pinnedImage.optional(),
  login: z.array(z.enum(["apikey", "json", "interactive"])).min(1).max(3),
}).strict().refine(entry => entry.id === "addon-agy"
  ? !entry.substrateAnthropicImage && entry.login.length === 1 && entry.login[0] === "apikey"
  : !entry.substrateGeminiImage);

export type CodingAgentAddon = z.infer<typeof addon>;

export function parseCodingAgentAddons(raw: string | undefined): CodingAgentAddon[] {
  if (!raw?.trim()) return [];
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error("CODING_AGENT_ADDONS must be a JSON array");
  }
  const parsed = z.array(addon).safeParse(input);
  if (!parsed.success) {
    throw new Error("Invalid CODING_AGENT_ADDONS field at " + parsed.error.issues[0]?.path.join("."));
  }
  if (new Set(parsed.data.map(entry => entry.id)).size !== parsed.data.length) {
    throw new Error("Duplicate CODING_AGENT_ADDONS id");
  }
  return parsed.data;
}

export function configuredAgents(config: Pick<AppConfig, "codingAgentAddons">): AgentName[] {
  return [...AGENT_NAMES, ...(config.codingAgentAddons ?? []).map(entry => entry.id)];
}

export function codingAgentAddon(config: Pick<AppConfig, "codingAgentAddons">, id: AgentName) {
  return config.codingAgentAddons?.find(entry => entry.id === id);
}

export function substrateAddonGateway(entry: CodingAgentAddon | undefined) {
  if (entry?.substrateGeminiImage) return { gateway: "gemini-apikey" as const, image: entry.substrateGeminiImage };
  if (entry?.substrateAnthropicImage) return { gateway: "claude-apikey" as const, image: entry.substrateAnthropicImage };
}
