import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { isIPv4 } from "node:net";
import { z } from "zod";
import { validTestCidr } from "../../project-test-ip.ts";
import { parseTestEgressOrigins } from "../../project-test-egress.ts";

const methods = ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"] as const;
const requestHeaders = new Set(["accept", "accept-language", "content-type", "authorization", "origin",
  "access-control-request-method", "access-control-request-headers", "if-match", "if-none-match", "x-requested-with"]);
const responseHeaders = new Set(["content-type", "content-language", "etag", "access-control-allow-origin",
  "access-control-allow-credentials", "access-control-allow-methods", "access-control-allow-headers",
  "access-control-expose-headers", "access-control-max-age"]);
const requestBytes = 512 * 1024;
const testRequest = z.object({
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/), index: z.number().int().min(0).max(7),
  path: z.string().max(4096).regex(/^\/(?!\/)[!-~]*$/).refine(value => !/[\\#]/.test(value)),
  method: z.enum(methods), nonce: z.string().uuid(),
  headers: z.record(z.string().refine(key => requestHeaders.has(key)), z.string().max(8192).regex(/^[ -~]*$/)),
  body: z.string().max(4 * Math.ceil(requestBytes / 3)),
}).strict();

export type TestIpPolicy = {
  origins: readonly string[];
  reserved: readonly string[];
  cidrs?: readonly string[];
};

// Caller supplies the current database policy, never one from the request or the repository.
export function resolveTestIpRequest(payload: unknown, policy: TestIpPolicy) {
  const parsed = testRequest.safeParse(payload);
  const origins = parseTestEgressOrigins(policy.origins, policy.reserved, policy.cidrs)?.sort();
  if (!parsed.success || !origins || createHash("sha256").update(JSON.stringify(origins)).digest("hex") !== parsed.data.policyDigest) return;
  const { index, path, headers, method, nonce } = parsed.data;
  const origin = origins[index];
  if (!origin || origin.endsWith(":*")) return;
  const url = new URL(origin);
  if (!isIPv4(url.hostname) || new URL(path, url).href !== origin + path || JSON.stringify(headers).length > 16384 ||
      (headers.origin !== undefined && headers.origin !== "http://127.0.0.1:4173") ||
      (headers.authorization !== undefined && !/^(Basic|Bearer) [a-zA-Z0-9._~+\/-]+=*$/i.test(headers.authorization))) return;
  const body = Buffer.from(parsed.data.body, "base64");
  if (body.length > requestBytes || body.toString("base64") !== parsed.data.body ||
      (["GET", "HEAD", "OPTIONS"].includes(method) && body.length)) return;
  return { url, path, method, headers, body, nonce };
}

type Resolved = NonNullable<ReturnType<typeof resolveTestIpRequest>>;

export async function sendTestIpRequest(input: Resolved, signal: AbortSignal) {
  const { url, path, method, headers, body } = input;
  signal.throwIfAborted();
  const client = url.protocol === "https:" ? https : http;
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    // A fresh direct socket with a numeric destination: no URL resolution, proxy,
    // cookie jar, redirect following or retry of a failed mutation.
    const options: https.RequestOptions = {
      hostname: url.hostname, family: 4, port: Number(url.port || (client === https ? 443 : 80)),
      method, path, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), agent: false, maxHeaderSize: 16384,
      // The fixed policy entry has already passed the project, address and port checks.
      // Only a literal RFC 1918 /32 may use a test certificate on this single connection.
      rejectUnauthorized: client !== https || !validTestCidr(url.hostname + "/32"),
      headers: { ...headers, "accept-encoding": "identity", "content-length": body.length },
    };
    const req = client.request(options, resolve);
    req.once("error", reject);
    req.once("upgrade", (_res, socket) => { socket.destroy(); reject(new Error("Upgrade denied")); });
    req.end(body);
  });
  try {
    const status = response.statusCode ?? 0;
    if (status < 200 || status > 599 || (status >= 300 && status < 400) ||
        response.headers.location !== undefined || (response.headers["content-encoding"] ?? "identity") !== "identity") {
      throw new Error("Invalid test response");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new Error("Test response too large");
      chunks.push(chunk);
    }
    const safe: Record<string, string> = {};
    for (const [key, value] of Object.entries(response.headers)) {
      if (responseHeaders.has(key) && typeof value === "string") safe[key] = value;
    }
    return { status, headers: safe, body: Buffer.concat(chunks).toString("base64") };
  } finally { response.destroy(); }
}
