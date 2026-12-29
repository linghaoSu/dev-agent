import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { withProjectToolPullConfig } from "@ci-agent/runner/src/project-tool-registry.ts";
import { ProjectToolNotStartedError, type ProjectToolBackend, type ProjectToolReference,
  type ProjectToolScope, type ProjectToolSession } from "@ci-agent/runner/src/project-tools.ts";
import type { SubstrateActorTemplateSpec, SubstrateControlClient, SubstrateEgressRule,
  SubstrateMetadata, SubstrateRef, SubstrateTag } from "@ci-agent/runner/src/substrate/control.ts";
import { SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import { imageRepository } from "../../project-tool-images.ts";
import { projectToolChannel } from "./project-tool-channel.ts";
import { buildActorResourceRequirements, ensureActorTemplate, reviewActorTemplateVersion,
  type SubstrateActorResources } from "./review-template.ts";
import type { SessionActorEndpoint } from "./session-actor-channel.ts";

type Platform = "linux/amd64" | "linux/arm64";
type Control = Pick<SubstrateControlClient, "getActorTemplate" | "createActorTemplate" | "getActor" |
  "createActor" | "startActor" | "checkpointActor" | "createPrivateRootfsTag" | "getTag" | "deleteTag" | "deleteActor">;
interface Options {
  control: Control;
  atespace: string;
  workerSelector: Record<string, string>;
  resources: SubstrateActorResources;
  helperImage: string;
  readEndpoint(): Promise<SessionActorEndpoint>;
  rules: readonly SubstrateEgressRule[];
  platform?: Platform;
}

const docker = promisify(execFile);
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const rootfs = 2;
const marker = (ref: SubstrateRef) => sha(ref.atespace + "/" + ref.name);
const cleanup = () => AbortSignal.timeout(30_000);

function pinned(image: string, digest: string) {
  const repository = imageRepository(image);
  if (!repository || !digestPattern.test(digest)) throw new Error("Invalid project tool image");
  return repository + "@" + digest;
}

type Manifest = { Descriptor?: { digest?: string; platform?: { os?: string; architecture?: string } } };

export function projectManifestDigest(result: Manifest | Manifest[], platform: Platform) {
  const candidates = Array.isArray(result) ? result : [result];
  const matches = candidates.filter(({ Descriptor }) => {
    const p = Descriptor?.platform;
    return (!p && !Array.isArray(result)) || p?.os + "/" + p?.architecture === platform;
  });
  const digest = matches[0]?.Descriptor?.digest;
  if (matches.length !== 1 || !digest || !digestPattern.test(digest)) throw new Error("Project image platform not confirmed");
  return digest;
}

// Artifact ownership can also be verified by the collector after a credential
// has been revoked. No credential or task identifier is stored in a private Tag.
function prefix(scope: ProjectToolScope) {
  const key = sha(JSON.stringify([scope.projectId, scope.environment, scope.image, scope.baseDigest, scope.version]));
  return "ci-tool-" + key.slice(0, 20) + "-";
}

function identity(id: string, scope: ProjectToolScope) {
  const [name, uid, templateUid, extra] = id.split(":");
  const owner = prefix(scope);
  if (!name.startsWith(owner) || !/^[a-f0-9]{32}$/.test(name.slice(owner.length)) ||
      !uuid.test(uid) || !uuid.test(templateUid) || extra !== undefined) {
    throw new Error("Project tool artifact ownership mismatch");
  }
  return { name, uid, templateUid };
}

function assertTag(tag: SubstrateTag | undefined, expected: SubstrateRef & { uid: string }, templateUid: string) {
  const snapshot = tag?.status?.snapshot;
  if (!tag || tag.metadata.atespace !== expected.atespace || tag.metadata.name !== expected.name ||
      tag.metadata.uid !== expected.uid || tag.metadata.deleteTime || tag.scope !== 1 || tag.status?.actorTemplateUid !== templateUid ||
      snapshot?.owner !== 2 || snapshot.fidelity !== rootfs || snapshot.durableSnapshot?.state !== 2 ||
      (snapshot.actorTemplateUid && snapshot.actorTemplateUid !== templateUid)) {
    throw new Error("Project tool private ROOTFS Tag unavailable");
  }
  return tag.metadata;
}

export function createSubstrateProjectTools(options: Options): ProjectToolBackend {
  const { control, atespace, workerSelector, helperImage } = options;
  const platform = options.platform ?? (process.arch === "arm64" ? "linux/arm64" : "linux/amd64");
  // Never propagate intake, model, GitLab or other credential injection rules.
  const rules = options.rules.filter(rule => rule.tlsPassthrough || (rule.http && !rule.http.effects));
  const anonymousPins = new Map<string, string>();

  async function templateFor(scope: ProjectToolScope, signal: AbortSignal) {
    if (!Object.keys(workerSelector).length || !/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(helperImage) ||
        !/^[0-9a-f]{64}$/.test(scope.version)) throw new Error("Invalid project tool template configuration");
    const policy = sha(JSON.stringify([platform, scope.projectId, scope.environment, scope.image, scope.pullCredential?.id, rules]));
    const template: SubstrateActorTemplateSpec = {
      metadata: { atespace, name: "" },
      workerSelector: { matchLabels: workerSelector },
      resources: buildActorResourceRequirements(options.resources),
      snapshotConfig: { preferredFidelity: rootfs, goldenSnapshotConfig: { mode: 2 } },
      volumes: [
        { name: "host", image: { reference: helperImage } },
        { name: "identity", systemInfo: { dataSources: [{ actorMetadata: { items: [{ field: 3, path: "actor-uid" }] } }] } },
      ],
      containers: [{
        name: "tool", image: pinned(scope.image, scope.baseDigest),
        command: ["/run/ci-agent-host/usr/local/bin/project-tool-host", "serve"],
        env: [{ name: "CI_AGENT_TOOL_POLICY", value: policy }],
        volumeMounts: [{ name: "host", mountPath: "/run/ci-agent-host" }, { name: "identity", mountPath: "/run/ci-agent-trust" }],
        securityContext: { runAsUser: 0, runAsGroup: 0, capabilities: {
          drop: ["ALL"], add: ["NET_BIND_SERVICE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "SETGID", "SETUID", "KILL"],
        } },
      }],
    };
    template.metadata.name = "ci-tool-" + reviewActorTemplateVersion(template);
    return (await ensureActorTemplate(control, template, signal)).metadata;
  }

  async function destroy({ name, uid, signal }: { name: string; uid: string; signal: AbortSignal }) {
    if (!name.startsWith("ci-tool-run-") || !uuid.test(name.slice("ci-tool-run-".length)) || !uuid.test(uid)) {
      throw new Error("Invalid project tool Actor identity");
    }
    for (;;) {
      signal.throwIfAborted();
      const actor = await control.getActor({ atespace, name }, signal);
      if (!actor) return;
      if (actor.metadata.uid !== uid || actor.metadata.name !== name || actor.metadata.atespace !== atespace) {
        throw new Error("Project tool Actor identity changed");
      }
      if (!actor.metadata.deleteTime) {
        try {
          const deleted = await control.deleteActor(actor.metadata, signal);
          if (deleted.metadata.uid !== uid) throw new Error("Project tool Actor deletion not confirmed");
          return;
        } catch (error) {
          // A concurrent sweep or native status update may win the UID/revision
          // precondition. Re-read before retrying the same recorded identity.
          if (!(error instanceof SubstrateControlError) || (error.code !== 5 && error.code !== 10)) throw error;
        }
      }
      await delay(200, undefined, { signal });
    }
  }

  async function launch(template: SubstrateMetadata, scope: ProjectToolScope, signal: AbortSignal, offline: boolean, sourceTag?: SubstrateMetadata) {
    signal.throwIfAborted();
    const ref = { atespace, name: "ci-tool-run-" + randomUUID() };
    // Keep the bounded create RPC alive long enough to receive the UID needed for cleanup.
    const actor = await control.createActor({ metadata: ref, actorTemplate: template, sourceTag }, cleanup());
    const metadata = actor.metadata;
    if (metadata.atespace !== ref.atespace || metadata.name !== ref.name || !uuid.test(metadata.uid)) {
      throw new Error("Project tool Actor creation not confirmed");
    }
    let untrack: (() => Promise<void>) | undefined;
    async function discard() {
      await destroy({ name: ref.name, uid: metadata.uid, signal: cleanup() });
      await untrack?.();
    }
    let channel: ReturnType<typeof projectToolChannel> | undefined;
    try {
      untrack = await scope.track?.(ref.name, metadata.uid);
      signal.throwIfAborted();
      const { actor: running } = await control.startActor(metadata, offline ? [] : rules, signal, "project-tool");
      signal.throwIfAborted();
      if (running.status.state !== 2 || running.metadata.uid !== metadata.uid || running.actorTemplate.name !== template.name ||
          running.actorTemplate.atespace !== atespace || running.sourceTag?.name !== sourceTag?.name ||
          running.sourceTag?.atespace !== sourceTag?.atespace) throw new Error("Unexpected project Actor identity");
      channel = projectToolChannel(await options.readEndpoint(), metadata);
      await channel.ready(signal);
      signal.throwIfAborted();
      let closing: Promise<void> | undefined;
      return { metadata, channel, close() {
        channel!.close();
        return closing ??= discard();
      } };
    } catch (error) {
      channel?.close();
      await discard();
      throw error;
    }
  }

  type Actor = Awaited<ReturnType<typeof launch>>;
  const transient = new Map<string, { actor: Actor; taskId: string; writable: boolean; borrowed: boolean }>();

  async function restored({ id, scope, signal }: ProjectToolReference, offline: boolean, knownTemplate?: SubstrateMetadata) {
    const ref = { atespace, ...identity(id, scope) };
    const template = knownTemplate ?? await templateFor(scope, signal);
    if (template.uid !== ref.templateUid) throw new Error("Project tool template changed");
    const source = assertTag(await control.getTag(ref, signal), ref, template.uid);
    return { actor: await launch(template, scope, signal, offline, source), proof: marker(source) };
  }

  async function coldVerify(ref: ProjectToolReference, verify: string, tools: string[]) {
    const { actor, proof } = await restored(ref, true);
    try { return await actor.channel.verify(proof, verify, tools, ref.signal); }
    finally { await actor.close(); }
  }

  function session(actor: Actor, scope: ProjectToolScope): ProjectToolSession {
    let closed = false;
    return {
      async run(input) {
        if (closed) throw new ProjectToolNotStartedError("Project tool Actor closed");
        try { return await actor.channel.run({ ...input, writable: scope.writable && input.writable }); }
        catch (error) {
          if (!(error instanceof ProjectToolNotStartedError)) {
            closed = true;
            await actor.close();
          }
          throw error;
        }
      },
      async close() { closed = true; await actor.close(); },
    };
  }

  return {
    destroy,
    async resolve({ image, pullCredential, signal }) {
      signal.throwIfAborted();
      // docker manifest talks directly to the registry. No Docker daemon,
      // project checkout or registry secret is exposed to the Actor.
      const immutable = !pullCredential && /@sha256:[0-9a-f]{64}$/.test(image);
      const cached = immutable && anonymousPins.get(image);
      if (cached) return { digest: cached, baseId: pinned(image, cached) };
      try {
        const digest = await withProjectToolPullConfig(image, pullCredential, async dir => {
          const { stdout } = await docker("docker", ["--config", dir, "manifest", "inspect", "--verbose", image],
            { signal, timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 });
          return projectManifestDigest(JSON.parse(stdout), platform);
        });
        if (immutable) anonymousPins.set(image, digest);
        return { digest, baseId: pinned(image, digest) };
      } catch {
        signal.throwIfAborted();
        throw new Error("Project tool registry manifest unavailable");
      }
    },
    async prepare({ baseId, scope, script, verify, tools = [], signal, parent }) {
      if (baseId !== pinned(scope.image, scope.baseDigest)) throw new Error("Project tool base changed");
      const template = await templateFor(scope, signal);
      const tagRef = { atespace, name: prefix(scope) + randomBytes(16).toString("hex") };
      const proof = marker(tagRef);
      const fullScript = parent?.fullScript ?? script;
      let producer: Actor | undefined;
      let inheritedBytes = 0;
      if (parent) {
        const previous = { ...scope, version: parent.version };
        identity(parent.id, previous);
        if (transient.has(parent.id) || !Number.isSafeInteger(parent.bytes) || parent.bytes < 0) {
          throw new Error("Invalid project tool parent");
        }
        try {
          // Clone only a leased private Tag, never the active task Actor.
          // The host consumes the predecessor proof before installing the delta.
          const copy = await restored({ id: parent.id, scope: previous, signal }, false, template);
          producer = copy.actor;
          inheritedBytes = parent.bytes + await producer.channel.warm(proof, script, signal, copy.proof);
          if (!Number.isSafeInteger(inheritedBytes)) throw new Error("Invalid project tool footprint");
        } catch {
          await producer?.close();
          signal.throwIfAborted();
          producer = undefined;
        }
      }
      const rebuilt = Boolean(parent && !producer);
      const source = producer ?? await launch(template, scope, signal, false);
      let missReason = "ROOTFS 快照不可用，已在本次任务重新预热";
      let attemptedCopy = false;
      try {
        const bytes = producer ? inheritedBytes : await source.channel.warm(proof, fullScript, signal);
        try {
          const saved = await control.checkpointActor(source.metadata, signal);
          const current = saved.status.snapshots?.find(s => s.generation === saved.status.lastAssignedGeneration);
          if (current?.fidelity !== rootfs) throw new Error("ROOTFS checkpoint unavailable");
          signal.throwIfAborted();
          attemptedCopy = true;
          // Finish the bounded copy before deciding whether this attempt must delete its Tag.
          const tag = await control.createPrivateRootfsTag(tagRef, saved.metadata, template.uid, cleanup());
          signal.throwIfAborted();
          const id = [tagRef.name, tag.metadata.uid, template.uid].join(":");
          missReason = "ROOTFS 恢复验证失败，已在本次任务重新预热";
          const digests = await coldVerify({ id, scope, signal }, verify, tools);
          return { id, bytes, digests, ...(rebuilt && { missReason: "父版本恢复失败，已从基础镜像重新预热" }) };
        } catch {
          // A rejected copy can still exist remotely. Only delete this exact
          // producer's uniquely named copy, using its native UID and revision.
          const bounded = cleanup();
          const failed = attemptedCopy ? await control.getTag(tagRef, bounded) : undefined;
          if (failed?.sourceActor.name === source.metadata.name && failed.sourceActor.atespace === atespace &&
              (!failed.status?.sourceActorUid || failed.status.sourceActorUid === source.metadata.uid)) {
            await control.deleteTag(failed.metadata, bounded);
          }
          signal.throwIfAborted();
        }
      } finally { await source.close(); }

      // VOLUME and failed restores are never published. Rebuild in a fresh
      // private Actor and hold it only for the task that requested the tools.
      const actor = await launch(template, scope, signal, false);
      try {
        const bytes = await actor.channel.warm(proof, fullScript, signal);
        const digests = await actor.channel.verify(proof, verify, tools, signal);
        const id = [tagRef.name, actor.metadata.uid, template.uid].join(":");
        transient.set(id, { actor, taskId: scope.taskId, writable: scope.writable, borrowed: false });
        return { id, bytes, temporary: true, digests, missReason };
      } catch (error) {
        await actor.close();
        throw error;
      }
    },
    async verify({ verify, tools = [], digests, ...ref }) {
      if (transient.has(ref.id)) return false;
      try {
        const actual = await coldVerify(ref, verify, tools);
        return !digests || isDeepStrictEqual(actual, digests);
      } catch {
        ref.signal.throwIfAborted();
        return false;
      }
    },
    async open(ref) {
      const { id, scope, signal } = ref;
      signal.throwIfAborted();
      const active = transient.get(id);
      if (active) {
        identity(id, scope);
        if (active.borrowed || active.taskId !== scope.taskId || active.writable !== scope.writable) {
          throw new Error("Temporary project tool Actor ownership mismatch");
        }
        active.borrowed = true;
        return session(active.actor, scope);
      }
      const { actor, proof } = await restored(ref, false);
      try {
        await actor.channel.verify(proof, "", [], signal);
        return session(actor, scope);
      } catch (error) {
        await actor.close();
        throw error;
      }
    },
    async remove({ id, scope, signal }) {
      const ref = { atespace, ...identity(id, scope) };
      const active = transient.get(id);
      if (active) {
        if (active.taskId !== scope.taskId) throw new Error("Temporary project tool Actor ownership mismatch");
        await active.actor.close();
        transient.delete(id);
        return;
      }
      const tag = await control.getTag(ref, signal);
      if (!tag || tag.metadata.deleteTime) return;
      if (tag.metadata.uid !== ref.uid || tag.status?.actorTemplateUid !== ref.templateUid || tag.scope !== 1) {
        throw new Error("Project tool Tag ownership mismatch");
      }
      await control.deleteTag(tag.metadata, signal);
    },
  };
}
