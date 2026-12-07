import { createHmac } from "node:crypto";

const prefixLengths = [1, 4, 8] as const;
const tokenCharacters = /^[A-Za-z0-9_.-]+$/u;
const digestFormat = /^[a-f0-9]{64}$/u;
export const MAX_AX_SESSION_GIT_FINGERPRINTS = 32;

export interface AxGitFingerprint {
  length: number;
  prefixes: [string, string, string];
  digest: string;
}

function sessionFingerprintKey(key: Buffer, sessionId: string): Buffer {
  return createHmac("sha256", key).update("ci-agent:ax-session:git-redaction:v1\0").update(sessionId).digest();
}

function digest(key: Buffer, input: string): string {
  return createHmac("sha256", key).update(input).digest("hex");
}

export function fingerprintAxGitCredential(key: Buffer, sessionId: string, value: string): AxGitFingerprint | undefined {
  if (value.length < 12 || value.length > 256 || !tokenCharacters.test(value)) return undefined;
  const secret = sessionFingerprintKey(key, sessionId);
  const prefix = (length: number) => digest(secret, value.slice(0, length));
  return { length: value.length, prefixes: [prefix(1), prefix(4), prefix(8)], digest: digest(secret, value) };
}

export function readAxGitFingerprints(value: unknown): AxGitFingerprint[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_AX_SESSION_GIT_FINGERPRINTS ||
      value.some((entry: Partial<AxGitFingerprint> | null) => !entry || !Number.isInteger(entry.length) ||
        entry.length! < 12 || entry.length! > 256 || !Array.isArray(entry.prefixes) || entry.prefixes.length !== 3 ||
        !entry.prefixes.every(hash => typeof hash === "string" && digestFormat.test(hash)) ||
        typeof entry.digest !== "string" || !digestFormat.test(entry.digest))) {
    throw new Error("Invalid AX Session Git redaction fingerprints");
  }
  return value;
}

export type AxGitMatch = (text: string, offset: number, final: boolean) => number | "partial";

/** A short keyed prefix identifies candidate tails without retaining ordinary
 * output until the end of a long token. Full matches require the whole digest. */
export function matchAxGitFingerprints(key: Buffer, sessionId: string, fingerprints: AxGitFingerprint[]): AxGitMatch {
  const secret = sessionFingerprintKey(key, sessionId);
  const prefixes = new Map<string, string>();
  const lookup = (text: string) => {
    const cached = prefixes.get(text);
    if (cached !== undefined) return cached;
    const hash = digest(secret, text);
    if (text.length <= 8 && prefixes.size < 1024) prefixes.set(text, hash);
    return hash;
  };
  const groups = new Map<string, Array<readonly (readonly [number, string])[]>>();
  for (const fingerprint of [...fingerprints].sort((left, right) => right.length - left.length)) {
    const group = groups.get(fingerprint.prefixes[0]) ?? [];
    group.push([[prefixLengths[1], fingerprint.prefixes[1]], [prefixLengths[2], fingerprint.prefixes[2]],
      [fingerprint.length, fingerprint.digest]]);
    groups.set(fingerprint.prefixes[0], group);
  }
  return (text, offset, final) => {
    const first = text[offset];
    if (!groups.size || !first || !tokenCharacters.test(first)) return 0;
    for (const candidate of groups.get(lookup(first)) ?? []) {
      let matches = true;
      for (const [length, expected] of candidate) {
        const fragment = text.slice(offset, offset + length);
        if (!tokenCharacters.test(fragment)) { matches = false; break; }
        if (fragment.length < length) {
          if (!final) return "partial";
          matches = false;
          break;
        }
        if (lookup(fragment) !== expected) { matches = false; break; }
      }
      if (matches) return candidate.at(-1)![0];
    }
    return 0;
  };
}

export function redactAxGitFingerprints(text: string, match: AxGitMatch): string {
  let clean = "", start = 0;
  for (let offset = 0; offset < text.length; offset++) {
    const length = match(text, offset, true);
    if (typeof length !== "number" || !length) continue;
    clean += text.slice(start, offset) + "[REDACTED]";
    start = offset + length;
    offset = start - 1;
  }
  return clean + text.slice(start);
}
