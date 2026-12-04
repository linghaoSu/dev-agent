import { describe, expect, it } from "vitest";
import {
  MISSING_ENCRYPTION_KEY_MESSAGE,
  MissingEncryptionKeyError,
  decrypt,
  encrypt,
  parseEncryptionKey,
  requireEncryptionKey,
} from "../apps/server/src/token-cipher.ts";

const KEY = Buffer.alloc(32, 7);
const KEY_BASE64 = KEY.toString("base64");
// Produced by the pre-#82 implementation: locks the ciphertext layout so stored
// encryptedAccessToken/encryptedRefreshToken rows stay decryptable.
const LEGACY_CIPHERTEXT = "kPvoo3RcywoBns0L.n5ZOUNsy-5MEGvFqGfQRDQ.bK7FXLCi5VACZX9ZP32Mb_9D";

describe("token cipher", () => {
  it("returns no key at all when the encryption key is unset", () => {
    expect(parseEncryptionKey(undefined)).toBeUndefined();
    expect(parseEncryptionKey("")).toBeUndefined();
  });

  it("rejects non-canonical and incorrectly sized keys", () => {
    for (const value of [
      "secret",
      Buffer.alloc(31, 7).toString("base64"),
      Buffer.alloc(33, 7).toString("base64"),
      KEY.toString("base64url"),
    ]) {
      expect(() => parseEncryptionKey(value)).toThrow("GITLAB_USER_TOKEN_ENCRYPTION_KEY must be a Base64-encoded 32-byte value");
    }
  });

  it("parses a canonical Base64 32-byte key", () => {
    expect(parseEncryptionKey(KEY_BASE64)?.equals(KEY)).toBe(true);
  });

  it("fails closed for every entry point when no key is configured", () => {
    expect(() => requireEncryptionKey(undefined)).toThrow(MissingEncryptionKeyError);
    expect(() => requireEncryptionKey(undefined)).toThrow(MISSING_ENCRYPTION_KEY_MESSAGE);
    expect(() => encrypt("value", undefined)).toThrow(MissingEncryptionKeyError);
    expect(() => encrypt("value", undefined)).toThrow("GITLAB_USER_TOKEN_ENCRYPTION_KEY");
    expect(() => decrypt(LEGACY_CIPHERTEXT, undefined)).toThrow(MissingEncryptionKeyError);
    expect(() => decrypt(LEGACY_CIPHERTEXT, undefined)).toThrow("GITLAB_USER_TOKEN_ENCRYPTION_KEY");
    expect(requireEncryptionKey(KEY)).toBe(KEY);
  });

  it("round-trips with a fresh IV per call", () => {
    const first = encrypt("plain-access-token", KEY);
    const second = encrypt("plain-access-token", KEY);
    expect(first).not.toBe(second);
    expect(decrypt(first, KEY)).toBe("plain-access-token");
    expect(decrypt(second, KEY)).toBe("plain-access-token");
  });

  it("keeps the stored ciphertext layout decryptable", () => {
    expect(decrypt(LEGACY_CIPHERTEXT, KEY)).toBe("plain-access-token");
    const parts = encrypt("plain-access-token", KEY).split(".");
    expect(parts).toHaveLength(3);
    expect(Buffer.from(parts[0]!, "base64url")).toHaveLength(12);
    expect(Buffer.from(parts[1]!, "base64url")).toHaveLength(16);
  });

  it("rejects tampered ciphertext", () => {
    const parts = LEGACY_CIPHERTEXT.split(".");
    const tampered = [parts[0], parts[1], `${parts[2]!.slice(0, -1)}${parts[2]!.endsWith("A") ? "B" : "A"}`].join(".");
    expect(() => decrypt(tampered, KEY)).toThrow();
  });

  it("never puts the key material in an error message", () => {
    try {
      encrypt("value", undefined);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain(KEY_BASE64);
    }
  });
});
