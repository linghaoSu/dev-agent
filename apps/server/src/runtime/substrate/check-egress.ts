import { pathToFileURL } from "node:url";
import { loadConfig } from "../../config.ts";
import { createModelUpstream } from "../../outbound-http.ts";
import { readSubstrateDeploymentConfig, reviewEgressSettings, type SubstrateReviewOptions } from "./review-config.ts";
import { substrateActorKeySet } from "./review-intake.ts";

// Use the same routes as the dispatcher. Never print the policy or its credential references.
function gatewayTargets(routes: SubstrateReviewOptions[], config: ReturnType<typeof loadConfig>) {
  const targets = new Set<string>();
  for (const route of routes) {
    const { rules } = reviewEgressSettings(route, config.gitlabUrl, undefined, config.substrateEgressAllowedHosts);
    const preview = route.playwright && new URL(route.playwright.previewOrigin);
    if (preview?.protocol === "http:") targets.add(`Browser -> ${preview.origin} (Actor loopback)`);
    for (const rule of rules) {
      const destination = rule.https ?? rule.http ?? rule.tlsPassthrough!;
      const header = rule.https?.effects?.replaceHeaders[0];
      const mode = header?.actorJwt ? "HTTPS + Actor JWT" : header?.credentialUri ? "HTTPS + credential"
        : rule.tlsPassthrough ? "TLS passthrough" : "HTTP";
      for (const host of destination.hostnames) {
        const port = destination.ports?.numbers?.join(",") ?? "*";
        const browser = preview?.protocol === "https:" && preview.hostname === host && (preview.port || "443") === port;
        targets.add(`${browser ? "Browser via review gateway" : "Review gateway"} -> ${host}:${port} (${mode})`);
      }
    }
  }
  return targets;
}

export async function checkReviewEgress(env: NodeJS.ProcessEnv, check: "targets" | "issuer" | "callback" | { reviewOrigin: string }) {
  let stage = "Server environment and Substrate configuration";
  try {
    const config = loadConfig(env);
    const file = config.substrateActorCleanupConfigFile;
    if (!file) throw new Error();
    const { cleanup, review, additionalReviews } = await readSubstrateDeploymentConfig(file);
    const control = `Server -> Control  ${cleanup.address} (TLS gRPC${cleanup.authority ? ", SNI " + cleanup.authority : ""})`;
    if (!review && check === "targets") return control + "\nNo review routes configured.";
    stage = "review configuration and SUBSTRATE_ACTOR_JWT_ISSUER";
    const issuer = config.substrateActorJwtIssuer;
    if (!review || !issuer) throw new Error();
    const keys = substrateActorKeySet(issuer);
    const proxy = config.serverEgressProxy;
    stage = "review origins, credential references and SUBSTRATE_EGRESS_ALLOWED_HOSTS";
    const routes = [review, ...(additionalReviews ?? [])];
    const targets = gatewayTargets(routes, config);
    if (typeof check === "object") {
      const proposed = gatewayTargets(routes.map(route => ({ ...route, reviewOrigin: check.reviewOrigin })), config);
      const current = new URL(review.reviewOrigin).origin;
      const next = new URL(check.reviewOrigin).origin;
      if (current === next) return "Review callback unchanged.";
      return [
        "Offline preview only. No configuration or permissions changed.",
        `- Web ingress  ${current}/internal/substrate/`,
        `+ Web ingress  ${next}/internal/substrate/`,
        ...[...targets].filter(target => !proposed.has(target)).map(target => "- " + target),
        ...[...proposed].filter(target => !targets.has(target)).map(target => "+ " + target),
        "Recheck gateway DNS, TLS, source IP and signed callbacks. Remove obsolete allowlist entries.",
      ].join("\n");
    }
    if (check === "targets") return [
      control,
      `Server -> issuer  ${issuer}/openid/v1/jwks`,
      `Server -> model upstream  ${proxy ? proxy.url : "direct"}`,
      ...targets,
    ].join("\n");
    if (check === "callback") {
      stage = "callback gateway port, TLS certificate and connectivity";
      const response = await fetch(new URL("/internal/substrate/run/input", review.reviewOrigin), {
        credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(5_000),
      }).catch((error: unknown) => {
        const cause = error instanceof Error ? error.cause : undefined;
        if (cause && typeof cause === "object" && "code" in cause && (cause.code === "ENOTFOUND" || cause.code === "EAI_AGAIN")) {
          stage = "DNS resolution for the callback host";
        }
        throw error;
      });
      await response.body?.cancel();
      if (response.status === 401 && !response.headers.get("content-type")?.toLowerCase().includes("text/html")) {
        return "Anonymous callback rejected (HTTP 401). Verify signed Actor callbacks from the gateway separately.";
      }
      const hint = response.status === 404 ? "the /internal/substrate/ route and enabled review configuration"
        : response.status === 403 ? "callback ingress permissions"
        : "callback ingress routing and login redirects";
      stage = `${hint} (HTTP ${response.status})`;
      throw new Error();
    }
    stage = "model proxy configuration and authentication file";
    await createModelUpstream(config);
    stage = "issuer HTTPS and /openid/v1/jwks";
    await keys.reload();
    if (!keys.jwks()?.keys.length) throw new Error();
    return "Review rules and model proxy configuration parsed. Issuer JWKS reachable and non-empty. Verify Actor callbacks separately.";
  } catch {
    throw new Error(`Substrate egress check failed. Check ${stage}.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const check = !args.length ? "issuer"
      : args.length === 1 && args[0] === "--targets" ? "targets"
      : args.length === 1 && args[0] === "--callback" ? "callback"
      : args.length === 2 && args[0] === "--review-origin" ? { reviewOrigin: args[1]! } : undefined;
    if (!check) throw new Error("Usage: check-egress.ts [--targets | --callback | --review-origin HTTPS_ORIGIN]");
    console.log(await checkReviewEgress(process.env, check));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
