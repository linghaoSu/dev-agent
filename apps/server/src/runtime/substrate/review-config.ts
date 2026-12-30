import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { SubstrateEgressRule } from "@ci-agent/runner/src/substrate/control.ts";
import { validTestCidr } from "../../project-test-ip.ts";
import { parseSubstrateCleanupConfig } from "./actor-reaper.ts";
import { REVIEW_EPOCH_PREFIX, SUBSTRATE_REVIEW_AUDIENCE } from "./review-intake.ts";
import { playwrightPreviewOrigin, validCredentialUri } from "./review-template.ts";

const credentialUri = z.string().refine(validCredentialUri);
const pinnedImage = z.string().regex(/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/);
const inFlightCodexApproval = z.object({
  image: pinnedImage,
  templateUid: z.string().uuid(),
  templateResourceVersion: z.string().regex(/^[1-9][0-9]{0,18}$/),
  expiresAt: z.string().datetime(),
}).strict();
export type InFlightCodexApproval = z.infer<typeof inFlightCodexApproval>;

const approvedImplementationOptions = z.object({
  images: z.object({ codex: pinnedImage, checkout: pinnedImage, manager: pinnedImage }).strict(),
}).strict();

const reviewOptions = z.object({
  testEgressCidrs: z.array(z.string().max(18).refine(validTestCidr)).max(32).optional(),
  project: z.object({
    id: z.number().int().positive(),
    pathWithNamespace: z.string().regex(/^[\w.-]+(?:\/[\w.-]+)+$/),
  }).strict(),
  reviewOrigin: z.string(),
  workerSelector: z.record(z.string(), z.string()),
  resources: z.object({
    cpuMillicores: z.number().int().positive().max(999999).nullable().optional(),
    memoryBytes: z.number().int().positive().nullable().optional(),
  }).strict(),
  images: z.object({ codex: z.string(), checkout: z.string(), manager: z.string() }).strict(),
  inFlightCodex: inFlightCodexApproval.optional(),
  plannotator: z.object({ image: pinnedImage.regex(/\/dev-agent-substrate-plannotator@sha256:/) }).strict().optional(),
  privateQuestion: z.object({ codexImage: pinnedImage }).strict().optional(),
  playwright: z.object({ image: pinnedImage, codexImage: pinnedImage, previewOrigin: z.string(), preparedVueStore: z.boolean().optional() }).strict().optional(),
  gitlabCredentialUri: credentialUri,
  skillCheckoutImage: pinnedImage.optional(),
  initialReviewBackend: z.enum(["docker", "substrate"]).optional(),
  allowMrFixPlan: z.boolean().optional(),
  allowIssuePlan: z.boolean().optional(),
  approvedMrImplementation: approvedImplementationOptions.optional(),
  approvedIssueImplementation: approvedImplementationOptions.extend({
    playwright: z.object({ image: pinnedImage, codexImage: pinnedImage, managerImage: pinnedImage,
      directManagerImage: pinnedImage.regex(/\/dev-agent-substrate-manager@sha256:/).optional(),
      previewOrigin: z.literal("http://127.0.0.1:4173") }).strict().optional(),
  }).optional(),
  allowViewExplanation: z.boolean().optional(),
  allowViewGeneration: z.boolean().optional(),
  allowUpdatedReview: z.boolean().optional(),
  rebaseManagerImage: pinnedImage.optional(),
  indexImage: z.string().optional(),
  changeNotice: z.object({ checkoutImage: pinnedImage, managerImage: pinnedImage }).strict().optional(),
  claude: z.object({ image: z.string() }).strict().optional(),
  model: z.discriminatedUnion("provider", [
    z.object({ provider: z.literal("openai-api-key-fixture"), credentialUri }).strict(),
    z.object({ provider: z.literal("codex-native-oauth") }).strict(),
  ]),
}).strict();

const sessionImages = z.object({ session: pinnedImage, checkout: pinnedImage }).strict()
  .refine(images => images.session.split("@")[1] !== images.checkout.split("@")[1]);

const scopedMrImplementationSchema = reviewOptions.pick({ project: true }).extend({
  mergeRequestIid: z.number().int().safe().positive(),
  sourceBranch: z.string().min(1).max(255).regex(/^[^\s\x00-\x1f\x7f]+$/),
  headSha: z.string().regex(/^[a-f0-9]{40}$/),
  gitlabUserId: z.number().int().safe().positive(),
}).strict();
export type ScopedMrImplementation = z.infer<typeof scopedMrImplementationSchema>;

// Only ordinary Codex MR reviews cross this boundary. No primary settings are inherited.
const additionalReviewsSchema = z.array(reviewOptions.pick({
  project: true, reviewOrigin: true, workerSelector: true, resources: true, images: true, gitlabCredentialUri: true,
  skillCheckoutImage: true, allowUpdatedReview: true, indexImage: true,
}).extend({
  model: z.object({ provider: z.literal("codex-native-oauth") }).strict(),
  gitlabCredentialUri: credentialUri.optional(),
  checkoutSource: z.literal("review-pack-v1").optional(),
  largeReviewScratch: z.string().refine(p => isAbsolute(p) && p.endsWith("/ci-agent-review-packs") && !/[\0\r\n]/.test(p)).optional(),
  sessionImages: sessionImages.optional(),
  playwright: reviewOptions.shape.playwright.unwrap().omit({ preparedVueStore: true }).optional(),
}).strict().refine(route => route.checkoutSource
  ? route.gitlabCredentialUri === undefined && route.indexImage === undefined
    && (!route.playwright || route.playwright.previewOrigin === "http://127.0.0.1:4173")
  : Boolean(route.gitlabCredentialUri) && route.largeReviewScratch === undefined, "Pack checkout excludes GitLab credentials, indexes and external previews. Large checkout requires a pack source.")).max(64);

const absoluteFile = z.string().refine(path => isAbsolute(path) && !/[\0\r\n]/.test(path));
const routerOptions = z.object({
  routerOrigin: z.string().refine(origin => {
    const url = URL.parse(origin);
    return url?.protocol === "https:" && url.origin === origin;
  }),
  routerCaFile: absoluteFile, routerCertFile: absoluteFile, routerKeyFile: absoluteFile,
}).strict();
const sessionOptions = routerOptions.extend({
  capabilityKeyFile: absoluteFile,
  turnSelection: z.object({ sessionImage: pinnedImage }).strict().optional(),
  images: sessionImages,
}).strict();

export type SubstrateAdditionalReview = z.infer<typeof additionalReviewsSchema>[number];
export type SubstrateSessionOptions = z.infer<typeof sessionOptions>;

export async function readSubstrateRouterEndpoint(settings: z.infer<typeof routerOptions>) {
  try {
    const [ca, cert, key] = await Promise.all([
      readFile(settings.routerCaFile), readFile(settings.routerCertFile),
      settings.routerKeyFile === settings.routerCertFile ? undefined : readFile(settings.routerKeyFile),
    ]);
    if (!ca.length || !cert.length || key?.length === 0) throw new Error("Invalid router TLS files");
    return { origin: settings.routerOrigin, tls: { ca, cert, key: key ?? cert } };
  } catch {
    throw new Error("Substrate router credentials could not be loaded");
  }
}

export async function readSubstrateSessionRouter(settings: SubstrateSessionOptions) {
  const readEndpoint = () => readSubstrateRouterEndpoint(settings);
  try {
    // Validate on startup, then load projected certificates again for each new channel.
    const [capabilitySecret] = await Promise.all([readFile(settings.capabilityKeyFile), readEndpoint()]);
    if (capabilitySecret.length !== 32) throw new Error("Invalid Session capability key");
    return { readEndpoint, capabilitySecret };
  } catch {
    throw new Error("Substrate Session router credentials could not be loaded");
  }
}

export type SubstrateReviewOptions = Omit<z.infer<typeof reviewOptions>, "gitlabCredentialUri"> & {
  gitlabCredentialUri?: string;
  checkoutSource?: "review-pack-v1";
  largeReviewScratch?: string;
  scopedMrImplementation?: ScopedMrImplementation;
};

const dependencyScanOptions = reviewOptions.pick({ project: true, workerSelector: true, resources: true }).extend({
  scanOrigin: z.string(),
  image: z.string(),
  index: z.object({ image: z.string(), resources: reviewOptions.shape.resources }).strict().optional(),
  gitlabReadCredentialUri: credentialUri,
});
export type SubstrateDependencyScanOptions = z.infer<typeof dependencyScanOptions>;

const viewDiffOptions = dependencyScanOptions.pick({
  project: true, workerSelector: true, resources: true, image: true, gitlabReadCredentialUri: true,
}).extend({ viewDiffOrigin: z.string() });
export type SubstrateViewDiffOptions = z.infer<typeof viewDiffOptions>;
const preparedCacheOptions = z.object({ preparerDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const viewHoverOptions = viewDiffOptions.omit({ viewDiffOrigin: true }).extend({
  viewHoverOrigin: z.string(), language: z.enum(["ts", "go", "vue"]).optional(), vueRegistry: z.string().optional(),
  durableGoCache: preparedCacheOptions.optional(),
  durableVueCache: preparedCacheOptions.optional(),
  mixed: z.object({
    goImage: z.string(), vueImage: z.string(), vueRegistry: z.string(),
    durableGoCache: preparedCacheOptions.optional(), durableVueCache: preparedCacheOptions.optional(),
  }).strict().optional(),
}).refine(value => value.mixed
  ? value.language === undefined && !value.vueRegistry && !value.durableGoCache && !value.durableVueCache
    && new Set([value.image, value.mixed.goImage, value.mixed.vueImage].map(image => image.split("@")[1])).size === 3
  : (!value.durableGoCache || value.language === "go") && (!value.durableVueCache || value.language === "vue"));
export type SubstrateViewHoverOptions = z.infer<typeof viewHoverOptions>;

export function parseSubstrateDeploymentConfig(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Substrate deployment configuration");
  const { review, additionalReviews, scopedMrImplementation, session, projectToolRouter,
    dependencyScan, viewDiff, viewHover, ...cleanup } = value as Record<string, unknown>;
  const selectedReview = review === undefined ? undefined : reviewOptions.parse(review);
  if ((selectedReview?.approvedMrImplementation || selectedReview?.approvedIssueImplementation)
    && selectedReview.model.provider !== "codex-native-oauth") {
    throw new Error("Substrate approved implementation requires the configured Codex OAuth review project");
  }
  const issue = selectedReview?.approvedIssueImplementation;
  const browser = issue?.playwright;
  if (selectedReview && issue && browser && (!/\/dev-agent-substrate-codex-playwright@sha256:/.test(browser.codexImage)
    || !/\/dev-agent-substrate-playwright@sha256:/.test(browser.image)
    || !/\/dev-agent-substrate-manager@sha256:/.test(browser.managerImage)
    || [issue.images.codex, selectedReview.images.codex].some(ref => ref.split("@")[1] === browser.codexImage.split("@")[1]))) {
    throw new Error("Substrate approved Issue recording requires verified browser and Manager images");
  }
  if (selectedReview?.rebaseManagerImage && selectedReview.model.provider !== "codex-native-oauth") {
    throw new Error("Trusted rebase requires a production review deployment");
  }
  if (selectedReview?.privateQuestion && (selectedReview.model.provider !== "codex-native-oauth"
    || selectedReview.privateQuestion.codexImage !== selectedReview.images.codex)) {
    throw new Error("Private questions require the verified active Codex image in an OAuth review project");
  }
  const routes = additionalReviewsSchema.parse(additionalReviews === undefined ? [] : additionalReviews);
  const scoped = scopedMrImplementation === undefined ? undefined : scopedMrImplementationSchema.parse(scopedMrImplementation);
  if (scoped) {
    const { id, pathWithNamespace } = scoped.project;
    if (!selectedReview?.allowMrFixPlan || !selectedReview.approvedMrImplementation || !Number.isSafeInteger(id)
      || pathWithNamespace.split("/").some(part => part === "." || part === "..")
      || [selectedReview, ...routes].some(row => row.project.id === id ||
        row.project.pathWithNamespace.toLowerCase() === pathWithNamespace.toLowerCase())) {
      throw new Error("Scoped MR implementation requires a distinct project and enabled native MR plans and approvals");
    }
  }
  if (routes.length) {
    if (selectedReview?.model.provider !== "codex-native-oauth") throw new Error("Additional reviews require an OAuth deployment");
    const all = [selectedReview, ...routes];
    const refs = all.flatMap(row => row.gitlabCredentialUri ? [row.gitlabCredentialUri] : []);
    const paths = all.map(row => row.project.pathWithNamespace.toLowerCase());
    if (new Set(all.map(row => row.project.id)).size !== all.length || new Set(paths).size !== all.length ||
        new Set(refs).size !== refs.length ||
        all.some(row => !Number.isSafeInteger(row.project.id) || row.project.pathWithNamespace.split("/").some(p => p === "." || p === "..")) ||
        routes.some(row => row.reviewOrigin !== selectedReview.reviewOrigin || (row.allowUpdatedReview && !row.checkoutSource && !row.indexImage))) {
      throw new Error("Additional reviews require distinct projects, paths and read credentials on the configured intake");
    }
    for (const raw of [dependencyScan, viewDiff, viewHover]) {
      if (!raw || typeof raw !== "object" || !("gitlabReadCredentialUri" in raw)) continue;
      if (routes.some(row => row.gitlabCredentialUri && row.gitlabCredentialUri === raw.gitlabReadCredentialUri)) {
        throw new Error("Additional reviews need dedicated GitLab read credentials");
      }
    }
  }
  const selectedSession = session === undefined ? undefined : sessionOptions.parse(session);
  if (selectedSession && selectedReview?.model.provider !== "codex-native-oauth") {
    throw new Error("Substrate Session requires the configured Codex OAuth review project");
  }
  if (routes.some(row => row.sessionImages && (!selectedSession || row.checkoutSource !== "review-pack-v1" || row.largeReviewScratch))) {
    throw new Error("Secondary Sessions require a router and standard review-pack-v1 checkout without largeReviewScratch");
  }
  if (selectedReview?.plannotator && !selectedSession) {
    throw new Error("Native Plannotator requires a Session router");
  }
  if (selectedSession?.turnSelection && (!selectedReview?.privateQuestion ||
    selectedSession.turnSelection.sessionImage !== selectedSession.images.session)) {
    throw new Error("Turn selection requires the verified active Session and private question images");
  }
  return {
    cleanup: parseSubstrateCleanupConfig(cleanup),
    ...(routes.length ? { additionalReviews: routes } : {}),
    ...(scoped ? { scopedMrImplementation: scoped } : {}),
    ...(selectedReview ? { review: selectedReview } : {}),
    ...(selectedSession ? { session: selectedSession } : {}),
    ...(projectToolRouter === undefined ? {} : { projectToolRouter: routerOptions.parse(projectToolRouter) }),
    ...(dependencyScan === undefined ? {} : { dependencyScan: dependencyScanOptions.parse(dependencyScan) }),
    ...(viewDiff === undefined ? {} : { viewDiff: viewDiffOptions.parse(viewDiff) }),
    ...(viewHover === undefined ? {} : { viewHover: viewHoverOptions.parse(viewHover) }),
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

export const defaultNpmRegistryEgressRule: SubstrateEgressRule = {
  tlsPassthrough: {
    hostnames: ["registry.npmjs.org", "registry.npmmirror.com", "cdn.npmmirror.com"],
    ports: { numbers: [443] },
  },
};

const EGRESS_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function existingEgressTargets(rules: readonly SubstrateEgressRule[]): Set<string> {
  const covered = new Set<string>();
  for (const rule of rules) {
    const hosts = rule.https ?? rule.http ?? rule.tlsPassthrough;
    if (!hosts) continue;
    const ports = hosts.ports?.numbers ?? [];
    for (const host of hosts.hostnames) {
      const normalizedHost = host.toLowerCase();
      if (hosts.ports?.all || !hosts.ports) {
        covered.add(`${normalizedHost}:*`);
      } else {
        for (const port of ports) covered.add(`${normalizedHost}:${port}`);
      }
    }
  }
  return covered;
}

/**
 * Parses deployment-level global egress allowlist entries (configured via
 * `SUBSTRATE_EGRESS_ALLOWED_HOSTS`) into Substrate egress rules. Entries that
 * are already covered by an existing rule (e.g. authenticated intake or GitLab
 * credential rules) are skipped so they never conflict with specialized rules.
 */
export function parseGlobalEgressAllowedRules(
  entries: readonly string[] | undefined,
  existingRules: readonly SubstrateEgressRule[] = [],
): SubstrateEgressRule[] {
  if (!entries?.length) return [];
  const covered = existingEgressTargets(existingRules);
  const rules: SubstrateEgressRule[] = [];
  for (const raw of entries) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const candidate = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = URL.parse(candidate);
    if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      throw new Error("Invalid global Substrate egress host");
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!EGRESS_HOST_PATTERN.test(hostname)) {
      throw new Error("Invalid global Substrate egress host");
    }
    const port = Number(parsed.port || (parsed.protocol === "http:" ? "80" : "443"));
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid global Substrate egress port");
    }
    const key = `${hostname}:${port}`;
    if (covered.has(key) || covered.has(`${hostname}:*`)) continue;
    covered.add(key);
    const hosts = { hostnames: [hostname], ports: { numbers: [port] } };
    rules.push(parsed.protocol === "http:" ? { http: hosts } : { tlsPassthrough: hosts });
  }
  return rules;
}

// AGY 1.6.4 uses its own OAuth refresh, user info and inference endpoints.
export function agyOAuthRules(base: readonly SubstrateEgressRule[]): SubstrateEgressRule[] {
  return [...base, ...parseGlobalEgressAllowedRules([
    "oauth2.googleapis.com", "www.googleapis.com", "daily-cloudcode-pa.googleapis.com",
  ], base)];
}

export function reviewEgressSettings(
  settings: SubstrateReviewOptions,
  gitlabBaseUrl: string,
  epoch?: string,
  globalEgressAllowedHosts?: readonly string[],
) {
  const intake = httpsOrigin(settings.reviewOrigin);
  const gitlab = httpsOrigin(gitlabBaseUrl);
  const model = settings.model.provider === "openai-api-key-fixture" ? httpsOrigin("https://api.openai.com") : undefined;
  const endpoints = [intake, gitlab, ...(model ? [model] : [])];
  if (new Set(endpoints.map(url => url.host)).size !== endpoints.length) {
    throw new Error("Substrate review intake, GitLab and model endpoints must be distinct");
  }
  const audiences = [SUBSTRATE_REVIEW_AUDIENCE];
  if (epoch) audiences.push(REVIEW_EPOCH_PREFIX + epoch);
  const jwt = { actorJwt: { audiences, expirationSeconds: "300" } };
  const credential = (uri: string) => {
    if (!validCredentialUri(uri)) throw new Error("Substrate review credentials require an egress secret reference");
    return { credentialUri: uri };
  };
  const authorizationRule = (url: URL, source: typeof jwt | ReturnType<typeof credential>, prefix = "Bearer "): SubstrateEgressRule => ({
    https: {
      hostnames: [url.hostname],
      ports: { numbers: [Number(url.port || "443")] },
      effects: { replaceHeaders: [{ header: "Authorization", prefix, ...source }] },
    },
  });
  const rules = [authorizationRule(intake, jwt)];
  if (settings.checkoutSource) {
    if (settings.gitlabCredentialUri !== undefined || model || gitlab.hostname === intake.hostname ||
      (settings.playwright && settings.playwright.previewOrigin !== "http://127.0.0.1:4173")) {
      throw new Error("Pack checkout only permits review intake egress");
    }
    rules.push(...parseGlobalEgressAllowedRules(globalEgressAllowedHosts, rules));
    return { reviewOrigin: intake.origin, gitlabOrigin: gitlab.origin, rules };
  }
  rules.push(authorizationRule(gitlab, credential(settings.gitlabCredentialUri ?? ""), "Basic "));
  if (model && settings.model.provider === "openai-api-key-fixture") rules.push(authorizationRule(model, credential(settings.model.credentialUri)));
  rules.push(defaultNpmRegistryEgressRule);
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
  rules.push(...parseGlobalEgressAllowedRules(globalEgressAllowedHosts, rules));
  return { reviewOrigin: intake.origin, gitlabOrigin: gitlab.origin, rules };
}
