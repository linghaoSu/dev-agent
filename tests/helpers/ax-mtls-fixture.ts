import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createAxMtlsFixture(serverName = "ax-router.test") {
  const dir = mkdtempSync(join(tmpdir(), "dev-agent-mtls-"));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  const ca = (name: string) => openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", `/CN=${name}.test`, "-addext", "basicConstraints=critical,CA:TRUE",
    "-keyout", `${name}.key`, "-out", `${name}.crt`);
  const leaf = (name: string, issuer: string, subject: string, purpose: string) => {
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${subject}`,
      "-addext", `extendedKeyUsage=${purpose}`, "-addext", `subjectAltName=${isIP(subject) ? "IP" : "DNS"}:${subject}`,
      "-keyout", `${name}.key`, "-out", `${name}.csr`);
    openssl("x509", "-req", "-in", `${name}.csr`, "-days", "1", "-copy_extensions", "copy",
      "-CA", `${issuer}.crt`, "-CAkey", `${issuer}.key`, "-CAcreateserial", "-out", `${name}.crt`);
  };
  const close = () => rmSync(dir, { force: true, recursive: true });
  try {
    ca("ca");
    ca("other-ca");
    leaf("server", "ca", serverName, "serverAuth");
    leaf("client", "ca", "agent.test", "clientAuth");
    leaf("rogue", "other-ca", "agent.test", "clientAuth");
  } catch (error) {
    close();
    throw error;
  }
  return { file: (name: string) => join(dir, name), close };
}
