# Connect a repository (Users)

For the bot to receive a project's events, two things must hold: the bot is a **Developer** member of the project, and the project has a **webhook** pointing at Dev Agent. The console does both in one step; no changes to the project's CI configuration are needed.

## Prerequisites

- You have **Maintainer or Owner** access on the target project (GitLab only lets those two levels read and write project hooks). Onboarding runs under your own GitLab identity, not the bot token.
- The deployment has GitLab OAuth login enabled (standard deployments do; if the console says the deployment is in fully-open mode, onboarding is unavailable — ask your administrator).

## One-click onboarding in the console

1. Open the console, sign in with GitLab, then open **Projects → Connect project**. The repository onboarding section in Project settings provides the same search.
2. Type a project name, namespace or partial keyword. The console searches GitLab as you type and fetches more results when you choose **Load more**. You can also enter:
   - full path `group/project`
   - project URL `https://gitlab.example.com/group/project` (current instance only)
   - numeric project ID `1234`
   - a pattern containing `*`, e.g. `example-group/*` — `*` matches any length (including `/`), case-insensitive. Only non-archived projects where you are Maintainer / Owner are listed, and you can connect at most 100 at once.
3. Each result row shows its current state: **configured**, **partially configured** (with what is missing: bot access / webhook / a specific event / SSL verification / hook disabled by GitLab), **unconfigured**, or **check failed** (retry individually). Tick the projects to onboard. Selection carries across pages and searches, and "select all" applies to the current page. Search or status failures can be retried.
4. Click "Connect selected repositories", check the names and count in the confirmation dialog, and confirm. For each project the bot will:
   - add the bot account as **Developer** (never downgrades higher access; a lower direct membership is raised to Developer);
   - create or repair the webhook whose URL is `<PUBLIC_BASE_URL>/gitlab/webhook`: events fixed to Merge request, Issue, Comments and Pipeline, SSL verification enabled when `PUBLIC_BASE_URL` is https, and the webhook secret rewritten. Other hooks on the project are not deleted and no duplicates are created.
5. Results are shown per project. Failed rows list the reason and can be retried with "Retry failed projects only". Onboarding is idempotent: projects already at the target configuration are skipped.

From a successful result, open **检查首评审**. The **接入** tab shows the bot, webhook, current Agent credential, optional review view, and deployment trigger. After the connection and last credential verification are confirmed, select **前往 GitLab 合并请求** and comment `/review` on a merge request. If credential verification cannot be confirmed, **查看 GitLab 合并请求** still opens the project’s merge requests. When the project has no usable credential, **检查项目凭证** opens its settings. From a partially failed result, open **检查缺失项**, then **检查并修复接入** to retry that specific project. Review the confirmation again before applying changes.

On the **概览** tab, the first-review checklist starts open. If the project has a retained review that was successfully written back to GitLab, the checklist starts collapsed. Select **就绪清单** in the project header to reopen it and copy the bot username when available.

**今日运行** shows tasks created today and outcomes recorded today in Asia/Shanghai time. A project with activity today shows it even before the first successful GitLab writeback. The overview also shows the effective Agent and credential source, related issues and merge requests, review settings that differ from their defaults, and pending items scoped to the project. Find profile collection and filtering under **项目约定 → 约定概览**.

Every project onboarded writes one `repo_connect` audit record (no secret included).

::: tip Wildcards are for this match only
The `*` pattern is not saved. Repositories created later are not onboarded automatically — run the match again.
:::

## Disconnect

In the "Connected repositories" section on the same page, tick projects and click "Disconnect". This deletes the webhook pointing at this deployment and removes the bot's **direct** membership; access inherited from a group is left alone, and running tasks are unaffected. Writes a `repo_disconnect` audit record.

## Manual configuration (fallback)

Without console access you can do the same in GitLab by hand:

1. Project **Members** → invite the bot account (check the account configured for your deployment) as **Developer**.
2. Project **Settings → Webhooks** → new hook:
   - URL: `https://<host>/gitlab/webhook`
   - Secret token: same value as the deployment's `GITLAB_WEBHOOK_SECRET` (your administrator has it)
   - Events: **Merge request events**, **Issues events**, **Comments**, and **Pipeline events**
   - Enable SSL verification in production
3. Keep protected branches restricted to Maintainers — the bot only writes to MR source branches and issue branches.

## After onboarding

- Request the bot as Reviewer on any MR; a "task queued" note should appear within seconds. If not, see the troubleshooting table below.
- If the project should use Codex / Claude / another agent, a usable **credential** is also required. Deployments usually have a system-level fallback; to use your own, see [Credentials](credentials.md).

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Match returns nothing | You are not Maintainer / Owner on the target, or the project is archived | Try another pattern, or ask someone with access |
| Onboarding fails with `bot_identity_mismatch` | The deployment's bot token does not belong to the configured bot username | An administrator issue — pass them the error |
| Onboarding fails with `bot_identity_unavailable` | Bot token expired or GitLab temporarily unavailable | Retry later; if it persists, ask an administrator |
| Stuck at "partially configured · hook_disabled" | GitLab auto-disabled the hook after repeated delivery failures | Confirm GitLab can reach the deployment. In the project’s **Settings → Webhooks**, open the hook and run **Test**. A successful test delivery re-enables it. |
| Onboarded but requesting Reviewer does nothing | Wrong account requested / deployment not running / comment from an ignored user | Ask an administrator to walk through [the setup steps](getting-started.md) |
