import { AddonConfigError, addonCapabilities, parseCodingAgentAddons } from "./coding-agent-addons.ts";

try {
  const entries = parseCodingAgentAddons(process.env.CODING_AGENT_ADDONS, process.env.DEFAULT_AGENT?.trim());
  console.log("CODING_AGENT_ADDONS valid entries: " + entries.length);
  for (const [index, entry] of entries.entries()) {
    const scope = entry.serviceId ? "explicit service ID" : "legacy ID only";
    const { docker, substrate } = addonCapabilities(entry, true);
    const backend = substrate.length ? "Docker and Substrate review" : "Docker only";
    console.log("[" + index + "] " + backend + ", " + scope);
    console.log(`  Docker: ${docker.join(", ")} | Substrate (requires native route): ${substrate.join(", ") || "none"} | login: ${entry.login.join(", ")}`);
  }
} catch (error) {
  console.error(error instanceof AddonConfigError ? error.message : "Could not validate CODING_AGENT_ADDONS");
  process.exitCode = 1;
}
