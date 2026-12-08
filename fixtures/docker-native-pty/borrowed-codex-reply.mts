import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { codexEvidenceAnswer } from "../../packages/runner/src/agents/codex.ts";
import { buildCodexEvidenceCommand } from "../../packages/runner/src/commands.ts";
import { startDockerCodexOAuthEgress } from "../../packages/runner/src/docker-codex-oauth-egress.ts";

type RelayOptions = Parameters<typeof startDockerCodexOAuthEgress>[0];
const deadline = 25_000;

function readNativeFixtureAuth(path: string) {
  return readFile(path).catch(error => {
    if (error?.code !== "EACCES") throw new Error("Could not read the managed fixture auth file");
    try {
      // Read the disposable test credential without changing its file ownership or contents.
      return execFileSync("sudo", ["cat", "--", path], { stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 });
    } catch {
      throw new Error("Could not read the managed fixture auth file");
    }
  });
}

function classifyStockFailure(output: string): string {
  if (/auth\.json|invalid credentials|token.*(invalid|parse|format)|not logged in/i.test(output)) return "managed-auth";
  if (/certificate|proxy|\bTLS\b|connect|stream disconnected/i.test(output)) return "relay-or-upstream";
  return "stock-cli";
}

async function verifyDeniedRefresh(socketPath: string, ca: string) {
  const socket = createConnection(socketPath);
  const signal = AbortSignal.timeout(5_000);
  let secure: TLSSocket | undefined;
  try {
    await once(socket, "connect", { signal });
    socket.write("CONNECT auth.openai.com:443 HTTP/1.1\r\nHost: auth.openai.com:443\r\n\r\n");
    const [response] = await once(socket, "data", { signal });
    assert.equal(response.toString(), "HTTP/1.1 200 Connection Established\r\n\r\n");
    secure = connectTls({ socket, servername: "auth.openai.com", ca: await readFile(ca) });
    await assert.rejects(once(secure, "secureConnect", { signal }), { code: "ECONNRESET" });
  } finally {
    secure?.destroy();
    socket.destroy();
  }
}

export async function verifyBorrowedStockReply(input: {
  imageId: string; authFile: string; ca: string; root: string;
  prompt: string; answer: string; stillCurrent: RelayOptions["stillCurrent"]; connect: RelayOptions["connect"];
}) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.match(input.imageId, /^sha256:[a-f0-9]{64}$/);
  assert(Buffer.byteLength(input.prompt) <= 16_384);
  const original = await readNativeFixtureAuth(input.authFile);
  let auth;
  try { auth = JSON.parse(original.toString()); }
  catch { throw new Error("Managed fixture auth file is malformed"); }
  const { auth_mode, last_refresh, tokens } = auth ?? {};
  assert(auth_mode === "chatgpt" && typeof last_refresh === "string", "Managed fixture auth format is unavailable");
  const { access_token: access, id_token: identity, account_id: account, refresh_token: refresh } = tokens ?? {};
  assert(typeof access === "string" && typeof identity === "string" &&
    typeof account === "string" && typeof refresh === "string" && refresh.length > 0);
  const snapshot = JSON.stringify({ auth_mode, last_refresh, tokens: {
    access_token: access, id_token: identity, account_id: account, refresh_token: "",
  } });
  assert(await input.stillCurrent());

  let deniedRefresh = 0;
  let modelDials = 0;
  const relay = await startDockerCodexOAuthEgress({ root: input.root, stillCurrent: input.stillCurrent, async connect(origin, signal) {
    if (origin !== "chatgpt.com") {
      deniedRefresh++;
      throw new Error("The disposable reply may not contact the OAuth issuer");
    }
    const upstream = await input.connect(origin, signal);
    modelDials++;
    return upstream;
  } });
  let id: string | undefined;
  try {
    // The socket is inside the fixture's private host directory and mounted only into this disposable Runner.
    await chmod(relay.socketPath, 0o666);
    await verifyDeniedRefresh(relay.socketPath, input.ca);
    assert.equal(deniedRefresh, 1);

    const workspace = "/tmp/evidence";
    const [cli, ...argv] = buildCodexEvidenceCommand({ executable: "/usr/local/bin/codex", workspace });
    const snapshotScript = [
      "set -eu",
      'umask 077; mkdir -p "$CODEX_HOME" /tmp/evidence',
      'IFS= read -r native_auth',
      'printf "%s\n" "$native_auth" > "$CODEX_HOME/auth.json"',
      "unset native_auth",
      'exec "$@"',
    ].join("\n");
    id = execFileSync("docker", [
      "create", "--interactive", "--pull", "never", "--network", "none",
      "--user", "65534:65534", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--log-driver", "none", "--pids-limit", "128", "--memory", "768m",
      "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777",
      "--mount", `type=bind,source=${relay.socketPath},target=/run/ci-agent-codex-oauth.sock,readonly`,
      "--mount", `type=bind,source=${input.ca},target=/run/ci-agent-codex-fixture-ca.pem,readonly`,
      "--entrypoint", "/usr/bin/env", input.imageId, "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8",
      "HOME=/tmp/reply", "CODEX_HOME=/tmp/reply/.codex", "CODEX_CA_CERTIFICATE=/run/ci-agent-codex-fixture-ca.pem",
      "/bin/sh", "-c", snapshotScript, "native-reply", "/usr/local/bin/node",
      "/opt/ci-agent/codex-responses-loopback.mjs", "--oauth-connect", cli!, "-c", "cli_auth_credentials_store=file",
      "-c", "tools.update_plan.enabled=false", "-c", "features.code_mode=false", "-c", "include_environment_context=false", ...argv,
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).trim();
    assert.match(id, /^[a-f0-9]{64}$/);
    const [container] = JSON.parse(execFileSync("docker", ["inspect", id], { encoding: "utf8", timeout: 5_000 }));
    assert.equal(container.Id, id);
    assert.equal(container.Image, input.imageId);
    assert.equal(container.HostConfig.NetworkMode, "none");
    assert.equal(container.HostConfig.ReadonlyRootfs, true);
    assert.equal(container.Config.User, "65534:65534");
    const mounts = container.Mounts.filter((mount: { Type: string; Destination: string }) =>
      mount.Type !== "tmpfs" || mount.Destination !== "/tmp");
    assert.deepEqual(mounts.map((mount: { Destination: string; RW: boolean }) => [mount.Destination, mount.RW]).sort(), [
      ["/run/ci-agent-codex-fixture-ca.pem", false],
      ["/run/ci-agent-codex-oauth.sock", false],
    ]);
    assert(await input.stillCurrent());
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile("docker", ["start", "--attach", "--interactive", id!], {
        encoding: "utf8", timeout: deadline, maxBuffer: 1024 * 1024,
      }, (error, output, stderr) => {
        if (!error) resolve(output);
        else reject(new Error(`Disposable native OAuth reply failed (${classifyStockFailure(output + stderr)}, model dials ${modelDials}, issuer denials ${deniedRefresh})`));
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(`${snapshot}\n${input.prompt}`);
    });
    assert(codexEvidenceAnswer(stdout) === input.answer, "Stock Codex did not return the expected fixture answer");
    assert((await readNativeFixtureAuth(input.authFile)).equals(original), "The companion changed the original credential");
    assert(await input.stillCurrent());
    assert.equal(deniedRefresh, 1, "Stock Codex attempted a refresh in the isolated reply");
  } finally {
    try {
      if (id && /^[a-f0-9]{64}$/.test(id)) {
        execFileSync("docker", ["rm", "--force", id], { stdio: "ignore", timeout: 5_000 });
        const removed = spawnSync("docker", ["inspect", id], { encoding: "utf8", timeout: 5_000 });
        assert(removed.status === 1 && /No such (object|container)/i.test(removed.stderr), "The exact fixture container was still present");
      }
    } finally {
      await relay.close();
    }
  }
}
