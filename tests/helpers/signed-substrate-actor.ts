import { SUBSTRATE_REVIEW_AUDIENCE, substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";

// Temporary issuer for the native fixtures. The subject is always the tested Actor.
const actorSigningKey = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
export async function signedReviewActor(actor: { atespace: string; name: string; uid: string },
  audience = SUBSTRATE_REVIEW_AUDIENCE, signer?: Awaited<ReturnType<typeof actorSigningKey>>) {
  const issuer = "https://identity.example.test";
  const actorKey = signer ?? await actorSigningKey();
  const jwtPart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = { iss: issuer, aud: audience, sub: `actor/${actor.atespace}/${actor.name}`,
    iat: issuedAt, nbf: issuedAt, exp: issuedAt + 60,
    "actor.ate.dev": { atespace: actor.atespace, actorName: actor.name, actorUID: actor.uid } };
  const unsigned = `${jwtPart({ alg: "ES256", typ: "JWT" })}.${jwtPart(payload)}`;
  const jwt = `${unsigned}.${Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
    actorKey.privateKey, Buffer.from(unsigned))).toString("base64url")}`;
  const headers = { authorization: `Bearer ${jwt}`, "content-type": "application/json" };
  const keySource = async () => actorKey.publicKey;
  return { jwt, headers, keySource, issuer, actorKey, verify: substrateActorVerifier(issuer, keySource) };
}
