import { AddonConfigError, REVIEW_API_KEY_ORIGINS, substrateAddonGateway } from "../../coding-agent-addons.ts";
import { loadConfig } from "../../config.ts";
import { createModelUpstream, type ModelUpstream } from "../../outbound-http.ts";
import { readSubstrateDeploymentConfig, reviewEgressSettings } from "./review-config.ts";
import { substrateActorKeySet } from "./review-intake.ts";

async function probe(upstream: ModelUpstream, gateway: keyof typeof REVIEW_API_KEY_ORIGINS) {
  const origin = REVIEW_API_KEY_ORIGINS[gateway];
  try {
    // The same Server dispatcher as the model gateway, without an Actor, model operation or account.
    const response = await upstream.fetch(origin + "/", {
      method: "HEAD", credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    const ok = response.ok || [401, 404, 405].includes(response.status);
    return { ok, line: `${origin} — ${ok ? "HTTPS reached" : "check egress restrictions or routing"} (HTTP ${response.status})` };
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
    const stage = code === "ENOTFOUND" || code === "EAI_AGAIN" ? "DNS resolution"
      : typeof code === "string" && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code) ? "TLS certificate and CA trust"
      : "gateway egress, proxy and TLS connectivity";
    return { ok: false, line: `${origin} — check ${stage}` };
  }
}

export async function checkAddonUpstreams(env: NodeJS.ProcessEnv) {
  let stage = "Server configuration";
  try {
    const config = loadConfig(env);
    const gateways = new Set<keyof typeof REVIEW_API_KEY_ORIGINS>();
    for (const entry of config.codingAgentAddons ?? []) {
      const target = substrateAddonGateway(entry);
      if (target) gateways.add(target.gateway);
    }
    if (!gateways.size) return "No addon review gateways enabled. No requests made.";
    stage = "native review configuration and issuer";
    if (!config.substrateActorCleanupConfigFile || !config.substrateActorJwtIssuer) throw new Error();
    substrateActorKeySet(config.substrateActorJwtIssuer);
    const { review, additionalReviews } = await readSubstrateDeploymentConfig(config.substrateActorCleanupConfigFile);
    if (review?.model.provider !== "codex-native-oauth") throw new Error();
    stage = "review destinations and SUBSTRATE_EGRESS_ALLOWED_HOSTS";
    const upstreamHosts = new Set(Object.values(REVIEW_API_KEY_ORIGINS).map(origin => new URL(origin).hostname));
    for (const route of [review, ...(additionalReviews ?? [])]) {
      const { rules } = reviewEgressSettings(route, config.gitlabUrl, undefined, config.substrateEgressAllowedHosts);
      for (const rule of rules) {
        const destination = rule.https ?? rule.http ?? rule.tlsPassthrough;
        if (destination?.hostnames.some(host => upstreamHosts.has(host.toLowerCase().replace(/\.$/, "")))) {
          throw new AddonConfigError("Review rules allow direct Actor access to a model upstream. Remove that destination before probing.");
        }
      }
    }
    stage = "Server certificate verification and model proxy settings";
    if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw new Error();
    const upstream = await createModelUpstream(config);
    const results = await Promise.all([...gateways].map(gateway => probe(upstream, gateway)));
    const lines = [`Server gateway via ${config.serverEgressProxy ? "configured proxy" : "direct HTTPS"}. No model or account verification.`,
      ...results.map(result => result.line)].join("\n");
    if (!results.every(result => result.ok)) throw new AddonConfigError(lines);
    return lines;
  } catch (error) {
    if (error instanceof AddonConfigError) throw error;
    throw new AddonConfigError(`Addon upstream preflight failed. Check ${stage}.`);
  }
}
