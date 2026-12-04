// Unit tests for scripts/e2e-redact-log.mjs — redacts the e2e server log that
// a failed e2e job prints and keeps as an artifact
// (scripts/e2e-collect-server-logs.sh).
import { describe, expect, it } from "vitest";

// @ts-expect-error -- plain .mjs script, outside the TS program; CI runs it with node.
import { redactLog } from "../scripts/e2e-redact-log.mjs";

describe("e2e server log redaction", () => {
  it("replaces the literal values of the e2e CI secrets", () => {
    const env = { E2E_DRIVER_TOKEN: "drv-0123456789", POSTGRES_PASSWORD_E2E: "pg-pass-xyz", OTHER: "keep-me-please" };
    const out = redactLog("driver drv-0123456789 db pg-pass-xyz other keep-me-please", env);
    expect(out).not.toContain("drv-0123456789");
    expect(out).not.toContain("pg-pass-xyz");
    expect(out).toContain("keep-me-please");
  });

  it("replaces token shapes, header values and URL credentials", () => {
    const raw = [
      "token glpat-abcdefghij1234567890",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
      "PRIVATE-TOKEN: plain-secret-value",
      "Authorization: Bearer opaque-bearer-value",
      '{"password":"hunter2-long"}',
      "postgresql://ci_agent_e2e:dbpass123@postgres:5432/ci_agent_e2e",
      "https://oauth2:oauthsecret@gitlab.example.com/x.git",
    ].join("\n");
    const out = redactLog(raw, {});
    for (const secret of [
      "glpat-abcdefghij1234567890",
      "eyJhbGciOiJIUzI1NiJ9",
      "c2lnbmF0dXJl",
      "plain-secret-value",
      "opaque-bearer-value",
      "hunter2-long",
      "dbpass123",
      "oauthsecret",
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("postgres:5432/ci_agent_e2e");
    expect(out).toContain("gitlab.example.com/x.git");
  });

  it("leaves ordinary log lines alone", () => {
    const line = '{"level":30,"msg":"webhook accepted","projectId":1002,"mergeRequestIid":12,"durationMs":10432}';
    expect(redactLog(line, {})).toBe(line);
  });
});
