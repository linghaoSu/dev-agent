import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { GitLabGroup, GitLabProject } from "@ci-agent/gitlab";
import { SCOPE_SETTINGS_ACCESS } from "./scope-gate.ts";
import { oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import type { AgentCredentialStore } from "../store.ts";

const MAX_SEARCH_LENGTH = 255;

/**
 * In-flight membership probes for the bound-scopes route. GitLab rate limits
 * per user, and a deployment with hundreds of bound scopes would otherwise
 * fire all of them at once the moment anyone opens the settings page.
 */
const BOUND_PROBE_CONCURRENCY = 8;

/**
 * Hard ceiling on bound scopes probed per kind. Past this the response is
 * marked degraded rather than spending an unbounded number of GitLab requests
 * on one page load — the console then says the list may be incomplete instead
 * of hanging until the request times out.
 */
const MAX_BOUND_PROBES = 400;

/**
 * Wall-clock budget for the whole bound-scopes route, shared by both kinds.
 * The concurrency pool bounds requests in flight, not elapsed time: with
 * GitLab timing out at 45s a request, 800 scopes eight at a time is an hour of
 * a spinning settings page. 10s keeps the page responsive; whatever was not
 * probed by then is dropped and the list is flagged as incomplete.
 */
const BOUND_PROBE_BUDGET_MS = 10_000;

export interface CredentialTargetItem {
  kind: "project" | "group";
  /** Sent back verbatim when binding: project id as a string, group `full_path`. */
  ref: string;
  label: string;
  /**
   * Effective access level. Omitted for groups: `GET /groups` does not report
   * the caller's own membership level, and probing each group for it would be
   * one extra request per row.
   */
  accessLevel?: number;
  /** Bindings currently on this scope, so the console can list "已绑定" without N reads. */
  bindingCount: number;
}

export interface CredentialTargetsGitLab {
  listMemberProjects(options: {
    minAccessLevel?: number;
    archived?: boolean;
    maxPages?: number;
    page?: number;
    perPage?: number;
    search?: string;
  }): Promise<{ items: GitLabProject[]; truncated: boolean }>;
  listMemberGroups(options: {
    minAccessLevel?: number;
    maxPages?: number;
    page?: number;
    perPage?: number;
    search?: string;
  }): Promise<{ items: GitLabGroup[]; truncated: boolean }>;
  /**
   * Label plus `permissions` for one already-bound project. `signal` carries
   * the route's remaining time budget so a stalled request is cut short rather
   * than running out the client's own timeout.
   */
  getProject(projectId: number | string, signal?: AbortSignal): Promise<GitLabProject>;
  /**
   * Effective (direct or inherited) membership. Needed because `getProject`
   * reports `permissions` as null for some inherited memberships; see
   * `GitLabClient.getProjectAccessLevel`.
   */
  getProjectMemberAll(
    projectId: number | string,
    userId: number,
    signal?: AbortSignal,
  ): Promise<{ access_level?: number } | undefined>;
  getGroupMemberAll(
    groupPath: number | string,
    userId: number,
    signal?: AbortSignal,
  ): Promise<{ access_level?: number } | undefined>;
}

export interface CredentialTargetRoutesDeps {
  userAuth: Pick<GitLabUserAuth, "enabled">;
  gitlabUserClientFactory: (accessToken: string) => CredentialTargetsGitLab;
  store: Pick<AgentCredentialStore, "listCredentialBindingsForTargets" | "countCredentialBindingsByTargetKind">;
  /** Monotonic clock for the probe budget; injectable so tests need not wait it out. */
  now?: () => number;
}

function projectAccessLevel(project: GitLabProject): number {
  return Math.max(
    project.permissions?.project_access?.access_level ?? 0,
    project.permissions?.group_access?.access_level ?? 0,
  );
}

function parsePage(raw: string | undefined): number | BindingPageError {
  if (raw === undefined || raw === "") return 1;
  if (!/^\d+$/.test(raw)) return { error: "page 必须为正整数", code: "invalid_request" };
  const page = Number(raw);
  if (!Number.isInteger(page) || page < 1) return { error: "page 必须为正整数", code: "invalid_request" };
  return page;
}

function parseSearch(raw: unknown): string | BindingPageError {
  if (raw === undefined || raw === "") return "";
  if (typeof raw !== "string") return { error: "search 必须为字符串", code: "invalid_request" };
  const search = raw.trim();
  if (search.length > MAX_SEARCH_LENGTH) {
    return { error: `search 不能超过 ${MAX_SEARCH_LENGTH} 个字符`, code: "invalid_request" };
  }
  return search;
}

interface BindingPageError {
  error: string;
  code: "invalid_request";
}

/**
 * `GET /api/credential-targets?kind=project|group&page=&search=` — one GitLab
 * page of the scopes the signed-in user may bind a credential to.
 *
 * Authorization is delegated entirely to GitLab by acting with the caller's own
 * OAuth token: the listings only ever contain objects they are a member of. The
 * console-wide `hasProjectAccess` is deliberately not used here — it waves
 * everything through when OAuth is off, which is the opposite of what a scope
 * picker needs.
 */
export function registerCredentialTargetRoutes(
  fastify: FastifyInstance,
  deps: CredentialTargetRoutesDeps,
): void {
  const now = deps.now ?? Date.now;
  fastify.get("/api/credential-targets", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!deps.userAuth.enabled) {
      return reply.code(503).send({ error: "凭证绑定需要配置 GitLab OAuth", code: "oauth_required" });
    }
    const user = oauthUserFromRequest(request);
    if (!user) {
      return reply.code(401).send({ error: "需要 GitLab 登录", code: "unauthorized" });
    }
    const query = request.query as { kind?: string; page?: string; search?: unknown };
    const kind = query.kind;
    if (kind !== "project" && kind !== "group") {
      return reply.code(400).send({ error: "kind 必须为 project 或 group", code: "invalid_request" });
    }
    const page = parsePage(query.page);
    if (typeof page !== "number") {
      return reply.code(400).send({ error: page.error, code: page.code });
    }
    const search = parseSearch(query.search);
    if (typeof search !== "string") {
      return reply.code(400).send({ error: search.error, code: search.code });
    }

    const gitlab = deps.gitlabUserClientFactory(user.accessToken);
    let targets: Array<Omit<CredentialTargetItem, "bindingCount">>;
    let truncated: boolean;
    try {
      if (kind === "project") {
        const projects = await gitlab.listMemberProjects({
          minAccessLevel: SCOPE_SETTINGS_ACCESS,
          archived: false,
          page,
          ...(search ? { search } : {}),
        });
        truncated = projects.truncated;
        targets = projects.items.map((project) => {
          const accessLevel = projectAccessLevel(project);
          return {
            kind: "project" as const,
            ref: String(project.id),
            label: project.path_with_namespace,
            ...(accessLevel > 0 ? { accessLevel } : {}),
          };
        });
      } else {
        const groups = await gitlab.listMemberGroups({
          minAccessLevel: SCOPE_SETTINGS_ACCESS,
          page,
          ...(search ? { search } : {}),
        });
        truncated = groups.truncated;
        // `full_path` is carried through byte for byte: it is the binding key,
        // and any case folding here would bind a scope that never resolves.
        targets = groups.items.map((group) => ({
          kind: "group" as const,
          ref: group.full_path,
          label: group.full_path,
        }));
      }
    } catch (error) {
      request.log.warn({ error, kind }, "Failed to list credential targets from GitLab");
      return reply
        .code(503)
        .send({ error: "暂时无法向 GitLab 读取可绑定范围，请稍后重试", code: "access_check_unavailable" });
    }

    // Counted against the caller's own permitted set only: a binding on a
    // scope they cannot see stays invisible, same as the picker itself.
    const bindings = await deps.store.listCredentialBindingsForTargets(
      targets.map((target) => ({ targetKind: target.kind, targetRef: target.ref })),
    );
    const counts = new Map<string, number>();
    for (const binding of bindings) {
      const key = `${binding.targetKind}:${binding.targetRef ?? ""}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const withCounts: CredentialTargetItem[] = targets.map((target) => ({
      ...target,
      bindingCount: counts.get(`${target.kind}:${target.ref}`) ?? 0,
    }));
    return {
      targets: withCounts,
      truncated,
      ...(truncated ? { nextPage: page + 1 } : {}),
    };
  });

  /**
   * `GET /api/credential-targets/bound` — every scope that already carries a
   * credential AND that the caller is a Developer of, both kinds at once.
   *
   * Driven from the bindings table rather than from the membership listing the
   * picker pages through: a scope bound on page 7 was invisible in the console
   * until the operator happened to scroll or search it into the cache, which
   * read as "nothing is bound here". Bindings number in the hundreds, so one
   * table read plus a membership probe per bound scope is bounded work, while
   * walking every project the caller belongs to is not.
   */
  fastify.get("/api/credential-targets/bound", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!deps.userAuth.enabled) {
      return reply.code(503).send({ error: "凭证绑定需要配置 GitLab OAuth", code: "oauth_required" });
    }
    const user = oauthUserFromRequest(request);
    if (!user) {
      return reply.code(401).send({ error: "需要 GitLab 登录", code: "unauthorized" });
    }
    const gitlab = deps.gitlabUserClientFactory(user.accessToken);
    const [allProjectCounts, allGroupCounts] = await Promise.all([
      deps.store.countCredentialBindingsByTargetKind("project"),
      deps.store.countCredentialBindingsByTargetKind("group"),
    ]);
    const projectCounts = allProjectCounts.slice(0, MAX_BOUND_PROBES);
    const groupCounts = allGroupCounts.slice(0, MAX_BOUND_PROBES);
    // Truncation is reported the same way a failed probe is: the list is short
    // and the console must not present it as the complete picture.
    let degraded = projectCounts.length < allProjectCounts.length
      || groupCounts.length < allGroupCounts.length;
    if (degraded) {
      request.log.warn(
        { projects: allProjectCounts.length, groups: allGroupCounts.length, limit: MAX_BOUND_PROBES },
        "Bound credential scopes exceed the probe limit; reporting a truncated list",
      );
    }

    /**
     * "GitLab could not answer" is kept apart from "not a member": a hiccup must
     * not silently shorten the list, so the response reports it and the console
     * can say so instead of claiming the scope is unbound.
     */
    const deadline = now() + BOUND_PROBE_BUDGET_MS;
    // The budget has to reach the socket, not just the loop: checking the clock
    // before claiming a scope leaves a request that has already started to run
    // out the client's own 45s timeout, so a stalled GitLab still held the page
    // for a minute or more. This signal aborts those in-flight requests, which
    // also frees the OAuth connections rather than leaving eight parked.
    const expiry = new AbortController();
    const expiryTimer = setTimeout(() => expiry.abort(), BOUND_PROBE_BUDGET_MS);
    const visible = async (
      entries: readonly { targetRef: string; bindingCount: number }[],
      probe: (ref: string, signal: AbortSignal) => Promise<CredentialTargetItem | undefined>,
    ): Promise<CredentialTargetItem[]> => {
      const found: CredentialTargetItem[] = [];
      let next = 0;
      // A fixed pool rather than `Promise.all` over every entry: a deployment
      // with hundreds of bound scopes would otherwise open hundreds of OAuth
      // requests the moment anyone opens the settings page, which GitLab rate
      // limits. Order does not matter — the console groups by kind.
      const worker = async () => {
        for (let index = next++; index < entries.length; index = next++) {
          // The clock is read as well as the signal: an injected clock is how
          // the budget is tested without waiting it out, and it also covers a
          // probe that ignores the signal entirely.
          if (expiry.signal.aborted || now() >= deadline) {
            degraded = true;
            return;
          }
          const entry = entries[index]!;
          try {
            const item = await probe(entry.targetRef, expiry.signal);
            if (item) found.push(item);
          } catch (error) {
            // An abort is the budget doing its job, not a GitLab fault; both
            // land as degraded, but only a real failure is worth a log line.
            if (expiry.signal.aborted) {
              degraded = true;
              return;
            }
            request.log.warn({ error, targetRef: entry.targetRef }, "Failed to check bound scope membership");
            degraded = true;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(BOUND_PROBE_CONCURRENCY, entries.length) }, worker),
      );
      // The pool finishes out of order; the store hands the entries over sorted
      // and the console renders them as given, so restore that order here.
      return found.sort((a, b) => a.label.localeCompare(b.label));
    };

    try {
      const projects = await visible(projectCounts, async (ref, signal) => {
        const member = await gitlab.getProjectMemberAll(ref, user.id, signal);
        const accessLevel = member?.access_level ?? 0;
        if (accessLevel < SCOPE_SETTINGS_ACCESS) return undefined;
        // Only now is the label worth a request: a scope the caller cannot see
        // must not cost one, and must not leak its path either.
        const project = await gitlab.getProject(ref, signal);
        return {
          kind: "project",
          ref,
          label: project.path_with_namespace,
          accessLevel,
          bindingCount: bindingCountOf(projectCounts, ref),
        };
      });
      const groups = await visible(groupCounts, async (ref, signal) => {
        const member = await gitlab.getGroupMemberAll(ref, user.id, signal);
        if ((member?.access_level ?? 0) < SCOPE_SETTINGS_ACCESS) return undefined;
        // No `accessLevel`: kept consistent with the paged listing, which cannot
        // report one for groups, so the console renders one rule for both.
        return { kind: "group", ref, label: ref, bindingCount: bindingCountOf(groupCounts, ref) };
      });

      return { targets: [...projects, ...groups], degraded };
    } finally {
      // Without this a fast response keeps the event loop alive for the rest of
      // the budget, and the abort would fire against an already-finished run.
      clearTimeout(expiryTimer);
    }
  });
}

function bindingCountOf(
  entries: readonly { targetRef: string; bindingCount: number }[],
  ref: string,
): number {
  return entries.find((entry) => entry.targetRef === ref)?.bindingCount ?? 0;
}
