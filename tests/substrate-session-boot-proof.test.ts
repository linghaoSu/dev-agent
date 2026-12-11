import { constants, generateKeyPairSync, privateDecrypt, randomUUID, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  authenticatedSessionBoot, deriveSessionIngressCapability, sealSessionIngressCapability,
} from "../apps/server/src/runtime/substrate/session-boot-proof.ts";

describe("native Session boot capability", () => {
  it("binds each epoch to the Actor UID and encrypts its capability for the boot owner", () => {
    const now = Date.now();
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
    const actorUid = randomUUID(), bootId = randomUUID();
    const message = Buffer.from(["dev-agent.substrate.session.boot.v1", actorUid, bootId, now].join("\n"));
    const request = {
      bootId, issuedAt: now, publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
      signature: sign("sha256", message, { key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: constants.RSA_PSS_SALTLEN_DIGEST }).toString("base64url"),
    };
    expect(authenticatedSessionBoot(actorUid, request, now)).toBe(true);
    expect(authenticatedSessionBoot(randomUUID(), request, now)).toBe(false);
    expect(authenticatedSessionBoot(actorUid, request, now + 60_001)).toBe(false);
    expect(authenticatedSessionBoot(actorUid, { ...request, bootId: randomUUID() }, now)).toBe(false);

    const secret = Buffer.alloc(32, 7);
    const identity = { actorUid, sessionId: randomUUID(), headSha: "a".repeat(40), gitlabUserId: 17 };
    const capability = deriveSessionIngressCapability(secret, identity, bootId);
    const sealed = sealSessionIngressCapability(request.publicKey, capability);
    const opened = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(sealed, "base64url"));
    expect(opened.toString()).toBe(capability);
    expect(deriveSessionIngressCapability(secret, { ...identity, gitlabUserId: 18 }, bootId)).not.toBe(capability);
    expect(deriveSessionIngressCapability(secret, identity, randomUUID())).not.toBe(capability);
  });
});
