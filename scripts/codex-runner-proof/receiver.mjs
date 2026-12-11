import { createPublicKey, verify } from "node:crypto";
import { createServer } from "node:http";

const { SMOKE_ISSUER: issuer, SMOKE_ATESPACE: atespace, SMOKE_ACTOR: name, SMOKE_NONCE: nonce } = process.env;
const audience = `urn:ci-agent:substrate-smoke:${nonce}`;
const discovered = await fetch(`${issuer}/.well-known/openid-configuration`, { redirect: "error" });
if (!discovered.ok) throw new Error("Actor JWT discovery failed");
const discovery = await discovered.json();
if (discovery.issuer !== issuer || discovery.jwks_uri !== `${issuer}/openid/v1/jwks`) throw new Error("Unexpected Actor JWT issuer metadata");
const published = await fetch(discovery.jwks_uri, { redirect: "error" });
if (!published.ok) throw new Error("Actor JWT public key request failed");
const { keys } = await published.json();

function actorUid(authorization) {
  if (!authorization?.startsWith("Bearer ")) throw new Error("Missing Actor JWT");
  const parts = authorization.slice(7).split(".");
  if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) throw new Error("Malformed Actor JWT");
  const [encodedHeader, encodedClaims, signature] = parts;
  const decode = input => JSON.parse(Buffer.from(input, "base64url").toString());
  const { alg, kid } = decode(encodedHeader);
  const key = keys.find(candidate => candidate.kid === kid && candidate.alg === alg && candidate.use === "sig");
  if (!key || !["ES256", "RS256"].includes(alg)) throw new Error("Untrusted Actor JWT key");
  const verifyingKey = createPublicKey({ key, format: "jwk" });
  const options = alg === "ES256" ? { key: verifyingKey, dsaEncoding: "ieee-p1363" } : verifyingKey;
  if (!verify("sha256", Buffer.from(`${encodedHeader}.${encodedClaims}`), options, Buffer.from(signature, "base64url"))) {
    throw new Error("Invalid Actor JWT signature");
  }
  const claims = decode(encodedClaims);
  const now = Date.now() / 1000;
  const actor = claims["actor.ate.dev"];
  if (claims.iss !== issuer || claims.sub !== `actor/${atespace}/${name}` || !Array.isArray(claims.aud) ||
    !claims.aud.includes(audience) || !(claims.exp > now && claims.nbf <= now) || claims["worker-for-actor.ate.dev"] ||
    actor?.atespace !== atespace || actor.actorName !== name || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(actor.actorUID)) {
    throw new Error("Actor JWT claims do not match the smoke run");
  }
  return actor.actorUID;
}

let receipt;
createServer(async (request, response) => {
  if (request.url === "/health") return response.writeHead(204).end();
  if (request.url === `/receipt/${nonce}` && request.method === "GET") {
    return receipt ? response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(receipt))
      : response.writeHead(404).end();
  }
  if (request.url !== `/result/${nonce}` || request.method !== "POST") return response.writeHead(404).end();
  try {
    const uid = actorUid(request.headers.authorization);
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 2048) throw new Error("Oversized fixture result");
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    receipt = { actorUid: uid, issuer, audience, subject: `actor/${atespace}/${name}`, payload };
    response.writeHead(204).end();
  } catch {
    response.writeHead(401).end();
  } finally {
    request.resume();
  }
}).listen(7070);
