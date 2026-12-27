import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Prisma, type PrismaClient } from "@prisma/client";

import type { AppConfig } from "../../config.ts";
import { credentialServerDir } from "../../credential-dirs.ts";
import { credentialFingerprintForDir } from "../../credential-storage.ts";
import { writeSecretFile } from "../../file-write-queue.ts";
import { readPrivateSourceFile } from "../../private-source-file.ts";
import { nativeCredentialKey } from "../../runtime/native-credential-key.ts";
import type { AgentCredentialRecord, AgentCredentialStore } from "../../store.ts";

const TOKEN_URL = "https://auth.openai.com/oauth/token";
// Public OAuth client ID of the pinned stock Codex CLI; older auth files omit provenance.
const CODEX_CLIENT = "app_EMoamEEZ73f0CkXaXp7hrann";
const MINUTE = 60_000;
// Allow one fresh connection after a connect timeout, plus time for the response.
const EXCHANGE_MS = 25_000;

type NativeAuth = Record<string, unknown> & {
  tokens: Record<string, unknown> & { access_token: string; refresh_token: string; account_id?: string };
};

// Only fixed categories cross into gateway diagnostics. Never retain refresh bodies or exceptions.
export type OAuthDenial = "oauth_material_unavailable" | "oauth_refresh_unavailable" | "oauth_credential_changed"
  | "oauth_issuer_mismatch" | "oauth_refresh_rejected" | "oauth_refresh_http_error" | "oauth_refresh_invalid"
  | "oauth_refresh_timeout" | "oauth_refresh_failed" | "oauth_writer_busy" | "oauth_no_valid_bearer";
type RefreshOutcome = NativeAuth | OAuthDenial | undefined;

export interface NativeCodexModelAuthorization {
  bearer: string;
  /** Absolute deadline of this bearer. A connection retry can cross it. */
  expiresAt?: number;
  accountId?: string;
  refreshAfterUnauthorized?: (denied?: (reason: OAuthDenial) => void) => Promise<NativeCodexModelAuthorization | undefined>;
}

function headerToken(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,16384}$/.test(value);
}

async function readAuth(dir: string): Promise<NativeAuth | undefined> {
  const bytes = await readPrivateSourceFile(dir, "auth.json");
  if (!bytes) return;
  const auth = JSON.parse(bytes.toString()) as NativeAuth | null;
  if (!auth?.tokens || (auth.auth_mode !== undefined && auth.auth_mode !== "chatgpt") ||
      !headerToken(auth.tokens.access_token) || !headerToken(auth.tokens.refresh_token)) return;
  return auth;
}

function jwtExpiry(token: string): number | undefined {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as { exp?: unknown };
    return typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp * 1000 : undefined;
  } catch { return undefined; }
}

function expiresAt(auth: NativeAuth): number {
  const expires = jwtExpiry(auth.tokens.access_token);
  if (expires !== undefined) return expires;
  const refresh = typeof auth.last_refresh === "string" ? Date.parse(auth.last_refresh) : NaN;
  return Number.isFinite(refresh) ? refresh + 8 * 24 * 60 * MINUTE : 0;
}

function authorization(auth: NativeAuth | undefined): NativeCodexModelAuthorization | undefined {
  if (!auth) return;
  const deadline = expiresAt(auth);
  if (deadline <= Date.now()) return;
  const accountId = auth.tokens.account_id;
  return { bearer: auth.tokens.access_token, expiresAt: deadline, ...(headerToken(accountId) ? { accountId } : {}) };
}

function connectTimeout(error: unknown): boolean {
  return (error as { cause?: { code?: unknown } } | null)?.cause?.code === "UND_ERR_CONNECT_TIMEOUT";
}

function refreshBusy() {
  return Object.assign(new Error("Native Codex OAuth refresh is already in progress"), { code: "credential_in_use" });
}

async function withNativeRefresh<T>(db: PrismaClient, key: string, exchange: () => Promise<T>): Promise<T> {
  try {
    return await db.$transaction(async tx => {
      if (await tx.axCredentialReservation.findUnique({ where: { key }, select: { key: true } })) throw refreshBusy();
      // Reserve the existing writer key only within this transaction. Session
      // and login writers share the unique index; a crash rolls the row back.
      await tx.axCredentialReservation.create({ data: { key, taskId: `manual-gateway-${randomUUID()}`, attemptId: "manual" } });
      const result = await exchange();
      await tx.axCredentialReservation.delete({ where: { key } });
      return result;
    }, { timeout: EXCHANGE_MS + 5_000 });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw refreshBusy();
    throw error;
  }
}

export function createNativeCodexModelAuthorization(deps: {
  config: Pick<AppConfig, "credentialsRoot">;
  store: Pick<AgentCredentialStore, "getCredential" | "updateCredential">;
  db?: PrismaClient;
  fetcher: typeof fetch;
}) {
  const pending = new Map<string, { promise: Promise<RefreshOutcome>; rejectedBearer?: string }>();

  async function renew(credential: AgentCredentialRecord, dir: string, original: NativeAuth, rejectedBearer?: string): Promise<RefreshOutcome> {
    if (!deps.db) return "oauth_refresh_unavailable";
    return withNativeRefresh<RefreshOutcome>(deps.db, nativeCredentialKey("codex", credential.id), async () => {
      const current = await deps.store.getCredential(credential.id);
      if (!current || current.disabledReason !== undefined || current.agent !== "codex" || current.method !== "oauth" ||
          current.storageDir !== credential.storageDir) return "oauth_credential_changed";
      const auth = await readAuth(dir);
      if (!auth || auth.tokens.refresh_token !== original.tokens.refresh_token) return auth;
      if (rejectedBearer
        ? (auth.tokens.access_token !== rejectedBearer && expiresAt(auth) > Date.now() + MINUTE)
        : expiresAt(auth) > Date.now() + MINUTE) return auth;

      const provenance = auth.tokens.oauth_provenance as { issuer?: string; client_id?: string } | undefined;
      if (provenance?.issuer && provenance.issuer.replace(/\/$/, "") !== "https://auth.openai.com") return "oauth_issuer_mismatch";
      const clientId = headerToken(provenance?.client_id) ? provenance.client_id : CODEX_CLIENT;
      const signal = AbortSignal.timeout(EXCHANGE_MS);
      const send = () => deps.fetcher(TOKEN_URL, { method: "POST", redirect: "error",
        headers: { "content-type": "application/json" }, signal,
        body: JSON.stringify({ grant_type: "refresh_token", client_id: clientId, refresh_token: auth.tokens.refresh_token }) });
      let next: { access_token?: unknown; refresh_token?: unknown; id_token?: unknown };
      try {
        const response = await send().catch((error: unknown) => {
          // Only retry before a connection was established. A lost response
          // may mean the issuer has already rotated this refresh token.
          if (signal.aborted || !connectTimeout(error)) throw error;
          return send();
        });
        if (!response.ok) return [400, 401, 403].includes(response.status) ? "oauth_refresh_rejected" : "oauth_refresh_http_error";
        next = await response.json();
      } catch (error) {
        if (signal.aborted || connectTimeout(error)) return "oauth_refresh_timeout";
        throw error;
      }
      if (!headerToken(next.access_token)) return "oauth_refresh_invalid";
      const refreshed: NativeAuth = { ...auth, last_refresh: new Date().toISOString(), tokens: {
        ...auth.tokens, access_token: next.access_token,
        ...(headerToken(next.refresh_token) ? { refresh_token: next.refresh_token } : {}),
        ...(headerToken(next.id_token) ? { id_token: next.id_token } : {}),
      } };
      await writeSecretFile(path.join(dir, "auth.json"), JSON.stringify(refreshed));
      await deps.store.updateCredential(credential.id, { fingerprint: await credentialFingerprintForDir(dir, "codex") }, current);
      return refreshed;
    });
  }

  async function runRefresh(credential: AgentCredentialRecord, dir: string, auth: NativeAuth, rejectedBearer?: string): Promise<RefreshOutcome> {
    let entry = pending.get(credential.id);
    if (entry && rejectedBearer && entry.rejectedBearer !== rejectedBearer) {
      await entry.promise.catch(() => undefined);
      const latest = await readAuth(dir);
      if (latest && latest.tokens.access_token !== rejectedBearer && authorization(latest)) return latest;
      entry = pending.get(credential.id);
    }
    if (!entry) {
      const promise = (async (): Promise<RefreshOutcome> => {
        for (let attempt = 0; ; attempt++) {
          try {
            // A native writer can release its reservation without rotating.
            // Reacquire and recheck the stored generation before exchanging.
            return await renew(credential, dir, auth, rejectedBearer);
          } catch (error) {
            if ((error as { code?: string } | null)?.code !== "credential_in_use") return "oauth_refresh_failed";
            if (attempt >= 40) return "oauth_writer_busy";
            await sleep(250);
            const latest = await readAuth(dir);
            if (latest?.tokens.access_token !== (rejectedBearer ?? auth.tokens.access_token) && authorization(latest)) return latest;
          }
        }
      })().finally(() => {
        if (pending.get(credential.id)?.promise === promise) pending.delete(credential.id);
      });
      entry = { promise, rejectedBearer };
      pending.set(credential.id, entry);
    }
    return entry.promise;
  }

  const withUnauthorizedRefresh = (
    credential: AgentCredentialRecord,
    dir: string,
    auth: NativeAuth | undefined,
  ): NativeCodexModelAuthorization | undefined => {
    const active = authorization(auth);
    if (!active) return;
    const rejectedBearer = active.bearer;
    return {
      ...active,
      async refreshAfterUnauthorized(denied?: (reason: OAuthDenial) => void): Promise<NativeCodexModelAuthorization | undefined> {
        const current = await readAuth(dir);
        if (!current) {
          denied?.("oauth_material_unavailable");
          return;
        }
        if (current.tokens.access_token !== rejectedBearer) {
          const rotated = authorization(current);
          if (rotated) return rotated;
        }
        const result = await runRefresh(credential, dir, current, rejectedBearer);
        if (typeof result === "string") {
          denied?.(result);
          return;
        }
        const refreshed = authorization(result);
        if (!refreshed || refreshed.bearer === rejectedBearer) {
          denied?.(result ? "oauth_no_valid_bearer" : "oauth_material_unavailable");
          return;
        }
        return refreshed;
      },
    };
  };

  const authorize = async (credential: AgentCredentialRecord, denied?: (reason: OAuthDenial) => void): Promise<NativeCodexModelAuthorization | undefined> => {
    const dir = credentialServerDir(deps.config, credential.storageDir ?? credential.id);
    const auth = await readAuth(dir);
    if (!auth) {
      denied?.("oauth_material_unavailable");
      return;
    }
    if (expiresAt(auth) > Date.now() + MINUTE) return withUnauthorizedRefresh(credential, dir, auth);
    const exchange = runRefresh(credential, dir, auth);
    const active = withUnauthorizedRefresh(credential, dir, auth);
    if (active) {
      // The HTTP request can use a still-valid bearer while renewal settles.
      void exchange.catch(() => undefined);
      return active;
    }
    const result = await exchange;
    if (typeof result === "string") {
      denied?.(result);
      return;
    }
    const refreshed = withUnauthorizedRefresh(credential, dir, result);
    if (!refreshed) denied?.(result ? "oauth_no_valid_bearer" : "oauth_material_unavailable");
    return refreshed;
  };
  // Docker callers already pass a task scope as their second argument.
  return Object.assign((credential: AgentCredentialRecord) => authorize(credential), { withDiagnostics: authorize });
}
