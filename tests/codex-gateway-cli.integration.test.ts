import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { cp, readdir, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { zstdDecompressSync } from "node:zlib";

import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import { registerCodexApiKeyGateway } from "../apps/server/src/http/gateway-proxy.ts";
import { codexApiKeyGatewayOverrides } from "../apps/server/src/provider-config.ts";
import { codexChatGptOAuthGatewayOverrides } from "../apps/server/src/agents/codex/gateway-options.ts";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { encrypt } from "../apps/server/src/token-cipher.ts";
import { buildCodexCommand, buildCodexEvidenceCommand } from "../packages/runner/src/agents/codex.ts";
import { responseStream as syntheticResponseStream } from "./helpers/codex-responses-fixture.mjs";
import { buildReviewQuestionPrompt } from "../apps/server/src/review-question-prompt.ts";

const codex = process.env.CODEX_GATEWAY_TEST_CLI;
const codexVersion = /^ARG CODEX_CLI_VERSION=(\d+\.\d+\.\d+)$/m.exec(
  readFileSync(new URL("../docker/runner.Dockerfile", import.meta.url), "utf8"),
)?.[1];
const exec = promisify(execFile);

function runCodex(args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; timeout: number }, input?: string) {
  const completed = exec(codex!, args, options);
  completed.child.stdin?.end(input);
  return completed.catch((error: Error & { stdout?: string; stderr?: string }) => {
    const diagnostics = [error.stdout, error.stderr].join("\n").slice(-3000);
    throw new Error(`Isolated Codex command failed: ${diagnostics || error.message}`);
  });
}
const businessBearer = "synthetic-scoped-token";
const gatewayKey = "synthetic-server-only-key";
const terminalKey = "synthetic-terminal-native-key";
const model = "gpt-5.4";
const responseStream = (answer: string) => syntheticResponseStream(answer, model);

async function startNginx(root: string, upstream: string, endpoint: string) {
  const nginx = await readFile(path.resolve("apps/web/nginx.conf"), "utf8");
  const start = nginx.indexOf("  location ~ ^/proxy/openai/[^/]+/v1/responses$ {");
  if (start === -1) throw new Error("Codex gateway location missing");
  const end = nginx.indexOf("\n  }", start);
  if (end === -1) throw new Error("Codex gateway location is incomplete");
  const location = nginx.slice(start, end + 4);
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = (listener.address() as AddressInfo).port;
  const closed = once(listener, "close");
  listener.close();
  await closed;

  const config = path.join(root, "nginx.conf");
  await mkdir(path.join(root, "logs"));
  await writeFile(config, `error_log stderr; pid nginx.pid; master_process off;
events {}
http {
  access_log off;
  client_body_temp_path client_body_temp;
  proxy_temp_path proxy_temp;
  fastcgi_temp_path fastcgi_temp;
  uwsgi_temp_path uwsgi_temp;
  scgi_temp_path scgi_temp;
  server {
    listen 127.0.0.1:${port};
    location = /health { return 204; }
    ${location.replace("http://server:8787", upstream)}
  }
}`);
  const process = spawn("nginx", ["-p", root + "/", "-c", config, "-g", "daemon off;"], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  process.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-2048); });
  const stopped = once(process, "close");
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (process.exitCode !== null) break;
      const result = await fetch(base + "/health", { signal: AbortSignal.timeout(500) }).catch(() => undefined);
      if (result?.status === 204) {
        const probe = await fetch(base + endpoint, { signal: AbortSignal.timeout(500) });
        if (probe.status !== 404) throw new Error(`Nginx gateway GET returned ${probe.status}; expected 404`);
        return { base, stop: async () => { process.kill(); await stopped; } };
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Nginx test listener did not start: ${stderr.trim() || "no startup diagnostics"}`);
  } catch (error) {
    process.kill();
    await stopped;
    throw error;
  }
}

async function fixtureTls(root: string) {
  const ca = path.join(root, "fixture-ca.pem");
  const caKey = path.join(root, "fixture-ca.key");
  const key = path.join(root, "fixture-server.key");
  const cert = path.join(root, "fixture-server.pem");
  const csr = path.join(root, "fixture-server.csr");
  const extensions = path.join(root, "fixture-server.ext");
  await writeFile(extensions, "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=Local test root", "-keyout", caKey, "-out", ca]);
  await exec("openssl", ["req", "-new", "-newkey", "rsa:2048", "-nodes",
    "-subj", "/CN=127.0.0.1", "-keyout", key, "-out", csr]);
  await exec("openssl", ["x509", "-req", "-days", "1", "-in", csr, "-CA", ca, "-CAkey", caKey,
    "-CAcreateserial", "-extfile", extensions, "-out", cert]);
  return { ca, https: { key: await readFile(key), cert: await readFile(cert) } };
}

describe.skipIf(!codex)("Codex gateway history compatibility", () => {
  it("uses a task token for stock Codex HTTP inference through the ChatGPT OAuth gateway", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-chatgpt-gateway-cli-"));
    const codexHome = path.join(root, ".codex");
    const credentialId = "credential-chatgpt-fixture";
    const marker = "synthetic complete review from ChatGPT OAuth gateway";
    const upstreamAccess = "synthetic-oauth-server-access";
    const encryptionKey = Buffer.alloc(32, 8);
    const encryptedMaterial = Buffer.from(encrypt(JSON.stringify({
      version: 1, accessToken: upstreamAccess, expiresAt: "2099-01-01T00:00:00.000Z",
      scopes: ["chatgpt.tokens.use.direct"],
    }), encryptionKey));
    const app = Fastify();
    const upstream = vi.fn<typeof fetch>(async (_url, _init) =>
      new Response(responseStream(marker), { headers: { "content-type": "text/event-stream" } }));
    try {
      await mkdir(codexHome);
      await registerCodexApiKeyGateway(app, {
        store: { getCredential: async () => ({
          id: credentialId, agent: "codex", method: "chatgpt_oauth", label: "fixture",
          ownerGitlabUserId: 1, ownerUsername: "fixture", createdAt: "", updatedAt: "", encryptedMaterial,
        }) },
        encryptionKey, config: { credentialsRoot: root },
        taskTokens: { resolve: async token => token === businessBearer ? { taskId: "task-fixture", credentialId } : undefined },
        modelUpstream: { fetch: upstream },
      });
      const server = await app.listen({ host: "127.0.0.1", port: 0 });
      const env = {
        PATH: process.env.PATH, HOME: root, CODEX_HOME: codexHome, CODEX_API_KEY: businessBearer,
        HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1",
        NO_PROXY: "127.0.0.1,localhost",
      };
      const [, ...args] = buildCodexCommand({ agent: "codex", mode: "nonInteractive", workspace: root, commandConfig: {
        agent: "codex", overrides: [`model=${model}`, ...codexChatGptOAuthGatewayOverrides(server, credentialId)],
      } });
      expect((await runCodex(["--version"], { env, timeout: 10_000 })).stdout.trim()).toBe(`codex-cli ${codexVersion}`);
      await exec("git", ["init", "-q"], { cwd: root });
      const prompt = "Review synthetic fixture";
      const result = await runCodex(args, { cwd: root, env, timeout: 40_000 }, prompt);
      expect(result.stdout).toContain(marker);
      expect(result.stdout).not.toContain(upstreamAccess);
      expect(upstream).toHaveBeenCalledOnce();
      const [url, init] = upstream.mock.calls[0]!;
      expect(url).toBe("https://api.openai.com/v1/responses");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${upstreamAccess}`);
      const body = Buffer.from(init!.body as Uint8Array).toString("utf8");
      expect(body).toContain(prompt);
      expect(body).not.toContain(upstreamAccess);
      expect(body).not.toContain(businessBearer);
      expect(JSON.parse(body)).toMatchObject({ model, store: false, stream: true, input: expect.any(Array) });
      await expect(readFile(path.join(codexHome, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 55_000);

  it.each(["api-key", "oauth"] as const)("advertises no content-reading tools for an evidence question with %s auth", async mode => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-public-question-"));
    const codexHome = path.join(root, ".codex");
    const workspace = path.join(root, "workspace");
    const tls = await fixtureTls(root);
    const app = Fastify({ https: tls.https });
    // ChatGPT OAuth can send zstd-compressed JSON. Validate Content-Length on
    // the original bytes, then decode the wire body for the evidence checks.
    app.removeContentTypeParser("application/json");
    app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
      try {
        const encoding = request.headers["content-encoding"];
        if (encoding && encoding !== "zstd") throw new Error("Unexpected evidence fixture content encoding");
        const json = encoding === "zstd" ? zstdDecompressSync(body as Buffer, { maxOutputLength: 1024 * 1024 }) : body;
        done(null, JSON.parse(json.toString()));
      } catch (error) {
        done(error as Error);
      }
    });
    const native = vi.fn<(credential: string | undefined, account: unknown, body: unknown, encoding: unknown) => void>();
    const authMarker = "synthetic-evidence-question-auth";
    const accountId = "synthetic-evidence-question-account";
    const evidenceMarker = "pinned-diff-evidence";
    const answer = "synthetic answer to the merge request question";
    const encoded = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
    const idToken = `${encoded({ alg: "none", typ: "JWT" })}.${encoded({
      email: "test@example.com",
      "https://api.openai.com/auth": { chatgpt_plan_type: "pro", chatgpt_account_id: accountId, chatgpt_user_id: "fixture-user" },
    })}.c2ln`;
    const auth = mode === "oauth" ? {
      auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
      tokens: { id_token: idToken, access_token: authMarker, refresh_token: "synthetic-unused-refresh", account_id: accountId },
    } : { OPENAI_API_KEY: authMarker };
    try {
      await mkdir(codexHome);
      await mkdir(workspace);
      await writeFile(path.join(codexHome, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
      if (mode === "oauth") {
        app.get("/backend-api/wham/accounts/check", async (request, reply) => {
          if (request.headers.authorization !== `Bearer ${authMarker}`) return reply.code(401).send();
          return { accounts: [{ id: accountId, workspace_backend_origin: url, account_routing_override: "NO_CONSTRAINT" }] };
        });
        app.get("/backend-api/wham/config/bundle", async () => ({}));
      }
      for (const route of ["/native/v1/responses", "/backend-api/codex/responses"]) {
        app.get(route, async (_request, reply) => reply.code(426).send());
        app.post(route, async (request, reply) => {
          native(request.headers.authorization, request.headers["chatgpt-account-id"], request.body, request.headers["content-encoding"]);
          return reply.type("text/event-stream").send(responseStream(answer));
        });
      }
      const url = await app.listen({ host: "127.0.0.1", port: 0 });
      const [, ...args] = buildCodexEvidenceCommand({ workspace });
      const prompt = buildReviewQuestionPrompt("What changed?", JSON.stringify({ files: [evidenceMarker] }));
      const apiBase = mode === "oauth" ? `${url}/backend-api/codex` : `${url}/native/v1`;
      const invoke = (command: string[]) => runCodex(["-c", "cli_auth_credentials_store=file",
        "-c", `openai_base_url=${apiBase}`, "-c", `chatgpt_base_url=${url}/backend-api`,
        ...command], {
        cwd: workspace, timeout: 30_000,
        env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: codexHome, HTTP_PROXY: "http://127.0.0.1:1",
          HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost",
          CODEX_CA_CERTIFICATE: tls.ca },
      }, prompt);
      const tools = (raw: unknown) => (raw as { tools?: Array<{ name?: string; type?: string }> }).tools ?? [];
      const response = await invoke(args);
      expect(response.stdout).toContain(answer);
      expect(response.stdout).not.toContain(authMarker);
      expect(native).toHaveBeenCalledOnce();
      const [header, account, raw, encoding] = native.mock.calls[0]!;
      expect(header).toBe(`Bearer ${authMarker}`);
      expect(account).toBe(mode === "oauth" ? accountId : undefined);
      expect(JSON.stringify(raw)).toContain(evidenceMarker);
      expect(JSON.stringify(raw)).not.toContain(authMarker);
      expect(tools(raw).filter(tool => tool.type !== "function" || tool.name !== "update_plan")).toEqual([]);
      if (mode === "oauth") {
        expect(encoding).toBe("zstd");
        // The direct-tool model is rejected by the production command. Use
        // it only in the fixture to observe image advertising without invoking a tool.
        const directModel = args.map(arg => arg === 'model="gpt-6.2-sol"' ? 'model="gpt-5.5"' : arg);
        const hasImageTool = (request: unknown) =>
          tools(request).some(tool => tool.type === "namespace" && tool.name === "image_gen");
        native.mockClear();
        await invoke(directModel);
        expect(native).toHaveBeenCalledOnce();
        expect(hasImageTool(native.mock.calls[0]![2])).toBe(false);

        const disabledImageGeneration = directModel.indexOf("image_generation");
        expect(directModel[disabledImageGeneration - 1]).toBe("--disable");
        const control = [...directModel];
        control.splice(disabledImageGeneration - 1, 2, "--enable", "image_generation");
        native.mockClear();
        await invoke(control);
        expect(native).toHaveBeenCalledOnce();
        expect(tools(native.mock.calls[0]![2]).map(({type, name}) => ({type, name})))
          .toContainEqual({ type: "namespace", name: "image_gen" });
      }
      expect((await readdir(codexHome, { recursive: true })).some(name => name.endsWith(".jsonl"))).toBe(false);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 75_000);

  it.each(["direct", "nginx"])("sends the scoped bearer via %s, then cold-resumes the thread with its native key", async (ingress) => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-gateway-cli-"));
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(root, "workspace");
    const credentialId = "credential-fixture";
    const endpoint = `/proxy/openai/${credentialId}/v1/responses`;
    const firstPrompt = "first-turn-retained-context";
    const nextPrompt = "next-turn-after-cold-resume";
    const initialAnswer = "first-response-synthetic";
    const resumedAnswer = "resume-response-synthetic";
    const app = Fastify();
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${gatewayKey}`);
      expect(String(Buffer.from(init!.body as Uint8Array))).toContain(firstPrompt);
      return new Response(responseStream(initialAnswer), { headers: { "content-type": "text/event-stream" } });
    });
    const native = vi.fn<(credential: string | undefined, body: unknown) => void>();
    let stopNginx: (() => Promise<void>) | undefined;
    const wsPaths: string[] = [];
    try {
      await mkdir(codexHome, { recursive: true });
      await mkdir(workspace);
      await writeCredentialMaterial(path.join(root, credentialId), "codex", "apiKey", gatewayKey);
      const requireFromServer = createRequire(new URL("../apps/server/package.json", import.meta.url));
      await app.register(requireFromServer("@fastify/websocket"));
      app.addHook("onRequest", async ({ headers, url }) => {
        if (headers.upgrade?.toLowerCase() === "websocket") wsPaths.push(url);
      });
      await registerCodexApiKeyGateway(app, {
        store: { getCredential: async () => ({ id: credentialId, agent: "codex", method: "apikey" }) } as never,
        config: { credentialsRoot: root },
        taskTokens: { resolve: async (token) => token === businessBearer ? { credentialId, taskId: "task-fixture" } : undefined },
        modelUpstream: { fetch: upstream },
      });
      app.get("/native/v1/responses", { async onRequest({ headers }, reply) {
        if (headers.upgrade?.toLowerCase() === "websocket") return reply.code(426).send();
      } }, (_, reply) => reply.callNotFound());
      app.post("/native/v1/responses", async (request, reply) => {
        native(request.headers.authorization, request.body);
        return reply.type("text/event-stream").send(responseStream(resumedAnswer));
      });
      const server = await app.listen({ host: "127.0.0.1", port: 0 });
      const frontend = ingress === "nginx" ? await startNginx(root, server, endpoint) : undefined;
      stopNginx = frontend?.stop;
      const env = {
        PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome,
        HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1",
        NO_PROXY: "127.0.0.1,localhost",
      };
      const common = ["-c", "check_for_update_on_startup=false", "-c", "cli_auth_credentials_store=file"];
      expect(codexVersion).toMatch(/^\d+\.\d+\.\d+$/);
      expect((await runCodex(["--version"], { env, timeout: 10_000 })).stdout.trim()).toBe(`codex-cli ${codexVersion}`);
      const first = await runCodex([
        ...common, ...codexApiKeyGatewayOverrides(frontend?.base ?? server, credentialId).flatMap((pair) => ["-c", pair]),
        "exec", "--skip-git-repo-check", "--json", "--model", model, firstPrompt,
      ], { cwd: workspace, env: { ...env, CODEX_API_KEY: businessBearer }, timeout: 40_000 });
      const firstEvents = first.stdout.trim().split("\n").map(line => JSON.parse(line));
      const threadId = firstEvents.find((event) => event.type === "thread.started")?.thread_id;
      expect(threadId).toMatch(/^[0-9a-f-]{36}$/);
      expect(first.stdout).toContain(initialAnswer);
      expect(upstream).toHaveBeenCalledOnce();
      expect(wsPaths).toContain(endpoint);
      const files = await readdir(path.join(codexHome, "sessions"), { recursive: true });
      const rollout = files.find((file) => file.endsWith(`${threadId}.jsonl`))!;
      const header = JSON.parse((await readFile(path.join(codexHome, "sessions", rollout), "utf8")).split("\n")[0]!);
      expect(header.payload.model_provider).toBe("openai");
      await expect(readFile(path.join(codexHome, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });

      const resumedHome = path.join(root, "resumed-home");
      const resumedCodexHome = path.join(resumedHome, ".codex");
      await mkdir(resumedCodexHome, { recursive: true });
      await cp(path.join(codexHome, "sessions"), path.join(resumedCodexHome, "sessions"), { recursive: true });
      await writeFile(path.join(resumedCodexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: terminalKey }), { mode: 0o600 });
      const resumed = await runCodex([
        ...common, "-c", `openai_base_url=${server}/native/v1`,
        "exec", "--skip-git-repo-check", "--json", "--model", model, "resume", threadId, nextPrompt,
      ], { cwd: workspace, env: { ...env, HOME: resumedHome, CODEX_HOME: resumedCodexHome }, timeout: 40_000 });
      const resumedEvents = resumed.stdout.trim().split("\n").map(line => JSON.parse(line));
      expect(resumedEvents.find((event) => event.type === "thread.started")?.thread_id).toBe(threadId);
      expect(resumed.stdout).toContain(resumedAnswer);
      expect(native).toHaveBeenCalledOnce();
      expect(native.mock.calls[0]?.[0]).toBe(`Bearer ${terminalKey}`);
      expect(JSON.stringify(native.mock.calls[0]?.[1])).toContain(firstPrompt);
      expect(JSON.stringify(native.mock.calls[0]?.[1])).toContain(nextPrompt);
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      try {
        await stopNginx?.();
      } finally {
        await app.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  }, 100_000);
});
