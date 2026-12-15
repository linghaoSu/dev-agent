import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * AES-256-GCM helpers shared by GitLab OAuth session tokens and encrypted agent
 * credential material. The ciphertext layout is `iv.tag.cipher` (base64url,
 * 12-byte IV) and must stay stable: stored credentials depend on it.
 */

export const MISSING_ENCRYPTION_KEY_MESSAGE =
  "token encryption key (GITLAB_USER_TOKEN_ENCRYPTION_KEY) is not configured";

/**
 * Distinct type so callers can tell "operator did not configure a key" apart from
 * "this ciphertext is broken" — the latter is a permanent per-credential error
 * that deletes the row, the former must never be treated that way.
 */
export class MissingEncryptionKeyError extends Error {}

/** Returns undefined when unset: there is no default key, absence is fail-closed. */
export function parseEncryptionKey(value: string | undefined): Buffer | undefined {
  if (!value) return undefined;
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== value) {
    throw new Error("GITLAB_USER_TOKEN_ENCRYPTION_KEY must be a Base64-encoded 32-byte value");
  }
  return decoded;
}

export function requireEncryptionKey(key: Buffer | undefined): Buffer {
  if (!key) throw new MissingEncryptionKeyError(MISSING_ENCRYPTION_KEY_MESSAGE);
  return key;
}

export function encrypt(value: string, key: Buffer | undefined, associatedData?: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", requireEncryptionKey(key), iv);
  if (associatedData) cipher.setAAD(associatedData);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64url")).join(".");
}

export function decrypt(value: string, key: Buffer | undefined, associatedData?: Buffer): string {
  const material = requireEncryptionKey(key);
  const [iv, tag, encrypted] = value.split(".").map((part) => Buffer.from(part ?? "", "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", material, iv!);
  if (associatedData) decipher.setAAD(associatedData);
  decipher.setAuthTag(tag!);
  return Buffer.concat([decipher.update(encrypted!), decipher.final()]).toString("utf8");
}
