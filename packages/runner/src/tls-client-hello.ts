import type { Duplex } from "node:stream";

const handshakeRecord = 22;
const clientHelloMessage = 1;
const maxHandshakeBytes = 32 * 1024;
const maxRecordBytes = 16 * 1024;
const serverNameExtension = 0;
const encryptedClientHelloExtension = 0xfe0d;

const refused = () => new Error("The model tunnel requires a matching TLS server name");

/** Inspect the plaintext RFC 8446 ClientHello without terminating the client's TLS session. */
export async function readTlsClientHello(
  client: Duplex, head: Buffer, expectedServerName: string, signal: AbortSignal,
): Promise<Buffer[]> {
  const iterator = client.iterator({ destroyOnReturn: false });
  const prefix = head.length ? [head] : [];
  let received = head.length;
  let pending = head;
  const abort = () => { client.destroy(); };
  signal.addEventListener("abort", abort, { once: true });
  const read = async (length: number) => {
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      if (!pending.length) {
        const next = await iterator.next();
        if (next.done || !Buffer.isBuffer(next.value)) throw refused();
        pending = next.value;
        received += pending.length;
        if (received > maxHandshakeBytes) throw refused();
        prefix.push(pending);
      }
      const copied = pending.copy(bytes, offset, 0, length - offset);
      offset += copied;
      pending = pending.subarray(copied);
    }
    return bytes;
  };

  try {
    signal.throwIfAborted();
    if (received > maxHandshakeBytes) throw refused();
    const handshake = Buffer.alloc(maxHandshakeBytes);
    let length = 0;
    while (true) {
      const header = await read(5);
      const recordBytes = header.readUInt16BE(3);
      if (header[0] !== handshakeRecord || header[1] !== 3 || header[2]! > 3 ||
          !recordBytes || recordBytes > maxRecordBytes || length + recordBytes > handshake.length) throw refused();
      const record = await read(recordBytes);
      length += record.copy(handshake, length);
      if (length < 4) continue;
      const helloSize = 4 + handshake.readUIntBE(1, 3);
      if (handshake[0] !== clientHelloMessage || helloSize > handshake.length) throw refused();
      if (length < helloSize) continue;
      if (length !== helloSize) throw refused();
      checkServerName(handshake.subarray(4, helloSize), expectedServerName);
      return prefix;
    }
  } finally {
    signal.removeEventListener("abort", abort);
    await iterator.return?.(undefined);
  }
}

function checkServerName(hello: Buffer, expectedName: string) {
  let offset = 0;
  const take = (size: number) => {
    if (offset + size > hello.length) throw refused();
    const field = hello.subarray(offset, offset + size);
    offset += size;
    return field;
  };
  take(34); // legacy_version and random
  take(take(1)[0]!); // legacy_session_id
  take(take(2).readUInt16BE()); // cipher_suites
  take(take(1)[0]!); // legacy_compression_methods
  if (take(2).readUInt16BE() !== hello.length - offset) throw refused();
  let serverNameFound = false;
  const expected = Buffer.from(expectedName, "ascii");
  while (offset < hello.length) {
    const type = take(2).readUInt16BE();
    const body = take(take(2).readUInt16BE());
    // ECH can carry a different inner name. The relay cannot validate it.
    if (type === encryptedClientHelloExtension) throw refused();
    if (type !== serverNameExtension) continue;
    // RFC 6066 §3 permits at most one host_name. Only that exact DNS name is admitted.
    if (serverNameFound || body.length < 5 || body.readUInt16BE(0) !== body.length - 2 || body[2] !== 0 ||
        body.readUInt16BE(3) !== body.length - 5 || !body.subarray(5).equals(expected)) throw refused();
    serverNameFound = true;
  }
  if (!serverNameFound) throw refused();
}
