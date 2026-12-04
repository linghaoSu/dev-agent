import { describe, expect, it } from "vitest";

import {
  DEFAULT_CREDENTIALS_ROOT,
  InvalidCredentialStorageDirError,
  assertCredentialStorageDir,
  credentialHostDir,
  credentialServerDir,
} from "../apps/server/src/credential-dirs.ts";

const INVALID_DIRS = [
  "",
  ".",
  "..",
  "a/b",
  "a\\b",
  "../x",
  "x/../../etc",
  "a b",
  "a.b",
  "%2e%2e",
  "clx ",
];

describe("credential directories", () => {
  it("joins a valid storage dir under the configured server root", () => {
    expect(credentialServerDir({ credentialsRoot: "/run/secrets/credentials" }, "clx123abc")).toBe(
      "/run/secrets/credentials/clx123abc",
    );
  });

  it("falls back to the default root when credentialsRoot is unset", () => {
    expect(credentialServerDir({}, "clx1")).toBe(`${DEFAULT_CREDENTIALS_ROOT}/clx1`);
  });

  it("returns the storage dir unchanged, without trimming or normalising", () => {
    expect(assertCredentialStorageDir("clx1")).toBe("clx1");
  });

  it("joins the host path when CREDENTIALS_ROOT_HOST is configured", () => {
    expect(
      credentialHostDir({ credentialsRootHost: "/opt/fe-agent/secrets/credentials" }, "clx123abc"),
    ).toBe("/opt/fe-agent/secrets/credentials/clx123abc");
  });

  it("returns undefined when no host root is configured", () => {
    expect(credentialHostDir({}, "clx1")).toBeUndefined();
  });

  it.each(INVALID_DIRS)("rejects %j as a storage dir", (storageDir) => {
    expect(() => assertCredentialStorageDir(storageDir)).toThrow(InvalidCredentialStorageDirError);
    expect(() => credentialServerDir({ credentialsRoot: "/x" }, storageDir)).toThrow(
      InvalidCredentialStorageDirError,
    );
  });

  it("validates the storage dir even when the host root is unset", () => {
    // Otherwise a dev box without CREDENTIALS_ROOT_HOST would silently skip the check.
    expect(() => credentialHostDir({}, "..")).toThrow(InvalidCredentialStorageDirError);
  });

  it("always builds host paths with POSIX separators", () => {
    const dir = credentialHostDir({ credentialsRootHost: "/opt/fe-agent/secrets/credentials" }, "clx1");
    expect(dir).not.toContain("\\");
  });

  it("keeps every result inside the root", () => {
    for (const storageDir of ["clx1", "A-Z_0-9", "abc-def_123"]) {
      expect(credentialServerDir({ credentialsRoot: "/root" }, storageDir)).toBe(`/root/${storageDir}`);
      expect(credentialHostDir({ credentialsRootHost: "/hostroot" }, storageDir)).toBe(
        `/hostroot/${storageDir}`,
      );
    }
  });
});
