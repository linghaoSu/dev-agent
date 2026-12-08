import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import type { Task } from "@ci-agent/shared";
import type { AxClient, AxTask } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { sessionGitRepositories } from "../../../git-credential-grant.ts";
import { hasReadScope, hasWriteScope, type GitLabUserAuth } from "../../../http/gitlab-user-auth.ts";
import { DEVELOPER_ACCESS } from "../../../http/route-access.ts";
import type { TaskStore } from "../../../store.ts";
import { assertAxBorrowedTask } from "./borrowed-retirement.ts";
import { startAxOwnedGit } from "./owned-git.ts";
import { axSessionExecutionId, ownedAxSessionRuntime, readAxSessionCheckpoint } from "./runtime.ts";

/** GitLab authentication stays on the host. The Guest only gets its scoped loopback repository. */
export async function startAxBorrowedWorkspaceGit(input: {
  db: PrismaClient; claim: Parameters<typeof ownedAxSessionRuntime>[1]; source: Task; native: AxTask;
  store: Pick<TaskStore, "getTask" | "getMergeRequestLifecycle">;
  client: Pick<AxClient, "getTask" | "verifyRunningPinnedActor">;
  guest: AxGuestClient; auth: Pick<GitLabUserAuth, "authenticateUserId" | "hasProjectAccess">;
  gitlabUrl: string; deadline: number; startupSignal: AbortSignal;
}) {
  const { db, claim, source, native, store, client } = input;
  const mr = source.mergeRequest;
  if (!mr || source.id !== claim.taskId) throw new Error("AX Workspace Git requires its original MR");
  const repositories = sessionGitRepositories(source);
  const ref = { name: native.metadata.name, atespace: native.metadata.atespace };
  const check = async (write: boolean, verifyActor: boolean) => {
    const saved = readAxSessionCheckpoint((await ownedAxSessionRuntime(db, claim, true)).checkpointJson);
    if (!saved.borrowedWorkspace?.actorUid || saved.borrowedWorkspace.retirement || !saved.sandboxTaskGeneration ||
        !isDeepStrictEqual(saved.execution.task, ref)) return false;
    const workspace = saved.execution.executionId === axSessionExecutionId(claim.sessionId, claim.gitlabUserId, "workspace");
    if (workspace ? write || !["starting", "running"].includes(saved.phase)
      : saved.phase !== "running" || !saved.processId || saved.credentialGuest?.phase !== "ready" ||
        saved.credentialGuest.appServer?.phase !== "running") return false;
    if (verifyActor) {
      const signal = AbortSignal.timeout(5_000);
      const observed = await client.getTask(ref, signal);
      assertAxBorrowedTask(observed, { task: ref, template: saved.borrowedWorkspace.template,
        actorUid: saved.borrowedWorkspace.actorUid, generation: saved.sandboxTaskGeneration });
      if (observed.spec.image !== saved.sandboxImage || !await client.verifyRunningPinnedActor(observed, signal)) return false;
    }
    return true;
  };
  return startAxOwnedGit({ ...input, task: ref, repositories,
    accessToken: async write => {
      if (!await check(write, false)) return;
      const user = await input.auth.authenticateUserId(claim.gitlabUserId);
      if (!user || user.id !== claim.gitlabUserId || !hasReadScope(user) || (write && !hasWriteScope(user)) ||
          !await input.auth.hasProjectAccess(user, source.project.id, DEVELOPER_ACCESS)) return;
      const [current, lifecycle] = await Promise.all([
        store.getTask(claim.taskId), store.getMergeRequestLifecycle(source.project.id, mr.iid),
      ]);
      if (!current || current.project.id !== source.project.id || current.mergeRequest?.iid !== mr.iid ||
          current.headSha !== source.headSha || current.generation !== source.generation ||
          !isDeepStrictEqual(repositories, sessionGitRepositories(current)) || lifecycle?.status !== "OPEN" ||
          lifecycle.headSha !== current.headSha || lifecycle.generation !== current.generation ||
          !await check(write, true)) return;
      return user.accessToken;
    },
  });
}
