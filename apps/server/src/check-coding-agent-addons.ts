import { readFileSync } from "node:fs";
import { ADDON_OPERATIONS } from "@ci-agent/shared";
import { AddonConfigError, addonCapabilities, addonCredentialIssue, parseCodingAgentAddons } from "./coding-agent-addons.ts";

function example(login: string | undefined, substrate: boolean) {
  if (login !== "interactive" && login !== "apikey") throw new AddonConfigError("Choose interactive or apikey.");
  const agy = login === "apikey";
  const name = agy ? "agy" : "ink";
  const { ADDON_DOCKER_IMAGE, ADDON_SUBSTRATE_IMAGE, ADDON_SERVICE_ID } = process.env;
  const entries = parseCodingAgentAddons(JSON.stringify([{
    id: "addon-" + name, displayName: agy ? "AGY" : "Ink", serviceId: ADDON_SERVICE_ID ?? (agy ? "gemini" : "ink-example"),
    image: ADDON_DOCKER_IMAGE ?? `registry.example.invalid/${name}@sha256:${"a".repeat(64)}`,
    operations: ["review"], login: [login],
    ...(substrate ? { [agy ? "substrateGeminiImage" : "substrateAnthropicImage"]:
      ADDON_SUBSTRATE_IMAGE ?? `registry.example.invalid/${name}-review@sha256:${"b".repeat(64)}` } : {}),
  }]));
  if (!ADDON_DOCKER_IMAGE || (substrate && !ADDON_SUBSTRATE_IMAGE)) {
    console.error("Example contains placeholder images. Do not deploy until you supply approved, signed image digests.");
  }
  console.log(JSON.stringify(entries));
}

function checkRegistry(baseline?: string) {
  const entries = parseCodingAgentAddons(process.env.CODING_AGENT_ADDONS, process.env.DEFAULT_AGENT?.trim());
  if (baseline !== undefined) {
    if (!baseline.trim()) throw new AddonConfigError("Expected the previous registry on stdin.");
    const previous = parseCodingAgentAddons(baseline);
    for (const [index, entry] of previous.entries()) {
      for (const login of entry.login) {
        const issue = addonCredentialIssue({ codingAgentAddons: entries }, {
          agent: entry.id, addonServiceId: entry.serviceId, method: login === "apikey" ? "apikey" : "oauth", addonLoginMethod: login,
        });
        if (issue) throw new AddonConfigError(`Previous registry[${index}]: ${issue}. Review service identity and bindings before upgrading.`);
      }
    }
  }
  console.log("CODING_AGENT_ADDONS valid entries: " + entries.length);
  for (const [index, entry] of entries.entries()) {
    const scope = entry.serviceId ? "explicit service ID" : "legacy ID only";
    const { docker, substrate } = addonCapabilities(entry, true);
    const backend = substrate.length ? "Docker and Substrate review" : "Docker only";
    console.log("[" + index + "] " + backend + ", " + scope);
    console.log(`  Docker: ${docker.join(", ")} | Substrate (requires native route): ${substrate.join(", ") || "none"} | login: ${entry.login.join(", ")}`);
    const unsupported = (operations: readonly string[]) => ADDON_OPERATIONS.filter(op => !operations.includes(op)).join(", ") || "none";
    console.log(`  Unsupported on Docker: ${unsupported(docker)} | Substrate: ${unsupported(substrate)}`);
    if (entry.substrateGeminiSession) console.log("  AGY terminal declared for one primary project (requires native Sessions)");
  }
}

try {
  const args = process.argv.slice(2);
  if (!args.length) checkRegistry();
  else if (args.length === 1 && args[0] === "--previous-stdin") checkRegistry(readFileSync(0, "utf8"));
  else if (args.length === 1 && args[0] === "--upstreams") {
    const { checkAddonUpstreams } = await import("./runtime/substrate/check-addon-upstreams.ts");
    console.log(await checkAddonUpstreams(process.env));
  } else if (args[0] === "--example" && (args.length === 2 || (args.length === 3 && args[2] === "--substrate"))) {
    example(args[1], args[2] === "--substrate");
  } else throw new AddonConfigError("Usage: check-coding-agent-addons.ts [--previous-stdin | --example interactive|apikey [--substrate] | --upstreams]");
} catch (error) {
  console.error(error instanceof AddonConfigError ? error.message : "Could not validate CODING_AGENT_ADDONS");
  process.exitCode = 1;
}
