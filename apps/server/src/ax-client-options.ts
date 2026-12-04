import type { AxClientOptions } from "../../../packages/runner/src/ax/client.ts";
import type { AppConfig } from "./config.ts";

type AxConfig = NonNullable<AppConfig["ax"]>;

/**
 * Guest router channel options. Refuses a config without an explicit Guest
 * authorization decision, so a hand-built config cannot open an
 * unauthenticated channel by omission. In mtls mode the channel is always TLS
 * with the client certificate; AX_INSECURE never downgrades it.
 */
export function axGuestClientOptions(ax: AxConfig, rpcTimeoutMs?: number): AxClientOptions {
  const timeout = rpcTimeoutMs === undefined ? {} : { rpcTimeoutMs };
  const auth = ax.guestAuth;
  if (auth?.mode === "mtls") {
    return { address: ax.guestAddress, insecure: false, certFile: auth.certFile, keyFile: auth.keyFile,
      ...(auth.caFile ? { caFile: auth.caFile } : {}), ...(auth.authority ? { authority: auth.authority } : {}), ...timeout };
  }
  if (auth?.mode === "isolated-network") return { address: ax.guestAddress, insecure: ax.insecure, ...timeout };
  throw new Error("AX Guest channel has no authorization mode; configure a client certificate or AX_GUEST_UNAUTHENTICATED");
}

/** Control-plane channel options; the client identity is optional there. */
export function axControlClientOptions(ax: AxConfig, rpcTimeoutMs?: number): AxClientOptions {
  return { address: ax.address, insecure: ax.insecure, ...(ax.controlTls ?? {}),
    ...(rpcTimeoutMs === undefined ? {} : { rpcTimeoutMs }) };
}

/** Startup warning text for the isolated-network escape hatch; undefined otherwise. */
export function axGuestAuthWarning(ax: AxConfig | undefined): string | undefined {
  if (ax?.guestAuth?.mode !== "isolated-network") return undefined;
  return `SECURITY WARNING: AX Guest channel is UNAUTHENTICATED (AX_GUEST_UNAUTHENTICATED=isolated-network${ax.insecure ? ", plaintext via AX_INSECURE" : ""}). ` +
    "Anything that can reach the AX Guest router can read sandbox credentials and control sandbox processes. " +
    "This is safe only if a NetworkPolicy lets nothing but this server reach the router and denies sandbox Pods; " +
    "configure AX_GUEST_CLIENT_CERT_FILE/AX_GUEST_CLIENT_KEY_FILE once the router enforces client certificates.";
}
