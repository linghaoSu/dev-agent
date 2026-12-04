import { randomBytes } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Serialisation for the small JSON state files the console owns
 * (`providers.json`, `verification.json`).
 *
 * Both are read-modify-write: load the whole record, replace one agent's
 * entry, write it back. Two concurrent requests that interleave their reads
 * both write a record missing the other's change, and the second write wins —
 * so selecting a provider for `codex` while a `claude` probe finishes silently
 * drops one of them.
 *
 * A per-path promise chain removes the interleaving WITHIN this process, which
 * is where the races Codex reproduced actually live: one server handling two
 * console requests. It is deliberately NOT a cross-process lock — see the
 * caveat on `serializeFileWrites`.
 */
const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `operation` after every previously queued operation for `key` has
 * settled, and returns its result.
 *
 * Scope: in-process only. Two server replicas sharing a credential directory
 * can still interleave; the atomic rename in `writeJsonFileAtomic` keeps each
 * individual file readable (never half-written), but a lost update remains
 * possible in that deployment shape. Multi-replica deployments do not share
 * `providerAuthDir` today.
 */
export async function serializeFileWrites<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  // Chain off a swallowed copy: one failed operation must not poison every
  // later write to the same file.
  const run = previous.catch(() => undefined).then(operation);
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  try {
    return await run;
  } finally {
    // Drop the entry only if nothing queued behind us, so the map does not
    // grow without bound across a long-lived process.
    if (queues.get(key) === tail) {
      queues.delete(key);
    }
  }
}

/**
 * Atomic 0600 write: content lands in a uniquely-named temp file and is then
 * renamed over the target, so a reader sees either the old file or the new one.
 *
 * The temp name carries random bytes as well as pid+time: two writes in the
 * same millisecond from the same process would otherwise pick the same temp
 * path and clobber each other's partial content before either rename ran.
 */
async function atomicWrite0600(file: string, content: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, file);
}

/** Contract: the small JSON state files this module serialises. */
export async function writeJsonFileAtomic(file: string, content: string): Promise<void> {
  await atomicWrite0600(file, content);
}

/**
 * Contract: secret files that runners bind-mount live, so a partially written
 * auth.json must never be observable. The temp file must stay in the target's
 * own directory — a rename across the bind mount boundary fails with EXDEV.
 *
 * Accepts bytes as well as text: the credential migration copies a source file
 * verbatim, and a utf8 round-trip would replace any invalid sequence and so
 * change the fingerprint it is copied to preserve.
 */
export async function writeSecretFile(file: string, content: string | Uint8Array): Promise<void> {
  await atomicWrite0600(file, content);
}
