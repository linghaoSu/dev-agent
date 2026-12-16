import { describe, expect, it } from "vitest";
import { parseTestEgressOrigins } from "../apps/server/src/project-test-egress.ts";

describe("project HTTP and HTTPS test origins", () => {
  const test = "https://console.qa.172.16.246.71.nip.io:31212";
  it("normalizes DNS and the default port but preserves the target port", () => {
    expect(parseTestEgressOrigins([])).toEqual([]);
    expect(parseTestEgressOrigins([test, "HTTPS://QA.example.org:443/", "https://qa.example.org"]))
      .toEqual([test, "https://qa.example.org"]);
    expect(parseTestEgressOrigins([test], ["172.16.246.71"])).toBeUndefined();
    expect(parseTestEgressOrigins([test], ["api.172.16.246.71.sslip.io"])).toBeUndefined();
    expect(parseTestEgressOrigins(Array(9).fill(test))).toBeUndefined();
  });
  it("uses one complete leftmost label and rejects overlapping destinations", () => {
    expect(parseTestEgressOrigins(["*.Example.test:443", "HTTP://*.example.test:80/", "http://qa.example.test:8443"]))
      .toEqual(["https://*.example.test", "http://*.example.test", "http://qa.example.test:8443"]);
    expect(parseTestEgressOrigins(["*.example.test"], ["gitlab.example.test"])).toBeUndefined();
    expect(parseTestEgressOrigins(["http://*.example.test:443", "https://qa.example.test"])).toBeUndefined();
    expect(parseTestEgressOrigins(["https://qa.example.test", "http://qa.example.test:443"])).toBeUndefined();
    expect(parseTestEgressOrigins(["*.example.test", "https://example.test", "https://a.b.example.test"])).toHaveLength(3);
  });
  it("keeps all ports opt-in for a single protocol without conflicting rules", () => {
    expect(parseTestEgressOrigins(["HTTPS://qa.example.test:*/", "http://*.stage.example.test:*"]))
      .toEqual(["https://qa.example.test:*", "http://*.stage.example.test:*"]);
    expect(parseTestEgressOrigins(["http://qa.example.test:*", "https://qa.example.test"])).toBeUndefined();
    expect(parseTestEgressOrigins(["https://qa.example.test", "https://*.example.test:*"])).toBeUndefined();
    expect(parseTestEgressOrigins(["http://*.example.test:*", "https://*.example.test:*"])).toBeUndefined();
    expect(parseTestEgressOrigins(["https://*.example.test:*"], ["gitlab.example.test"])).toBeUndefined();
    expect(parseTestEgressOrigins(["https://qa.example.test:80:*"])).toBeUndefined();
  });
  it.each([
    "ftp://app.example", "https://*.*.example.org", "*.example", "http://*.nip.io", "https://*.sslip.io",
    "https://*.10.0.0.1.nip.io", "*.openai.com", "https://*foo.example.org", "http://127.0.0.1", "https://alice:p@example.org", "https://qa.example:65536",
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
