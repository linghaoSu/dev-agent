import { constants, createPrivateKey, createPublicKey, generateKeyPairSync, privateDecrypt, randomUUID, sign } from "node:crypto";
import { constants as fs } from "node:fs";
import { chmod, link, lstat, open, readFile, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const scope = "dev-agent.substrate.session.boot.v1";
const root = "/run/ci-agent-session-control";
const file = root + "/boot-key.pem";
const uidPath = "/run/ci-agent-trust/actor-uid";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function readKey() {
  const key = await open(file, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
  try {
    const stat = await key.stat();
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o777) !== 0o400 || stat.size > 4096) throw new Error("Invalid Session boot key");
    return createPrivateKey(await key.readFile("utf8"));
  } finally { await key.close(); }
}

async function keyForBoot() {
  const directory = await lstat(root);
  if (!directory.isDirectory() || directory.uid !== 0) throw new Error("Invalid Session boot storage");
  await chmod(root, 0o700);
  try { return await readKey(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }

  const temporary = root + "/.new-key-" + randomUUID();
  const key = await open(temporary, "wx", 0o400);
  try {
    try {
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
      await key.writeFile(privateKey.export({ format: "pem", type: "pkcs8" }));
      await key.sync();
    } finally { await key.close(); }
    try { await link(temporary, file); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const directoryHandle = await open(root, "r");
    try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
    return readKey();
  } finally { await rm(temporary, { force: true }); }
}

export async function requestSessionBinding(origin) {
  const endpoint = URL.parse(origin);
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.origin !== origin) throw new Error("Invalid Session bootstrap origin");
  const actorUid = (await readFile(uidPath, "utf8")).trim();
  if (!uuid.test(actorUid)) throw new Error("The native Actor UID is unavailable");
  const privateKey = await keyForBoot();
  const bootId = randomUUID();
  const issuedAt = Date.now();
  const message = Buffer.from([scope, actorUid, bootId, issuedAt].join("\n"));
  const signature = sign("sha256", message, { key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength: constants.RSA_PSS_SALTLEN_DIGEST }).toString("base64url");
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).toString("base64url");
  const signal = AbortSignal.timeout(45_000);
  const body = JSON.stringify({ publicKey, bootId, issuedAt, signature });
  for (;;) {
    const response = await fetch(origin + "/internal/substrate/session/bootstrap", {
      method: "POST", body, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { authorization: "Bearer substrate-egress-placeholder", "content-type": "application/json" },
    }).catch(() => undefined);
    if (response?.ok) {
      const { sealedCapability, ...binding } = await response.json();
      if (binding.actorUid !== actorUid || binding.generation !== bootId || binding.origin !== origin ||
          typeof sealedCapability !== "string" || !/^[A-Za-z0-9_-]{512}$/.test(sealedCapability)) {
        throw new Error("Session bootstrap identity changed");
      }
      const capability = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
        Buffer.from(sealedCapability, "base64url")).toString("utf8");
      return { ...binding, capability };
    }
    await response?.body?.cancel();
    if (response && ![404, 429, 502, 503, 504].includes(response.status)) throw new Error("Session bootstrap rejected the Actor");
    await delay(500, undefined, { signal });
  }
}
