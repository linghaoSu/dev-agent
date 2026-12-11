import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { SubstrateEgressRule } from "@ci-agent/runner/src/substrate/control.ts";
import { parseSubstrateCleanupConfig } from "./actor-reaper.ts";
import { SUBSTRATE_REVIEW_AUDIENCE } from "./review-intake.ts";
import { playwrightPreviewOrigin } from "./review-template.ts";

const reviewOptions = z.object({
  project: z.object({
    id: z.number().int().positive(),
    pathWithNamespace: z.string().regex(/^[\w.-]+(?:\/[\w.-]+)+$/),
  }).strict(),
  reviewOrigin: z.string(),
  workerSelector: z.record(z.string(), z.string()),
  resources: z.object({
    cpuMillicores: z.number().int().positive().max(999999),
    memoryBytes: z.number().int().positive(),
  }).strict(),
  images: z.object({ codex: z.string(), checkout: z.string(), manager: z.string() }).strict(),
  playwright: z.object({ image: z.string(), codexImage: z.string(), previewOrigin: z.string() }).strict().optional(),
  gitlabCredentialUri: z.string(),
  model: z.discriminatedUnion("provider", [
    z.object({ provider: z.literal("openai-api-key-fixture"), credentialUri: z.string() }).strict(),
    z.object({ provider: z.literal("codex-native-oauth") }).strict(),
  ]),
}).strict();

export type SubstrateReviewOptions = z.infer<typeof reviewOptions>;

const dependencyScanOptions = reviewOptions.pick({ project: true, workerSelector: true, resources: true }).extend({
  scanOrigin: z.string(),
  image: z.string(),
  gitlabReadCredentialUri: z.string().regex(/^ate-secret:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9_.-]+){2,}$/),
});
export type SubstrateDependencyScanOptions = z.infer<typeof dependencyScanOptions>;

export function parseSubstrateDeploymentConfig(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Substrate deployment configuration");
  const { review, dependencyScan, ...cleanup } = value as Record<string, unknown>;
  return {
    cleanup: parseSubstrateCleanupConfig(cleanup),
    ...(review === undefined ? {} : { review: reviewOptions.parse(review) }),
    ...(dependencyScan === undefined ? {} : { dependencyScan: dependencyScanOptions.parse(dependencyScan) }),
  };
}

export async function readSubstrateDeploymentConfig(path: string) {
  try {
    return parseSubstrateDeploymentConfig(JSON.parse(await readFile(path, "utf8")));
  } catch {
    throw new Error("Could not load Substrate deployment configuration");
  }
}

function httpsOrigin(input: string): URL {
  const url = URL.parse(input);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    !/^[a-z0-9.-]+$/.test(url.hostname)) {
    throw new Error("Substrate review endpoints require exact HTTPS hostnames");
  }
  return url;
}

function credentialUri(uri: string): string {
  if (!/^ate-secret:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9_.-]+){2,}$/.test(uri)) {
    throw new Error("Substrate review credentials require an egress secret reference");
  }
  return uri;
}

export function reviewEgressSettings(settings: SubstrateReviewOptions, gitlabBaseUrl: string) {
  const intake = httpsOrigin(settings.reviewOrigin);
  const gitlab = httpsOrigin(gitlabBaseUrl);
  const model = settings.model.provider === "openai-api-key-fixture" ? httpsOrigin("https://api.openai.com") : undefined;
  const endpoints = [intake, gitlab, ...(model ? [model] : [])];
  if (new Set(endpoints.map(url => url.host)).size !== endpoints.length) {
    throw new Error("Substrate review intake, GitLab and model endpoints must be distinct");
  }
  const jwt = { actorJwt: { audiences: [SUBSTRATE_REVIEW_AUDIENCE], expirationSeconds: "300" } };
  const credential = (uri: string) => ({ credentialUri: credentialUri(uri) });
  const authorizationRule = (url: URL, source: typeof jwt | ReturnType<typeof credential>, prefix = "Bearer "): SubstrateEgressRule => ({
    https: {
      hostnames: [url.hostname],
      ports: { numbers: [Number(url.port || "443")] },
      effects: { replaceHeaders: [{ header: "Authorization", prefix, ...source }] },
    },
  });
  const rules = [
    authorizationRule(intake, jwt),
    authorizationRule(gitlab, credential(settings.gitlabCredentialUri), "Basic "),
  ];
  if (model && settings.model.provider === "openai-api-key-fixture") rules.push(authorizationRule(model, credential(settings.model.credentialUri)));
  if (settings.playwright) {
    const preview = playwrightPreviewOrigin(settings.playwright.previewOrigin);
    if (preview.protocol === "https:") {
      const url = httpsOrigin(preview.origin);
      if ([...endpoints, httpsOrigin("https://api.openai.com")].some(endpoint => endpoint.hostname === url.hostname)) {
        throw new Error("Substrate Playwright preview requires a hostname separate from review, GitLab and model endpoints");
      }
      rules.push({ tlsPassthrough: { hostnames: [url.hostname], ports: { numbers: [Number(url.port || "443")] } } });
    }
  }
  return { reviewOrigin: intake.origin, gitlabOrigin: gitlab.origin, rules };
}
