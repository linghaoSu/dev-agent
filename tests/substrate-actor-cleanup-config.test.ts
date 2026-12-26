import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import * as grpc from "@grpc/grpc-js";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { parseSubstrateCleanupConfig } from "../apps/server/src/runtime/substrate/actor-reaper.ts";
import { readSubstrateDeploymentConfig } from "../apps/server/src/runtime/substrate/review-config.ts";
import { loadSubstrateControlServiceDefinition } from "../packages/runner/src/substrate/control.ts";
import { createAxMtlsFixture } from "./helpers/ax-mtls-fixture.ts";

describe("Substrate Actor cleanup opt-in", () => {
  it("loads only the private configuration path and leaves task routing on its existing backend", () => {
    const baseline = loadConfig({});
    expect(baseline.substrateActorCleanupConfigFile).toBeUndefined();
    const enabled = loadConfig({ SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE: "/run/secrets/substrate-cleanup.json" });
    expect(enabled.substrateActorCleanupConfigFile).toBe("/run/secrets/substrate-cleanup.json");
    expect(enabled.runnerBackend).toBe(baseline.runnerBackend);
  });

  it("accepts TLS credentials from configured files and rejects plaintext or embedded credentials", () => {
    const config = { address: "substrate.example.test:443", atespace: "ci", tokenFile: "/run/secrets/token" };
    expect(parseSubstrateCleanupConfig(config)).toEqual(config);
    expect(() => parseSubstrateCleanupConfig({ ...config, insecure: true })).toThrow("Invalid Substrate Actor cleanup configuration");
    expect(() => parseSubstrateCleanupConfig({ ...config, address: "https://private@server.test:443" })).toThrow();
    expect(() => parseSubstrateCleanupConfig({ ...config, tokenFile: undefined })).toThrow();
    for (const authority of ["https://control.test", "control.test:443", "*.test", "127.0.0.1", "a..test", "control.test/path"]) {
      expect(() => parseSubstrateCleanupConfig({ ...config, authority })).toThrow();
    }
  });

  it("checks external Control through the configured gateway with mTLS and only a scoped GetActor", async () => {
    const { cleanup } = await readSubstrateDeploymentConfig("deploy/examples/substrate-external.json");
    const { file, close } = createAxMtlsFixture(cleanup.authority);
    const seen: unknown[] = [];
    let getStatus = grpc.status.NOT_FOUND;
    const server = new grpc.Server();
    try {
      server.addService(loadSubstrateControlServiceDefinition(), {
        GetActor(call: grpc.ServerUnaryCall<{ actor: { atespace: string } }, unknown>, done: grpc.sendUnaryData<unknown>) {
          seen.push([call.getHost(), call.request.actor.atespace]);
          done({ code: getStatus, details: "private gateway detail" });
        },
      });
      const tls = grpc.ServerCredentials.createSsl(readFileSync(file("ca.crt")), [{
        private_key: readFileSync(file("server.key")), cert_chain: readFileSync(file("server.crt")),
      }], true);
      const port = await new Promise<number>((resolve, reject) => {
        server.bindAsync("127.0.0.1:0", tls, (error, port) => error ? reject(error) : resolve(port));
      });
      const probe = (authority: string | undefined, review?: object) => {
        writeFileSync(file("config.json"), JSON.stringify({ ...cleanup, address: "127.0.0.1:" + port, authority, review,
          caFile: file("ca.crt"), certFile: file("client.crt"), keyFile: file("client.key") }));
        return promisify(execFile)(process.execPath, ["--import", "tsx", "src/runtime/substrate/check-control.ts", "--with-egress"], {
          cwd: "apps/server", env: { PATH: process.env.PATH, SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE: file("config.json") },
          timeout: 15_000,
        });
      };
      await expect(probe(cleanup.authority)).resolves.toMatchObject({ stdout: "Substrate Control GetActor completed.\n" });
      await expect(probe("other.example.invalid")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("GetActor failed") });
      await expect(probe(cleanup.authority, {
        project: { id: 1, pathWithNamespace: "group/demo" }, reviewOrigin: "https://callback.example.test",
        workerSelector: { pool: "demo" }, resources: {}, model: { provider: "codex-native-oauth" },
        gitlabCredentialUri: "ate-secret://k8s.io/demo/gitlab/read", images: { codex: "a", manager: "b", checkout: "c" },
      })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("SUBSTRATE_ACTOR_JWT_ISSUER") });
      getStatus = grpc.status.PERMISSION_DENIED;
      await expect(probe(cleanup.authority)).rejects.toMatchObject({
        code: 1,
        stderr: "Substrate GetActor failed (PERMISSION_DENIED). Check the selected Atespace and grant scoped GetActor permission to this identity.\n",
      });
      expect(seen).toEqual(Array(3).fill([cleanup.authority, cleanup.atespace]));
    } finally {
      server.forceShutdown();
      close();
    }
  }, 45_000);

  it.runIf(process.env.GITHUB_ACTIONS === "true")("mounts external Control credentials read-only on the server alone", async () => {
    const { stdout } = await promisify(execFile)("docker", ["compose", "--project-name", "dev-agent", "--env-file", "/dev/null",
      "-f", "deploy/docker-compose.yml", "-f", "deploy/examples/substrate-external.compose.yml", "config", "--format", "json"], {
      env: { PATH: process.env.PATH, SERVER_IMAGE: "fixture:server", RUNNER_IMAGE: "fixture:runner", WEB_IMAGE: "fixture:web",
        POSTGRES_PASSWORD: "fixture", DATABASE_URL: "postgresql://fixture/db", GITLAB_OAUTH_CLIENT_ID: "fixture",
        GITLAB_OAUTH_CLIENT_SECRET: "fixture", GITLAB_USER_TOKEN_ENCRYPTION_KEY: "fixture", SUBSTRATE_CONFIG_DIR: "/fixture",
        SUBSTRATE_ACTOR_JWT_ISSUER: "https://identity.example.invalid" },
    });
    const { server, ...others } = JSON.parse(stdout).services;
    expect(server.environment).toMatchObject({ SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE: "/run/secrets/substrate/config.json",
      SUBSTRATE_ACTOR_JWT_ISSUER: "https://identity.example.invalid" });
    expect(server.volumes).toContainEqual(expect.objectContaining({ source: "/fixture", target: "/run/secrets/substrate", read_only: true }));
    expect(JSON.stringify(others)).not.toContain("/run/secrets/substrate");
  });
});
