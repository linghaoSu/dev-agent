import { describe, expect, it } from "vitest";
import { parseTestEgressOrigins } from "../apps/server/src/project-test-egress.ts";

describe("project HTTPS test origins", () => {
  const test = "https://console.qa.172.16.176.14.nip.io:31212";
  it("normalizes DNS and the default port but preserves the target port", () => {
    expect(parseTestEgressOrigins([])).toEqual([]);
    expect(parseTestEgressOrigins([test, "HTTPS://QA.example.org:443/", "https://qa.example.org"]))
      .toEqual([test, "https://qa.example.org"]);
    expect(parseTestEgressOrigins([test], ["172.16.176.14"])).toBeUndefined();
    expect(parseTestEgressOrigins([test], ["api.172.16.176.14.sslip.io"])).toBeUndefined();
    expect(parseTestEgressOrigins(Array(9).fill(test))).toBeUndefined();
  });
  it.each([
    "http://app.example", "https://*.example.org", "https://alice:p@example.org", "https://qa.example:65536",
    "https://qa.example:0", "https://qa.example/a/..", "https://qa.example?", "https://qa.example#",
    "https://qa.example%2eorg", "https://qa.example.", "https://qa.example\n", "https://localhost",
    "https://kubernetes.default.svc", "https://metadata.google.internal", "https://169.254.169.254",
    "https://169.254.169.254.nip.io", "https://10-0-0-1.sslip.io", "https://127.0.0.1.nip.io",
    "https://100.100.100.200.nip.io", "https://127.0.0.1.10.0.0.2.nip.io", "https://[::1]",
    "https://0x7f000001", "https://api.openai.com", "https://registry.npmjs.org", "https://control.example:443",
  ])("rejects the entire update containing %s", (value) => {
    expect(parseTestEgressOrigins([test, value], ["CONTROL.example"])).toBeUndefined();
  });
});
