import { strict as assert } from "node:assert";
import { once } from "node:events";

import type { AppConfig } from "../../apps/server/src/config.ts";
import { composePrivateReviewQuestions } from "../../apps/server/src/modules/review-view/private-question-composition.ts";
import { PrismaTaskStore } from "../../apps/server/src/prisma-store.ts";
import { createAgentRunner } from "../../apps/server/src/runner-backend.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { openDockerPrivateQuestionDatabase } from "./questions.ts";

type Composition = Parameters<typeof composePrivateReviewQuestions>[0];
type Login = NonNullable<Awaited<ReturnType<Composition["userAuth"]["authenticateUserId"]>>>;
type GitLab = ReturnType<Composition["gitlab"]["asUser"]>;
export interface RestartWorkerInput {
  config: AppConfig;
  queueName: string;
  upstream: string;
  stopBeforeSettlement: boolean;
  user: Login;
  project: Awaited<ReturnType<GitLab["getProject"]>>;
  mr: Awaited<ReturnType<GitLab["getMergeRequest"]>>;
  versions: Awaited<ReturnType<GitLab["listMergeRequestDiffVersions"]>>;
  version: Awaited<ReturnType<GitLab["getMergeRequestDiffVersion"]>>;
}

const [input] = await once(process, "message") as [RestartWorkerInput];
const rawDb = await openDockerPrivateQuestionDatabase();
const db = new Proxy(rawDb, {
  get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    if (property === "$executeRaw" && input.stopBeforeSettlement) {
      return (query: { sql?: string }, ...args: unknown[]) => {
        if (query.sql?.includes(`SET status = 'COMPLETED', answer = q."stagedAnswer"`)) {
          // stage() has committed through real PG; wait at the next call until killed.
          process.send?.("staged");
          return new Promise(() => {});
        }
        return value.call(target, query, ...args);
      };
    }
    return typeof value === "function" ? value.bind(target) : value;
  },
}) as unknown as Composition["db"];
const store = new PrismaTaskStore(rawDb);
const { config, user } = input;
const queue = createTaskQueue(process.env.EVIDENCE_FIXTURE_REDIS, { name: input.queueName });
const composition = await composePrivateReviewQuestions({
  db, axAvailable: false, userAuth: { enabled: true, authenticateUserId: async id => id === user.id ? user : undefined },
  gitlab: {
    projectAccess: async () => 30,
    asUser: () => ({
      getProject: async () => input.project, getMergeRequest: async () => input.mr,
      listMergeRequestDiffVersions: async () => input.versions, getMergeRequestDiffVersion: async () => input.version,
    }) as GitLab,
  },
  docker: {
    config, store,
    credentialGitLab: {
      getUser: async id => ({ id, state: "active" }), getProjectMemberAll: async () => ({ access_level: 30 }),
      getGroupMemberAll: async () => undefined,
    },
    modelUpstream: {
      redactionSecrets: [],
      fetch: (url, init) => {
        assert.equal(String(url), "https://api.openai.com/v1/responses");
        return fetch(input.upstream, init);
      },
    },
  },
});
assert(composition.worker?.dispatchDocker);
const worker = createWorkerForQueue({ config, store, runner: createAgentRunner("docker"), queue, privateQuestions: composition.worker });
queue.start(taskId => worker.processTask(taskId));
process.send?.("ready");
