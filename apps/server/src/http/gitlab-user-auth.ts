import { createHash, randomBytes } from "node:crypto";
import { GitLabClient, GitLabRequestError, type GitLabUserDetails } from "@ci-agent/gitlab";
import {
  MissingEncryptionKeyError,
  decrypt,
  encrypt,
  parseEncryptionKey,
  requireEncryptionKey,
} from "../token-cipher.ts";
import { DEFAULT_SESSION_MAX_AGE_SECONDS, gitlabUserAuthConfigured, type AppConfig } from "../config.ts";
import type { GitLabUserCredential, GitLabUserCredentialStore } from "../store.ts";
import type { FastifyReply, FastifyRequest } from "fastify";

const SESSION_COOKIE = "ci_agent_gitlab_session";
const STATE_COOKIE = "ci_agent_oauth_state";
const REFRESH_EARLY_MS = 60_000;
const PREVIEW_IDENTITY_TTL_MS = 30_000;
const PREVIEW_IDENTITY_LIMIT = 256;
const STATE_MAX_AGE_SECONDS = 600;
const MAX_RETURN_TO_LENGTH = 2_048;

export interface AuthenticatedGitLabUser {
  id: number;
  username: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
  profileUrl?: string;
  scopes: string[];
  accessToken: string;
  accessTokenExpiresAt: string;
}

interface OAuthTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  created_at?: number;
  scope?: string;
}

export class GitLabUserAuthUnavailableError extends Error {
  readonly statusCode = 503;
}

class OAuthExchangeError extends Error {
  constructor(
    readonly oauthStatus: number,
    readonly errorCode?: string,
  ) {
    super(`GitLab OAuth token exchange failed (${oauthStatus})${errorCode ? `: ${errorCode}` : ""}`);
  }
}

class CredentialReplacedError extends Error {}
class InvalidCredentialError extends Error {}
class IdentityChangedError extends Error {}

export class GitLabUserAuth {
  private readonly key: Buffer | undefined;
  private readonly refreshes = new Map<string, Promise<GitLabUserCredential>>();
  private readonly verifications = new Map<string, Promise<GitLabUserDetails>>();
  private readonly previewIdentities = new Map<string, {
    encryptedAccessToken: string; gitlabUserId: number; username: string; expiresAt: number;
  }>();
  private onCredentialUpserted?: (gitlabUserId: number) => Promise<void> | void;

  constructor(
    private readonly config: AppConfig,
    private readonly store: GitLabUserCredentialStore,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    const configured = [config.gitlabOAuthClientId, config.gitlabOAuthClientSecret, config.gitlabUserTokenEncryptionKey];
    if (configured.some(Boolean) && !configured.every(Boolean)) throw new Error("GitLab OAuth configuration is incomplete");
    this.key = parseEncryptionKey(config.gitlabUserTokenEncryptionKey);
  }

  private requireKey(): Buffer {
    return requireEncryptionKey(this.key);
  }

  get enabled(): boolean {
    return gitlabUserAuthConfigured(this.config);
  }

  /** Register a hook invoked after a user's OAuth credential is stored (e.g. to resume suspended tasks). */
  setOnCredentialUpserted(hook: (gitlabUserId: number) => Promise<void> | void): void {
    this.onCredentialUpserted = hook;
  }

  start(request: FastifyRequest, reply: FastifyReply): FastifyReply {
    this.assertEnabled();
    const query = request.query as { returnTo?: string };
    const returnTo = safeReturnTo(query.returnTo, this.config.gitlabUrl);
    const codeVerifier = randomBytes(32).toString("base64url");
    const state = encrypt(JSON.stringify({
      returnTo,
      codeVerifier,
      expiresAt: Date.now() + STATE_MAX_AGE_SECONDS * 1_000,
    }), this.requireKey());
    const authorize = new URL("/oauth/authorize", this.config.gitlabUrl);
    authorize.searchParams.set("client_id", this.config.gitlabOAuthClientId!);
    authorize.searchParams.set("redirect_uri", this.callbackUrl());
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("code_challenge", createHash("sha256").update(codeVerifier).digest("base64url"));
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("scope", "api write_repository");
    return reply
      .header("set-cookie", cookie(STATE_COOKIE, state, request, this.config, STATE_MAX_AGE_SECONDS))
      .redirect(authorize.toString());
  }

  async callback(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    this.assertEnabled();
    const query = request.query as { code?: string; state?: string; error?: string };
    if (query.error || !query.code || !query.state) return reply.code(400).send({ error: "GitLab OAuth authorization rejected" });
    if (cookieValue(request, STATE_COOKIE) !== query.state) {
      return reply.code(400).send({ error: "Invalid OAuth state" });
    }
    let state: { returnTo: string; codeVerifier: string; expiresAt: number };
    try {
      const value = JSON.parse(decrypt(query.state, this.requireKey())) as Partial<typeof state>;
      if (
        typeof value !== "object" ||
        value === null ||
        typeof value.returnTo !== "string" ||
        typeof value.codeVerifier !== "string" ||
        !value.codeVerifier ||
        typeof value.expiresAt !== "number" ||
        !Number.isFinite(value.expiresAt) ||
        value.expiresAt < Date.now() ||
        safeReturnTo(value.returnTo, this.config.gitlabUrl) !== value.returnTo
      ) {
        throw new Error("Invalid OAuth state payload");
      }
      state = { returnTo: value.returnTo, codeVerifier: value.codeVerifier, expiresAt: value.expiresAt };
    } catch {
      return reply.code(400).send({ error: "Invalid OAuth state" });
    }
    let token: OAuthTokenResponse;
    try {
      token = await this.exchange({
        grant_type: "authorization_code",
        code: query.code,
        redirect_uri: this.callbackUrl(),
        code_verifier: state.codeVerifier,
      });
    } catch (error) {
      if (error instanceof OAuthExchangeError) {
        return reply.code(502).send({ error: "GitLab OAuth token exchange failed" });
      }
      throw error;
    }
    const user = await new GitLabClient({
      baseUrl: this.config.gitlabUrl,
      token: token.access_token,
      authType: "bearer",
    }).getCurrentUser();
    if (!user.id || !user.username) return reply.code(502).send({ error: "GitLab user response is incomplete" });
    const selector = randomBytes(32).toString("base64url");
    await this.store.upsertGitLabUserCredential(this.credential({ ...user, id: user.id, username: user.username }, token, selector));
    if (this.onCredentialUpserted) {
      try {
        await this.onCredentialUpserted(user.id);
      } catch {
        // Resuming suspended tasks is best-effort; never fail the OAuth callback because of it.
      }
    }
    return reply
      .header("set-cookie", [
        // Without Max-Age the browser drops the cookie on exit even though
        // the stored refresh token would happily outlive that window.
        cookie(SESSION_COOKIE, selector, request, this.config, this.config.gitlabUserSessionMaxAgeSeconds ?? DEFAULT_SESSION_MAX_AGE_SECONDS),
        clearCookie(STATE_COOKIE, request, this.config),
      ])
      .redirect(state.returnTo);
  }

  async authenticate(request: FastifyRequest, options?: { previewFrame: true }): Promise<AuthenticatedGitLabUser | undefined> {
    const selector = cookieValue(request, SESSION_COOKIE);
    if (!selector) return undefined;
    const selectorHash = hash(selector);
    // Always read the credential row so logout or a replacement revokes the
    // cached identity immediately. Only frame polls reuse upstream verification.
    let credential = await this.store.getGitLabUserCredentialBySelectorHash(selectorHash);
    if (!credential) return undefined;
    try {
      if (new Date(credential.accessTokenExpiresAt).getTime() - Date.now() <= REFRESH_EARLY_MS) {
        credential = await this.refresh(credential);
      }
      let accessToken = this.decryptCredential(credential.encryptedAccessToken);
      const cached = options?.previewFrame && this.previewIdentities.get(selectorHash);
      if (cached && cached.expiresAt > Date.now() && cached.encryptedAccessToken === credential.encryptedAccessToken &&
          cached.gitlabUserId === credential.gitlabUserId && cached.username === credential.username) {
        return userFromCredential(credential, accessToken);
      }
      let verified: GitLabUserDetails;
      try {
        verified = await this.verify(accessToken);
      } catch (error) {
        if (!(error instanceof GitLabRequestError) || error.statusCode !== 401) throw error;
        credential = await this.refresh(credential);
        accessToken = this.decryptCredential(credential.encryptedAccessToken);
        verified = await this.verify(accessToken);
      }
      if (verified.id !== credential.gitlabUserId || verified.username !== credential.username) throw new IdentityChangedError("GitLab identity changed");
      if (options?.previewFrame) {
        this.previewIdentities.delete(selectorHash);
        if (this.previewIdentities.size >= PREVIEW_IDENTITY_LIMIT) {
          const oldest = this.previewIdentities.keys().next().value;
          if (oldest !== undefined) this.previewIdentities.delete(oldest);
        }
        this.previewIdentities.set(selectorHash, {
          encryptedAccessToken: credential.encryptedAccessToken, gitlabUserId: verified.id,
          username: verified.username, expiresAt: Date.now() + PREVIEW_IDENTITY_TTL_MS,
        });
      }
      return userFromCredential(credential, accessToken);
    } catch (error) {
      return this.handleAuthenticationError(credential, error);
    }
  }

  async authenticateUserId(gitlabUserId: number): Promise<AuthenticatedGitLabUser | undefined> {
    let credential = await this.store.getGitLabUserCredential(gitlabUserId);
    if (!credential) return undefined;
    try {
      if (new Date(credential.accessTokenExpiresAt).getTime() - Date.now() <= REFRESH_EARLY_MS) credential = await this.refresh(credential);
      let accessToken = this.decryptCredential(credential.encryptedAccessToken);
      let verified: GitLabUserDetails;
      try {
        verified = await this.verify(accessToken);
      } catch (error) {
        if (!(error instanceof GitLabRequestError) || error.statusCode !== 401) throw error;
        credential = await this.refresh(credential);
        accessToken = this.decryptCredential(credential.encryptedAccessToken);
        verified = await this.verify(accessToken);
      }
      if (verified.id !== gitlabUserId) throw new IdentityChangedError("GitLab identity changed");
      return userFromCredential(credential, accessToken);
    } catch (error) {
      return this.handleAuthenticationError(credential, error);
    }
  }

  /**
   * The actor's access token as currently stored — no refresh, no GitLab call.
   * Workers poll it during a write run so a token the container fetched after
   * a mid-run refresh is still redacted from persisted logs.
   */
  async storedAccessToken(gitlabUserId: number): Promise<string | undefined> {
    const credential = await this.store.getGitLabUserCredential(gitlabUserId);
    if (!credential) return undefined;
    try {
      return this.decryptCredential(credential.encryptedAccessToken);
    } catch {
      return undefined;
    }
  }

  async hasProjectAccess(
    user: Pick<AuthenticatedGitLabUser, "id" | "accessToken">,
    projectId: number | string,
    minimumAccessLevel: number,
  ): Promise<boolean> {
    try {
      // `user.id` enables the membership fallback for inherited memberships
      // GitLab reports as null `permissions` — without it a Developer who
      // inherits from the parent group reads as level 0 and loses access to
      // every task in that project.
      const accessLevel = await this.userClient(user).getProjectAccessLevel(projectId, user.id);
      return accessLevel >= minimumAccessLevel;
    } catch {
      return false;
    }
  }

  /**
   * Membership checks issued with the caller's own OAuth token. Unlike
   * `hasProjectAccess` these separate "not a member / level too low" from
   * "GitLab could not answer", so a route can pick 403 vs 503 instead of
   * denying access because GitLab happened to be down.
   */
  async projectAccessLevel(
    user: AuthenticatedGitLabUser,
    projectId: number | string,
  ): Promise<number | "unavailable"> {
    try {
      return await this.userClient(user).getProjectAccessLevel(projectId, user.id);
    } catch (error) {
      return accessLevelFromError(error);
    }
  }

  async projectAccessWithPath(
    user: AuthenticatedGitLabUser,
    projectId: string,
  ): Promise<{ level: number | "unavailable"; path?: string }> {
    try {
      const { project, level } = await this.userClient(user).getProjectWithAccessLevel(projectId, user.id);
      const path = project.path_with_namespace;
      if (String(project.id) !== projectId || typeof path !== "string" || !path.includes("/")
        || path.split("/").some(segment => !segment.trim())) return { level: "unavailable" };
      return { level, path };
    } catch (error) {
      return { level: accessLevelFromError(error) };
    }
  }

  async groupAccessLevel(
    user: AuthenticatedGitLabUser,
    groupPath: string,
  ): Promise<number | "unavailable"> {
    try {
      const member = await this.userClient(user).getGroupMemberAll(groupPath, user.id);
      return member?.access_level ?? 0;
    } catch (error) {
      return accessLevelFromError(error);
    }
  }

  private userClient(user: Pick<AuthenticatedGitLabUser, "accessToken">): GitLabClient {
    return new GitLabClient({
      baseUrl: this.config.gitlabUrl,
      token: user.accessToken,
      authType: "bearer",
    });
  }

  async logout(
    request: FastifyRequest,
    reply: FastifyReply,
    beforeDelete?: (gitlabUserId: number) => Promise<void>,
  ): Promise<FastifyReply> {
    const selector = cookieValue(request, SESSION_COOKIE);
    const credential = selector
      ? await this.store.getGitLabUserCredentialBySelectorHash(hash(selector))
      : undefined;
    if (credential) {
      await beforeDelete?.(credential.gitlabUserId);
      // Local logout must succeed even when GitLab is unavailable.
      await this.revokeToken(credential.encryptedAccessToken, "access_token").catch(() => undefined);
      await this.revokeToken(credential.encryptedRefreshToken, "refresh_token").catch(() => undefined);
      await this.store.deleteGitLabUserCredential(credential.gitlabUserId, credential.selectorHash);
    }
    return reply.header("set-cookie", clearCookie(SESSION_COOKIE, request, this.config)).code(204).send();
  }

  private async revokeToken(encryptedToken: string, tokenTypeHint: "access_token" | "refresh_token"): Promise<void> {
    await this.fetcher(new URL("/oauth/revoke", this.config.gitlabUrl), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.config.gitlabOAuthClientId ?? "",
        client_secret: this.config.gitlabOAuthClientSecret ?? "",
        token: decrypt(encryptedToken, this.requireKey()),
        token_type_hint: tokenTypeHint,
      }),
    });
  }

  private async refresh(credential: GitLabUserCredential): Promise<GitLabUserCredential> {
    const refreshKey = `${credential.gitlabUserId}:${credential.selectorHash}`;
    const existing = this.refreshes.get(refreshKey);
    if (existing) return existing;
    const refresh = (async () => {
      const token = await this.exchange({
        grant_type: "refresh_token",
        refresh_token: this.decryptCredential(credential.encryptedRefreshToken),
        redirect_uri: this.callbackUrl(),
      });
      const updated = await this.store.replaceGitLabUserTokens(credential.gitlabUserId, credential.selectorHash, {
        encryptedAccessToken: encrypt(token.access_token, this.requireKey()),
        encryptedRefreshToken: encrypt(token.refresh_token, this.requireKey()),
        accessTokenExpiresAt: expiresAt(token),
        scopes: scopes(token.scope),
      });
      if (!updated) throw new CredentialReplacedError("OAuth credential no longer exists");
      return updated;
    })();
    this.refreshes.set(refreshKey, refresh);
    try {
      return await refresh;
    } finally {
      this.refreshes.delete(refreshKey);
    }
  }

  private async handleAuthenticationError(
    credential: GitLabUserCredential,
    error: unknown,
  ): Promise<AuthenticatedGitLabUser | undefined> {
    if (error instanceof CredentialReplacedError) return undefined;
    if (isPermanentAuthenticationError(error)) {
      await this.store.deleteGitLabUserCredential(credential.gitlabUserId, credential.selectorHash);
      return undefined;
    }
    throw new GitLabUserAuthUnavailableError("GitLab authentication is temporarily unavailable", { cause: error });
  }

  private decryptCredential(value: string): string {
    // Resolving the key outside the try keeps a missing key from being reported as
    // a broken credential, which callers treat as permanent and delete.
    const key = this.requireKey();
    try {
      return decrypt(value, key);
    } catch (error) {
      throw new InvalidCredentialError("OAuth credential cannot be decrypted", { cause: error });
    }
  }

  private async verify(accessToken: string): Promise<GitLabUserDetails> {
    const key = hash(accessToken);
    const existing = this.verifications.get(key);
    if (existing) return existing;
    const run = (async () => {
      const client = new GitLabClient({ baseUrl: this.config.gitlabUrl, token: accessToken, authType: "bearer" });
      try {
        return await client.getCurrentUser();
      } catch (error) {
        if (error instanceof GitLabRequestError && error.statusCode !== 429 && error.statusCode < 500) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
        return client.getCurrentUser();
      }
    })();
    this.verifications.set(key, run);
    try {
      return await run;
    } finally {
      if (this.verifications.get(key) === run) this.verifications.delete(key);
    }
  }

  private credential(user: GitLabUserDetails & { id: number; username: string }, token: OAuthTokenResponse, selector: string): GitLabUserCredential {
    return {
      gitlabUserId: user.id,
      username: user.username,
      name: user.name,
      email: user.email,
      avatarUrl: user.avatar_url,
      profileUrl: user.web_url,
      encryptedAccessToken: encrypt(token.access_token, this.requireKey()),
      encryptedRefreshToken: encrypt(token.refresh_token, this.requireKey()),
      accessTokenExpiresAt: expiresAt(token),
      scopes: scopes(token.scope),
      selectorHash: hash(selector),
    };
  }

  private async exchange(input: Record<string, string>): Promise<OAuthTokenResponse> {
    const response = await this.fetcher(new URL("/oauth/token", this.config.gitlabUrl), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.config.gitlabOAuthClientId ?? "",
        client_secret: this.config.gitlabOAuthClientSecret ?? "",
        ...input,
      }),
    });
    const token = await response.json() as Partial<OAuthTokenResponse> & { error?: string };
    if (!response.ok) throw new OAuthExchangeError(response.status, token.error);
    if (!token.access_token || !token.refresh_token || !token.expires_in) throw new Error("GitLab OAuth token response is incomplete");
    return token as OAuthTokenResponse;
  }

  private callbackUrl(): string {
    return new URL("/api/auth/gitlab/callback", this.config.publicBaseUrl).toString();
  }

  private assertEnabled(): void {
    if (!this.enabled) throw new Error("GitLab OAuth is not configured");
  }
}

/**
 * GitLab answers 404 for both "no such resource" and "you may not see it", so
 * 401/403/404 all mean "no access" (fail closed). Anything else — 5xx, a
 * network error — means the answer is unknown and must not be read as a denial.
 */
function accessLevelFromError(error: unknown): number | "unavailable" {
  if (error instanceof GitLabRequestError && [401, 403, 404].includes(error.statusCode)) return 0;
  return "unavailable";
}

export function hasWriteScope(user: Pick<AuthenticatedGitLabUser, "scopes">): boolean {
  return user.scopes.includes("api") && user.scopes.includes("write_repository");
}

export function hasReadScope(user: Pick<AuthenticatedGitLabUser, "scopes">): boolean {
  return user.scopes.includes("read_api") || user.scopes.includes("api");
}

export function oauthUserFromRequest(request: FastifyRequest): AuthenticatedGitLabUser | undefined {
  return (request as FastifyRequest & { gitlabUser?: AuthenticatedGitLabUser }).gitlabUser;
}

export function setOauthUser(request: FastifyRequest, user: AuthenticatedGitLabUser): void {
  (request as FastifyRequest & { gitlabUser?: AuthenticatedGitLabUser }).gitlabUser = user;
}

export function clearGitLabSessionCookie(request: FastifyRequest, reply: FastifyReply, config: AppConfig): void {
  reply.header("set-cookie", clearCookie(SESSION_COOKIE, request, config));
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function scopes(value?: string): string[] {
  return [...new Set((value ?? "").split(/[ ,]+/).filter(Boolean))];
}

function expiresAt(token: OAuthTokenResponse): string {
  return new Date(((token.created_at ?? Math.floor(Date.now() / 1000)) + token.expires_in) * 1000).toISOString();
}

function userFromCredential(credential: GitLabUserCredential, accessToken: string): AuthenticatedGitLabUser {
  return {
    id: credential.gitlabUserId,
    username: credential.username,
    name: credential.name,
    email: credential.email,
    avatarUrl: credential.avatarUrl,
    profileUrl: credential.profileUrl,
    scopes: credential.scopes,
    accessToken,
    accessTokenExpiresAt: credential.accessTokenExpiresAt,
  };
}

function safeReturnTo(value: string | undefined, gitlabUrl: string): string {
  if (!value || value.length > MAX_RETURN_TO_LENGTH || value.includes("\\")) return "/";
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  try {
    const target = new URL(value);
    const gitlab = new URL(gitlabUrl);
    return target.origin === gitlab.origin && !target.username && !target.password ? target.toString() : "/";
  } catch {
    return "/";
  }
}

function cookieValue(request: FastifyRequest, name: string): string | undefined {
  for (const pair of String(request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = pair.trim().split("=");
    if (key === name) return decodeURIComponent(value.join("="));
  }
  return undefined;
}

function cookie(name: string, value: string, request: FastifyRequest, config: AppConfig, maxAge?: number): string {
  return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/${secure(request, config) ? "; Secure" : ""}${maxAge ? `; Max-Age=${maxAge}` : ""}`;
}

function clearCookie(name: string, request: FastifyRequest, config: AppConfig): string {
  return `${name}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure(request, config) ? "; Secure" : ""}`;
}

function secure(_request: FastifyRequest, config: AppConfig): boolean {
  return new URL(config.publicBaseUrl).protocol === "https:";
}

function isPermanentAuthenticationError(error: unknown): boolean {
  // A missing key is an operator misconfiguration, never a reason to drop credentials.
  if (error instanceof MissingEncryptionKeyError) return false;
  return (error instanceof GitLabRequestError && error.statusCode === 401) ||
    (error instanceof OAuthExchangeError && error.errorCode === "invalid_grant") ||
    error instanceof InvalidCredentialError ||
    error instanceof IdentityChangedError;
}
