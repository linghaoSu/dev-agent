import { CODEX_LIVE_AUTH_REFRESHED_MARKER, CODEX_LIVE_AUTH_REJECTED_EXIT } from "@ci-agent/runner";
import { AUTH_VERIFICATION_CODE_TEXT, type AuthVerificationCode, type ProbeResult } from "./auth-sources.ts";
import type { AuthConfigurableAgent } from "./agent-auth.ts";
import { MIGRATED_COPILOT_LABEL, MIGRATION_PENDING_CUTOVER } from "./credential-migration.ts";
import { isCustomProviderMethod } from "./custom-provider.ts";
import { AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC } from "./credential-system-fallback.ts";
import type { AgentCredentialRecord, AgentCredentialStore } from "./store.ts";

/**
 * Verification driven by a credential row rather than by the deployment-global
 * agent directory. Everything here is injectable so the probe, the clock and
 * the fingerprint sampler can be exercised without a container: the module owns
 * the ORDER of those steps (sample → probe → sample → compare-and-swap), which
 * is the part that decides whether a verdict may be attributed to the secret
 * still on disk.
 */

/**
 * Structural reasons a probe cannot run at all, mapped to an HTTP status by the
 * caller. Distinct from a `ProbeResult` failure: nothing was tried.
 */
export type CredentialProbeRefusal =
  /** Nothing to probe: a non-copilot row without a directory, or a copilot row with no material of its own. */
  | "not_verifiable"
  /** The owner (or an operator) took this credential out of service. */
  | "disabled"
  /**
   * This deployment cannot start a probe container at all (no
   * CREDENTIALS_ROOT_HOST, or a runner without `checkAuth`). A deployment
   * configuration problem must never be written onto the row as a failed
   * verdict: `verifiedOk=false` is indistinguishable from a broken secret to
   * everything downstream, and the only way back would be a successful probe
   * this deployment cannot run.
   */
  | "runner_unavailable";

export class CredentialProbeRefusedError extends Error {
  constructor(readonly refusal: CredentialProbeRefusal, message: string) {
    super(message);
    this.name = "CredentialProbeRefusedError";
  }
}

/**
 * Is this copilot row the deployment-level one the startup migration
 * (`credential-migration.ts`) registered from the global `github-copilot.json`?
 *
 * The test is the reserved label: `http/credentials.ts` (POST and PATCH) and
 * `http/copilot-credentials.ts` all refuse it, which is what turns "guess by
 * label pattern" into a contract — without those three gates a user could mint
 * the label and borrow the deployment's token.
 *
 * Note for the callers: the migration row carries its OWN ciphertext, so it is
 * verifiable like any other copilot row. Every caller below pairs this test
 * with `encryptedMaterial === undefined`, which means the console's
 * 「只读（不可验证）」badge and the personal page's「由迁移导入，不支持自助验证」
 * branch stay unreachable — deliberately, since labelling a verifiable row
 * "not verifiable" would be a factual error. They wait for a genuinely
 * material-less deployment-level row (P4-3); if P4-3 does not mint one, both
 * branches should be deleted rather than kept as dead code.
 */
export function isDeploymentLevelCopilotRow(credential: AgentCredentialRecord): boolean {
  return credential.method === "copilot" && credential.label === MIGRATED_COPILOT_LABEL;
}

export interface CredentialVerifyOutcome {
  /** The verdict as written back to the credential row. */
  verified: { ok: boolean; at: string; code: AuthVerificationCode; message: string };
  /**
   * Probe output, returned ONLY to the user who triggered this run — never
   * persisted, never logged, never put in an audit event. Already redacted of
   * every token value found in the credential directory.
   */
  detail?: string;
  /** false when the verdict was discarded because the credential changed underneath it. */
  persisted: boolean;
}

export interface CredentialAuthProbeDeps {
  store: Pick<AgentCredentialStore, "updateCredential" | "getCredential">;
  /** Native probe: a throwaway container mounting only this credential's directory. */
  probeNative: (credential: AgentCredentialRecord, storageDir: string) => Promise<ProbeResult>;
  /** Copilot probe: a forced bearer exchange, with the row's own material when it has any. */
  probeCopilot: (credential: AgentCredentialRecord) => Promise<ProbeResult>;
  /** Custom provider probe: fetches and validates its model catalog. */
  probeProvider?: (credential: AgentCredentialRecord) => Promise<ProbeResult>;
  /** Current fingerprint of the credential directory, sampled before and after the probe. */
  fingerprint: (storageDir: string, agent: AuthConfigurableAgent) => Promise<string>;
  /**
   * Token literals to strip from `detail`. Redaction is a guarantee of this
   * function, not a discipline every caller has to remember, so the default is
   * wired here rather than at each call site.
   */
  redactTokens?: (storageDir: string, agent: AuthConfigurableAgent) => Promise<string[]>;
  now?: () => Date;
}

/** The live check's refresh marker line; global, so it can also be stripped from a detail. */
export const CODEX_LIVE_AUTH_REFRESHED_LINE = new RegExp(`${CODEX_LIVE_AUTH_REFRESHED_MARKER} ([0-9a-f]{64}) ([0-9a-f]{64})\\s*`, "g");

/**
 * Verdict of a live auth check (`buildLiveAuthCheckCommand`) from its exit
 * status and stdout. Only the script's own refusal status means the provider
 * said no: any other failure — node missing, a sandbox that never ran the
 * script, a network error — is no verdict, and must not read as 凭证被上游拒绝.
 */
export function liveAuthProbeResult(exitCode: number, stdout: string): ProbeResult {
  const marker = [...stdout.matchAll(CODEX_LIVE_AUTH_REFRESHED_LINE)].at(-1);
  const code: AuthVerificationCode = exitCode === 0 ? "ok"
    : exitCode === CODEX_LIVE_AUTH_REJECTED_EXIT ? "exit_nonzero" : "upstream_unconfirmed";
  return { ok: exitCode === 0, code, ...(marker ? { refreshed: { from: marker[1]!, to: marker[2]! } } : {}) };
}

/**
 * Operator-facing text for a stored verification code. `verificationCode` is
 * typed `string` on the record because migrated rows can carry values from
 * outside the closed vocabulary, so indexing the table directly would render a
 * blank cell; this always answers with something.
 */
export function verificationTextFor(code: string): string {
  return AUTH_VERIFICATION_CODE_TEXT[code as AuthVerificationCode] ?? "验证状态未知";
}

/**
 * Clears the three verification columns together — a verdict describes the
 * secret that produced it and must not outlive it.
 *
 * `fingerprint` has no default on purpose: the caller must say whether the
 * directory now holds new material (pass its fingerprint) or is gone (`null`).
 * An update that does NOT touch the credential files (renaming a label,
 * lifting `disabledReason`) must not call this at all — the verdict still holds.
 */
export async function clearCredentialVerification(
  store: Pick<AgentCredentialStore, "updateCredential">,
  id: string,
  options: { fingerprint: string | null },
): Promise<void> {
  await store.updateCredential(id, {
    verifiedOk: null,
    verifiedAt: null,
    verificationCode: null,
    fingerprint: options.fingerprint,
  });
}

/**
 * Does this `disabledReason` actually take the row out of service?
 *
 * `migration_pending_cutover` does not: the startup migration mints the
 * deployment-level copilot row with it purely to keep the row out of credential
 * resolution until P3-4 retires the file gate. The secret behind it is the one
 * the deployment is using right now, so "is it still valid" is a question an
 * admin must be able to ask — and the answer is the entire point of offering
 * verification on that row. Confirmed backend stops without auth sync also
 * permit a new native probe; only a passing verdict re-enables that row.
 */
export function blocksVerification(disabledReason: string | undefined): boolean {
  return disabledReason !== undefined && disabledReason !== MIGRATION_PENDING_CUTOVER
    && disabledReason !== AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC;
}

export async function runCredentialAuthProbe(
  credential: AgentCredentialRecord,
  deps: CredentialAuthProbeDeps,
): Promise<CredentialVerifyOutcome> {
  if (blocksVerification(credential.disabledReason) || (credential.disabledReason === AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC
    && (!credential.agent || (credential.method !== "oauth" && credential.method !== "apikey")))) {
    throw new CredentialProbeRefusedError("disabled", `credential ${credential.id} is disabled`);
  }
  const at = (deps.now?.() ?? new Date()).toISOString();

  if (credential.method === "copilot") {
    // A row carrying its own ciphertext verifies against THAT token (P3-1:
    // `probeCopilot` performs a forced exchange with the row's own material).
    // A row without ciphertext has nothing of its own to test: either it is a
    // pending device flow, or its material was cleared. Running the global
    // exchange for it would stamp 已验证 using the deployment's
    // github-copilot.json — somebody else's token — and a false 已验证 is
    // harder to notice than a refusal. The deployment-level migration row is
    // the one exception, and `probeCopilot` owns that distinction (it alone
    // knows which rows the migration produced).
    if (credential.encryptedMaterial === undefined && !isDeploymentLevelCopilotRow(credential)) {
      throw new CredentialProbeRefusedError(
        "not_verifiable",
        `copilot credential ${credential.id} carries no material of its own and cannot be verified`,
      );
    }
    const result = await deps.probeCopilot(credential);
    await deps.store.updateCredential(credential.id, {
      verifiedOk: result.ok,
      verifiedAt: at,
      verificationCode: result.code,
    });
    // The exchange talks to GitHub, not to a runner container: its message is
    // an HTTP status or a network error, and without it "交换失败" is the whole
    // diagnosis the owner gets. There is no credential directory here to
    // sample token literals from, so the redaction pass native probes get does
    // not apply — `probeCopilot` owns keeping the token out of its own detail.
    return outcomeFrom(result, at, true, result.detail);
  }

  if (isCustomProviderMethod(credential.method)) {
    if (!credential.encryptedMaterial || !deps.probeProvider) {
      throw new CredentialProbeRefusedError("not_verifiable", `custom provider credential ${credential.id} cannot be verified`);
    }
    const result = await deps.probeProvider(credential);
    await deps.store.updateCredential(credential.id, {
      verifiedOk: result.ok,
      verifiedAt: at,
      verificationCode: result.code,
    });
    return outcomeFrom(result, at, true, result.detail);
  }

  const { storageDir } = credential;
  const agent = credential.agent;
  if (!storageDir || !agent) {
    throw new CredentialProbeRefusedError(
      "not_verifiable",
      `credential ${credential.id} has no credential directory to probe`,
    );
  }
  const probeAgent = agent as AuthConfigurableAgent;

  const before = await deps.fingerprint(storageDir, probeAgent);
  const result = await deps.probeNative(credential, storageDir);
  if (result.code === "runner_unavailable") {
    // Checked before any write-back, and before `before`/`after` are even
    // compared: no container ran, so there is no verdict about this secret to
    // record. Falling through would stamp the row with the deployment's
    // missing runner configuration.
    throw new CredentialProbeRefusedError(
      "runner_unavailable",
      `deployment cannot probe credential ${credential.id}`,
    );
  }
  const tokens = await (deps.redactTokens ?? (async () => []))(storageDir, probeAgent);
  const detail = redact(result.detail, tokens);
  const after = await deps.fingerprint(storageDir, probeAgent);

  // A live check may refresh the login itself (Codex rotates its refresh token
  // on use) and that write is synced back, so the file changed exactly from
  // what the probe started with to what it ended with still carries this
  // verdict. Any other change means somebody else wrote the credential.
  const ownRefresh = result.refreshed?.from === before && result.refreshed.to === after;
  if (after !== before && !ownRefresh) {
    return changedOutcome(at, detail);
  }
  // Compare-and-swap on the row itself, not just on the directory: a concurrent
  // save writes new files AND clears these columns, and either half may land
  // inside our window. Re-reading the row means a stale verdict can never
  // overwrite the null a save just wrote. The write below passes the same row
  // as a guard, so an owner disable landing after this read is not undone.
  const fresh = await deps.store.getCredential(credential.id);
  // The AX writeback of that refresh already moved the row to the new
  // fingerprint (clearing the old verdict); that row is the one to guard on.
  const expected = fresh?.fingerprint === (credential.fingerprint ?? undefined) ? credential
    : ownRefresh && fresh?.fingerprint === after ? fresh : undefined;
  if (!expected) {
    return changedOutcome(at, detail);
  }
  const updated = await deps.store.updateCredential(credential.id, {
    verifiedOk: result.ok,
    verifiedAt: at,
    verificationCode: result.code,
    fingerprint: after,
    ...(result.ok && credential.disabledReason === AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC ? { disabledReason: null } : {}),
  }, expected);
  return updated ? outcomeFrom(result, at, true, detail) : changedOutcome(at, detail);
}

function changedOutcome(at: string, detail: string | undefined): CredentialVerifyOutcome {
  return outcomeFrom({ ok: false, code: "credential_changed" }, at, false, detail);
}

function outcomeFrom(
  result: Pick<ProbeResult, "ok" | "code">,
  at: string,
  persisted: boolean,
  detail: string | undefined,
): CredentialVerifyOutcome {
  return {
    verified: { ok: result.ok, at, code: result.code, message: verificationTextFor(result.code) },
    ...(detail ? { detail } : {}),
    persisted,
  };
}

function redact(detail: string | undefined, tokens: readonly string[]): string | undefined {
  if (!detail) return undefined;
  // Longest first, so replacing a short token that prefixes a longer one does
  // not leave the longer one's tail in the clear.
  return [...tokens].sort((a, b) => b.length - a.length)
    .reduce((text, token) => (token ? text.split(token).join("***") : text), detail);
}
