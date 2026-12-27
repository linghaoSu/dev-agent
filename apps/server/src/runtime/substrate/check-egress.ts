import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { SubstrateControlClient } from "@ci-agent/runner/src/substrate/control.ts";
import { loadConfig } from "../../config.ts";
import { createModelUpstream } from "../../outbound-http.ts";
import { readSubstrateDeploymentConfig, reviewEgressSettings, type SubstrateReviewOptions } from "./review-config.ts";
import { substrateActorKeySet } from "./review-intake.ts";

type DeploymentSettings = Awaited<ReturnType<typeof readSubstrateDeploymentConfig>>;

const callbackHint = "UNTESTED callback DNS, TLS and gateway routing. Run bash deploy/release.sh targets --callback for an anonymous Server probe. "
  + "HTTP 401 only confirms anonymous rejection. Verify signed callbacks and Actor cleanup with an isolated first review.";

// Use the same routes as the dispatcher. Never print the policy or its credential references.
function gatewayTargets(routes: SubstrateReviewOptions[], config: ReturnType<typeof loadConfig>, oldCallback?: URL) {
  const targets = new Set<string>();
  let retainsOldCallback = false;
  for (const route of routes) {
    const { rules } = reviewEgressSettings(route, config.gitlabUrl, undefined, config.substrateEgressAllowedHosts);
    const preview = route.playwright && new URL(route.playwright.previewOrigin);
    // Issue recording has an independent, loopback-only browser descriptor.
    const issuePreview = route.approvedIssueImplementation?.playwright?.previewOrigin;
    for (const origin of [preview?.protocol === "http:" ? preview.origin : undefined, issuePreview]) {
      if (origin) targets.add(`Browser -> ${origin} (Actor loopback)`);
    }
    for (const rule of rules) {
      const destination = rule.https ?? rule.http ?? rule.tlsPassthrough!;
      const header = rule.https?.effects?.replaceHeaders[0];
      const mode = header?.actorJwt ? "HTTPS + Actor JWT" : header?.credentialUri ? "HTTPS + credential"
        : rule.tlsPassthrough ? "TLS passthrough" : "HTTP";
      for (const host of destination.hostnames) {
        const port = destination.ports?.numbers?.join(",") ?? "*";
        if (oldCallback?.hostname === host && (oldCallback.port || "443") === port) retainsOldCallback = true;
        const browser = preview?.protocol === "https:" && preview.hostname === host && (preview.port || "443") === port;
        targets.add(`${browser ? "Browser via review gateway" : "Review gateway"} -> ${host}:${port} (${mode})`);
      }
    }
  }
  return { targets, retainsOldCallback };
}

// Sharing the callback URL leaves each role's existing egress policy and JWT audience intact.
function callbackDependencies(settings: DeploymentSettings, routes: SubstrateReviewOptions[], current: URL, next: URL, gitlabUrl: string) {
  const { review, additionalReviews, session, scopedMrImplementation: scoped, dependencyScan, viewDiff, viewHover } = settings;
  const lines: string[] = [];
  if (review && session) {
    const terminals = [review, ...(additionalReviews ?? []).filter(route => route.sessionImages)];
    lines.push("Affected native terminal callbacks: " + terminals.map(route => `project=${route.project.id}`).join(", "));
  }
  if (scoped) lines.push(`Affected scoped MR plan and implementation: project=${scoped.project.id} mr=!${scoped.mergeRequestIid}`);
  if (review?.privateQuestion) lines.push(`Affected private review questions: project=${review.project.id}`);
  // makeDispatcher builds review-index scans only for direct checkout with an update index.
  const indexes = routes.filter(route => route.allowUpdatedReview && route.gitlabCredentialUri && route.indexImage);
  for (const route of indexes) lines.push(`Affected review index scan: project=${route.project.id}`);
  if ((scoped || indexes.length) && next.hostname === new URL(gitlabUrl).hostname) {
    lines.push("BLOCKED: scoped MR checkout and review index scans require a callback hostname distinct from GitLab, even on a different port.");
  }
  const separate = {
    "session.routerOrigin": session?.routerOrigin, "dependencyScan.scanOrigin": dependencyScan?.scanOrigin,
    "viewDiff.viewDiffOrigin": viewDiff?.viewDiffOrigin, "viewHover.viewHoverOrigin": viewHover?.viewHoverOrigin,
  };
  const retained = Object.entries(separate).flatMap(([key, origin]) => origin && URL.parse(origin)?.origin === current.origin ? [key] : []);
  if (retained.length) lines.push("Independent settings still using the old origin: " + retained.join(", ") + ". Check them before retiring it.");
  return lines;
}

function serverTargets(config: ReturnType<typeof loadConfig>) {
  const browser = config.playwrightBrowser;
  const origins = new Set(Object.values(browser?.projectOrigins ?? {}).flat());
  return [
    "Configured destinations only. No network requests.",
    `Server -> GitLab  ${new URL(config.gitlabUrl).origin}`,
    `Server -> model upstream  ${config.serverEgressProxy?.url ?? "direct"}`,
    ...(browser ? [`Docker browser -> proxy  ${browser.proxyUrl}`,
      ...[...origins].map(origin => `Docker browser via proxy -> ${origin} (project policy)`)] : []),
    "Pending: verify model connectivity and any browser origins from their own networks.",
  ];
}

// Report only project IDs and operation choices. Credential references and repository paths stay private.
function projectRoutes(settings?: DeploymentSettings) {
  const { review, additionalReviews, session, scopedMrImplementation: scoped } = settings ?? {};
  const backend = (enabled: unknown) => enabled ? "substrate" : "docker";
  const lines = ["Configured Codex routes for new tasks. Unlisted projects use Docker. Sessions stay with the source task."];
  if (review) {
    const oauth = review.model.provider === "codex-native-oauth";
    lines.push([
      `project=${review.project.id}`, `initial-review=${review.initialReviewBackend ?? "substrate"}`,
      `updated-review=${backend(review.allowUpdatedReview)}`, `mr-plan=${backend(review.allowMrFixPlan && oauth)}`,
      `mr-implementation=${backend(review.approvedMrImplementation)}`, `issue-plan=${backend(review.allowIssuePlan && oauth)}`,
      `issue-implementation=${backend(review.approvedIssueImplementation)}`, `commits=${backend(review.rebaseManagerImage)}`,
      `native-terminal=${session ? "enabled" : "disabled"}`,
    ].join(" "));
  }
  for (const route of additionalReviews ?? []) {
    lines.push(`project=${route.project.id} initial-review=substrate updated-review=${backend(route.allowUpdatedReview)} implementation=docker native-terminal=${route.sessionImages ? "enabled" : "disabled"}`);
  }
  if (scoped) lines.push(`project=${scoped.project.id} mr=!${scoped.mergeRequestIid} mr-plan=substrate mr-implementation=substrate (exact branch, revision and user only)`);
  lines.push("Drain active work before switching. Verify the actual backend on the next task. This check makes no network requests.");
  return lines.join("\n");
}

export async function checkControlAccess(control: Pick<SubstrateControlClient, "getActor">, atespace: string) {
  // A missing random Actor is an expected GetActor response. Never start the reaper.
  await control.getActor({ atespace, name: "dev-agent-check-" + randomUUID() });
  return "Substrate Control GetActor completed. Server reached Control over verified TLS gRPC.";
}

export async function checkReviewEgress(env: NodeJS.ProcessEnv, check: "targets" | "routes" | "issuer" | "callback" | { reviewOrigin: string },
  snapshot?: { config: ReturnType<typeof loadConfig>; settings?: DeploymentSettings }) {
  let stage = "Server environment and Substrate configuration";
  let probeScope = "";
  try {
    const config = snapshot?.config ?? loadConfig(env);
    const file = config.substrateActorCleanupConfigFile;
    const settings = snapshot?.settings ?? (file ? await readSubstrateDeploymentConfig(file) : undefined);
    if (check === "routes") return projectRoutes(settings);
    if (!file && check === "targets") return serverTargets(config).join("\n");
    if (!settings) throw new Error();
    const { cleanup, review, additionalReviews } = settings;
    const control = `Server -> Control  ${cleanup.address} (TLS gRPC${cleanup.authority ? ", SNI " + cleanup.authority : ""})`;
    if (!review && check === "targets") return [...serverTargets(config), control, "No review routes configured."].join("\n");
    stage = "review configuration and SUBSTRATE_ACTOR_JWT_ISSUER";
    const issuer = config.substrateActorJwtIssuer;
    if (!review || !issuer) throw new Error();
    const keys = substrateActorKeySet(issuer);
    stage = "review origins, credential references and SUBSTRATE_EGRESS_ALLOWED_HOSTS";
    const routes = [review, ...(additionalReviews ?? [])];
    const { targets } = gatewayTargets(routes, config);
    if (typeof check === "object") {
      const current = new URL(review.reviewOrigin);
      const { targets: proposed, retainsOldCallback } = gatewayTargets(
        routes.map(route => ({ ...route, reviewOrigin: check.reviewOrigin })), config, current);
      const next = new URL(check.reviewOrigin);
      if (current.origin === next.origin) return "Offline comparison only. Configured review callback URL unchanged.\n" + callbackHint;
      return [
        "Offline preview only. No configuration or permissions changed.",
        `Affected review routes: ${routes.length} (review.reviewOrigin${routes.length > 1 ? " and additionalReviews[*].reviewOrigin" : ""}).`,
        ...callbackDependencies(settings, routes, current, next, config.gitlabUrl),
        `- Web ingress  ${current.origin}/internal/substrate/`,
        `+ Web ingress  ${next.origin}/internal/substrate/`,
        ...[...targets].filter(target => !proposed.has(target)).map(target => "- " + target),
        ...[...proposed].filter(target => !targets.has(target)).map(target => "+ " + target),
        ...(retainsOldCallback ? ["BLOCKED: the old callback remains reachable under another rule. Review SUBSTRATE_EGRESS_ALLOWED_HOSTS and remove obsolete access before switching."] : []),
        "Recheck private DNS, TLS, source IP and signed callbacks from the cluster gateway to the new Web ingress.",
      ].join("\n");
    }
    if (check === "targets") return [
      ...serverTargets(config),
      control,
      `Server -> issuer  ${issuer}/openid/v1/jwks`,
      "Cluster egress and browser targets for configured project routes",
      ...targets,
      "Pending: check private DNS and certificate trust from the cluster gateway and browser. Confirm signed callbacks with a routed review.",
    ].join("\n");
    if (check === "callback") {
      probeScope = " This anonymous probe checks Server -> Web ingress only. Verify Actor -> cluster gateway -> Web ingress separately with a signed review.";
      stage = "the Server route, port and TLS trust for the callback";
      const response = await fetch(new URL("/internal/substrate/run/input", review.reviewOrigin), {
        credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(5_000),
      }).catch((error: unknown) => {
        const cause = error instanceof Error ? error.cause : undefined;
        if (error instanceof DOMException && error.name === "TimeoutError") {
          stage = "the Server route to Web ingress (HTTPS probe timed out after 5 seconds)";
        } else if (cause && typeof cause === "object" && "code" in cause) {
          if (cause.code === "ENOTFOUND" || cause.code === "EAI_AGAIN") stage = "Server DNS resolution for the callback host";
          if (typeof cause.code === "string" && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(cause.code)) {
            stage = "callback TLS certificate name, validity and CA trust on Server";
          }
        }
        throw error;
      });
      await response.body?.cancel();
      if (response.status === 401 && !response.headers.get("content-type")?.toLowerCase().includes("text/html")) {
        return "Server reached the configured callback over HTTPS. Anonymous callback rejected (HTTP 401). Verify gateway DNS, TLS and signed Actor callbacks separately.";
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
    const result = "Issuer JWKS reachable and non-empty over HTTPS from Server. Review rules and model proxy configuration parsed. Model connectivity and signed Actor callbacks remain untested.";
    // The receiver checks the callback separately against the same snapshot.
    return snapshot ? result : result + "\n" + callbackHint;
  } catch {
    throw new Error(`Substrate egress check failed. Check ${stage}.${probeScope}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const check = !args.length ? "issuer"
      : args.length === 1 && args[0] === "--targets" ? "targets"
      : args.length === 1 && args[0] === "--routes" ? "routes"
      : args.length === 1 && args[0] === "--callback" ? "callback"
      : args.length === 2 && args[0] === "--review-origin" ? { reviewOrigin: args[1]! } : undefined;
    if (!check) throw new Error("Usage: check-egress.ts [--targets | --routes | --callback | --review-origin HTTPS_ORIGIN]");
    console.log(await checkReviewEgress(process.env, check));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
