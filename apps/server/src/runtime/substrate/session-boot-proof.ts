import { constants, createHmac, createPublicKey, publicEncrypt, verify } from "node:crypto";
import { z } from "zod";

const scope = "dev-agent.substrate.session.boot.v1";
const tokenScope = "dev-agent.substrate.session.ingress.v1";
const wire = z.string().regex(/^[A-Za-z0-9_-]{1,1536}$/);

export const sessionBootRequest = z.object({
  publicKey: wire,
  bootId: z.string().uuid(),
  issuedAt: z.number().int().safe().positive(),
  signature: wire,
}).strict();

export type SessionBootRequest = z.infer<typeof sessionBootRequest>;
export interface SessionBootIdentity {
  actorUid: string;
  sessionId: string;
  headSha: string;
  gitlabUserId: number;
}

function rsaPublicKey(publicKey: string) {
  const encoded = Buffer.from(publicKey, "base64url");
  if (encoded.toString("base64url") !== publicKey) throw new Error("Invalid Session boot key");
  const key = createPublicKey({ key: encoded, format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails?.modulusLength !== 3072
    || key.asymmetricKeyDetails.publicExponent !== 65537n) throw new Error("Invalid Session boot key");
  return key;
}

export function authenticatedSessionBoot(actorUid: string, request: SessionBootRequest, now: number): boolean {
  if (Math.abs(now - request.issuedAt) > 60_000) return false;
  try {
    const key = rsaPublicKey(request.publicKey);
    const message = Buffer.from([scope, actorUid, request.bootId, request.issuedAt].join("\n"));
    return verify("sha256", message, { key, padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, Buffer.from(request.signature, "base64url"));
  } catch {
    return false;
  }
}

export function deriveSessionIngressCapability(secret: Buffer, identity: SessionBootIdentity, bootId: string): string {
  if (secret.length < 32) throw new Error("Invalid Session server secret");
  return createHmac("sha256", secret).update(JSON.stringify([tokenScope, identity.actorUid, identity.sessionId,
    identity.headSha, identity.gitlabUserId, bootId])).digest("base64url");
}

export function sealSessionIngressCapability(publicKey: string, capability: string): string {
  return publicEncrypt({ key: rsaPublicKey(publicKey), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(capability, "utf8")).toString("base64url");
}
