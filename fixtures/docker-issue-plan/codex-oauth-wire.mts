import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createConnection } from "node:net";
import { join } from "node:path";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { isDeepStrictEqual } from "node:util";
import { zstdDecompressSync } from "node:zlib";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";

const account = "fixture-native-codex-account";
const originalAccess = "synthetic-initial-native-codex-token";
const refreshedAccess = "synthetic-refreshed-native-codex-token";
const originalRefresh = "synthetic-initial-codex-refresh";
const refreshedRefresh = "synthetic-refreshed-codex-refresh";
const encoded = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
const idToken = `${encoded({ alg: "none", typ: "JWT" })}.${encoded({ email: "fixture@example.invalid",
  "https://api.openai.com/auth": { chatgpt_plan_type: "pro", chatgpt_account_id: account, chatgpt_user_id: "fixture-native-user" },
})}.c2ln`;
const threadTitleSchema = { type: "object", properties: { title: { type: "string", minLength: 1, maxLength: 36 } },
  required: ["title"], additionalProperties: false };
const diagnosticToolNames = new Set(["apply_patch", "exec_command", "write_stdin", "update_plan", "request_user_input",
  "request_permissions", "web_search", "image_generation", "code_mode", "clock", "list_mcp_resources",
  "list_mcp_resource_templates", "read_mcp_resource"]);

export async function startFixtureCodexOAuthWire(root: string, codexHome: string,
  turns?: ReadonlyArray<{ prompt: string; answer: string }>, borrowedReply?: {
    prompt: string | (() => string | undefined); answer: string; beforeReply?: () => Promise<void>; sourceAlreadyCurrent?: boolean;
  }) {
  const ca = join(root, "codex-oauth-ca.pem");
  const caKey = join(root, "codex-oauth-ca.key");
  const key = join(root, "codex-oauth-wire.key");
  const cert = join(root, "codex-oauth-wire.pem");
  const csr = join(root, "codex-oauth-wire.csr");
  const extensions = join(root, "codex-oauth-wire.ext");
  const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "ignore", timeout: 15_000 });
  await writeFile(extensions, "subjectAltName=DNS:chatgpt.com,DNS:auth.openai.com\nextendedKeyUsage=serverAuth\n");
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Synthetic Codex OAuth CA", "-keyout", caKey, "-out", ca);
  openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=chatgpt.com", "-keyout", key, "-out", csr);
  openssl("x509", "-req", "-days", "1", "-in", csr, "-CA", ca, "-CAkey", caKey, "-CAcreateserial",
    "-extfile", extensions, "-out", cert);
  const authFile = join(codexHome, "auth.json");
  await writeFile(authFile, JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
    tokens: { id_token: idToken, account_id: account, access_token: borrowedReply?.sourceAlreadyCurrent ? refreshedAccess : originalAccess,
      refresh_token: borrowedReply?.sourceAlreadyCurrent ? refreshedRefresh : originalRefresh },
  }), { mode: 0o600 });

  const counts = { dials: 0, accountChecks: 0, refreshes: 0, responses: 0, titleResponses: 0, borrowedReplies: 0, borrowedRefusals: 0 };
  const turnResponses = (turns ?? []).map(() => 0);
  let borrowedScopeRefusal: { outputFormat: boolean; userItems: number; environmentContext: boolean; continuation: boolean; tools: string[] } | undefined;
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, reply) => {
    const json = (value: unknown) => reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    void (async () => {
      const host = request.headers.host?.split(":")[0];
      assert(host && (request.socket as TLSSocket).servername === host);
      const pathname = new URL(request.url ?? "/", `https://${host}`).pathname;
      const auth = request.headers.authorization;
      if (host === "chatgpt.com" && request.method === "GET" && pathname === "/backend-api/wham/accounts/check") {
        assert(auth === `Bearer ${originalAccess}` || auth === `Bearer ${refreshedAccess}`);
        counts.accountChecks++;
        return json({ accounts: [{ id: account, workspace_backend_origin: "https://chatgpt.com", account_routing_override: "NO_CONSTRAINT" }] });
      }
      if (host === "chatgpt.com" && request.method === "GET" && pathname === "/backend-api/wham/config/bundle") return json({});
      if (host === "chatgpt.com" && request.method === "GET" && pathname === "/backend-api/codex/responses") return reply.writeHead(426).end();
      if (request.method !== "POST") return reply.writeHead(404).end();
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks);
      if (host === "auth.openai.com" && pathname === "/oauth/token") {
        const grant = JSON.parse(raw.toString());
        assert(grant.grant_type === "refresh_token" && grant.refresh_token === originalRefresh);
        counts.refreshes++;
        return json({ id_token: idToken, access_token: refreshedAccess, refresh_token: refreshedRefresh });
      }
      if (host !== "chatgpt.com" || pathname !== "/backend-api/codex/responses") return reply.writeHead(404).end();
      assert.equal(request.headers["chatgpt-account-id"], account);
      if (auth === `Bearer ${originalAccess}`) return reply.writeHead(401).end();
      assert(auth === `Bearer ${refreshedAccess}`);
      assert.equal(request.headers["content-encoding"], "zstd");
      const body = JSON.parse(zstdDecompressSync(raw, { maxOutputLength: 1024 * 1024 }).toString());
      let answer = "The synthetic native Codex route is ready.";
      if (turns) {
        const userInput = Array.isArray(body.input) ? body.input.findLast(item => item?.role === "user") : undefined;
        assert(Array.isArray(userInput?.content));
        const format = body.text?.format;
        const expected = borrowedReply && (typeof borrowedReply.prompt === "function" ? borrowedReply.prompt() : borrowedReply.prompt);
        // Codex surrounds an attached local image with two separate text items.
        const attachment = expected?.includes("Attached review images:");
        const texts: string[] = userInput.content.filter((part: { type: string }) => part?.type === "input_text")
          .map((part: { text: string }) => part.text);
        const input = attachment
          ? texts.filter(text => !text.startsWith("<image name=") && text !== "<image>" && text !== "</image>").join("\n")
          : texts.join("\n");
        if (attachment && (input !== expected || !userInput.content.some((item: { type: string }) => item.type === "input_image"))) {
          console.warn("Synthetic Codex attachment mismatch", {
            exactPrompt: texts.includes(expected ?? ""), textLengths: texts.map(text => text.length),
            images: userInput.content.filter((item: { type: string }) => item.type === "input_image").length,
            expectedLength: expected?.length,
          });
          return reply.writeHead(422).end();
        }
        if (borrowedReply && input === expected) {
          if (attachment) {
            const images = userInput.content.filter((part: { type: string }) => part.type === "input_image");
            assert.equal(images.length, 1);
            assert.match(images[0].image_url, /^data:image\/(?:png|jpeg|webp);base64,/);
          }
          const userItems = body.input.filter((item: { role?: string }) => item?.role === "user");
          const continuation = body.previous_response_id != null || body.conversation != null;
          if (format !== undefined || userItems.length !== 1 || continuation || !isDeepStrictEqual(body.tools ?? [], [])) {
            const tools = Array.isArray(body.tools) ? body.tools.slice(0, 32).map(tool => {
              const name = typeof tool?.name === "string" ? tool.name : tool?.type;
              return diagnosticToolNames.has(name) ? name : "other";
            }) : [];
            borrowedScopeRefusal = { outputFormat: format !== undefined, userItems: userItems.length,
              environmentContext: userItems.some((item: { content?: Array<{ text?: unknown }> }) =>
                item.content?.some(part => typeof part?.text === "string" && part.text.startsWith("<environment_context>"))),
              continuation, tools };
            counts.borrowedRefusals++;
            return reply.writeHead(422).end();
          }
          counts.borrowedReplies++;
          await borrowedReply.beforeReply?.();
          answer = borrowedReply.answer;
        } else if (format?.type === "json_schema" && format.name === "codex_output_schema" &&
            isDeepStrictEqual(format.schema, threadTitleSchema)) {
          // The stock TUI titles the thread after the first user message on a separate temporary thread.
          assert(input.endsWith(`\n\nUser prompt:\n${turns[0]?.prompt}`));
          counts.titleResponses++;
          answer = JSON.stringify({ title: "Open signed-in thread" });
        } else {
          assert.equal(format, undefined, "Unexpected structured synthetic stock Codex request");
          const index = turns.findIndex(entry => entry.prompt === input);
          assert(index !== -1, "Unexpected conversation prompt for the synthetic native Codex route");
          turnResponses[index] = (turnResponses[index] ?? 0) + 1;
          counts.responses++;
          answer = turns[index]!.answer;
        }
      } else {
        assert(JSON.stringify(body.input)?.includes("Confirm the synthetic native Codex route."),
          "Unexpected prompt for the synthetic native Codex route");
        counts.responses++;
      }
      const response = responseStream(answer, body.model);
      const sequence = counts.responses + counts.titleResponses + counts.borrowedReplies;
      return reply.writeHead(200, { "content-type": "text/event-stream" }).end(turns
        ? response.replaceAll("msg_fixture", `msg_fixture_${sequence}`).replaceAll("resp_fixture", `resp_fixture_${sequence}`)
        : response);
    })().catch(() => reply.destroy());
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return {
    ca, counts, turnResponses, borrowedScopeRefusal: () => borrowedScopeRefusal,
    async connect(_origin: "chatgpt.com" | "auth.openai.com", signal: AbortSignal) {
      counts.dials++;
      const socket = createConnection({ port: address.port, host: "127.0.0.1" });
      try {
        await once(socket, "connect", { signal });
        return socket;
      } catch (error) {
        socket.destroy();
        throw error;
      }
    },
    async assertRejectsMismatchedServerName(socketPath: string) {
      const before = counts.dials;
      const socket = createConnection(socketPath);
      const signal = AbortSignal.timeout(5_000);
      let secure: TLSSocket | undefined;
      try {
        await once(socket, "connect", { signal });
        socket.write("CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com:443\r\n\r\n");
        const [response] = await once(socket, "data", { signal });
        assert.equal(response.toString(), "HTTP/1.1 200 Connection Established\r\n\r\n");
        secure = connectTls({ socket, servername: "wrong-model-origin.invalid" });
        await assert.rejects(once(secure, "secureConnect", { signal }), { code: "ECONNRESET" });
        assert.equal(counts.dials, before, "A mismatched TLS name reached the mock upstream");
        console.log("Native OAuth relay closed a mismatched TLS name before dialing the mock upstream");
      } finally {
        secure?.destroy();
        socket.destroy();
      }
    },
    async assertRefreshed() {
      const auth = await readFile(authFile, "utf8").catch(async error => {
        if (error?.code !== "EACCES") throw error;
        // Stock Codex atomically replaces this synthetic file as the Runner's root user.
        execFileSync("sudo", ["chown", "--no-dereference", String(process.getuid!()), authFile], { stdio: "ignore", timeout: 5_000 });
        return readFile(authFile, "utf8");
      });
      const { tokens } = JSON.parse(auth);
      assert(tokens?.access_token === refreshedAccess && tokens.refresh_token === refreshedRefresh);
    },
    async close() {
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await stopped;
    },
  };
}
