import { createHash, createPublicKey, verify } from "node:crypto";

function canonicalBase64(value: string, size: number): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === size && decoded.toString("base64url") === value;
}

export function isManagerPublicKey(value: string): boolean {
  return value.length === 43 && canonicalBase64(value, 32);
}

export interface ManagerProof { rawBody: Buffer; signature: string; }

export function verifyManagerProof(publicKey: string, runId: string, actorUid: string, proof: ManagerProof,
  kind: "result" | "git-candidate" | "browser-artifacts" | "browser-recording" | "browser-preview" | "browser-seal" | "task-env" | "mr-workspace" | "activity" | "test-request" | "project-tools" = "result"): boolean {
  return verifyActorProof(publicKey, runId, actorUid, proof, "review." + kind);
}

export function verifyPrivateQuestionProof(publicKey: string, runId: string, actorUid: string, proof: ManagerProof,
  kind: "responses" | "result" | "direction"): boolean {
  return verifyActorProof(publicKey, runId, actorUid, proof, "private-question." + kind);
}

function verifyActorProof(publicKey: string, runId: string, actorUid: string, proof: ManagerProof, domain: string): boolean {
  if (!isManagerPublicKey(publicKey) || proof.signature.length !== 86 || !canonicalBase64(proof.signature, 64)) return false;
  const digest = createHash("sha256").update(proof.rawBody).digest();
  const signed = Buffer.concat([Buffer.from(`ci-agent.substrate.${domain}.v1\n${runId}\n${actorUid}\n`), digest]);
  const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: publicKey } });
  return verify(null, signed, key, Buffer.from(proof.signature, "base64url"));
}
