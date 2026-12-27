# Connect a repository (Users)

If you need a maintainer to connect your project, [try the first review with a sample project](./onboarding.md) first.

For the bot to receive a project's events, two things must hold: the bot is a **Developer** member of the project, and the project has a **webhook** pointing at Dev Agent. The console does both in one step; no changes to the project's CI configuration are needed.

## Prerequisites

- You have **Maintainer or Owner** access on the target project (GitLab only lets those two levels read and write project hooks). Onboarding runs under your own GitLab identity, not the bot token.
- The deployment has GitLab OAuth login enabled (standard deployments do; if the console says the deployment is in fully-open mode, onboarding is unavailable — ask your administrator).

## One-click onboarding in the console

1. Open the console, sign in with GitLab, then open **Projects → Connect project**. For bulk operations, open **Projects → Manage projects and groups → Repository connections**.
2. Type a project name, namespace or partial keyword. The console searches GitLab as you type. If the connection fails, the console retries the search once. If it still fails, check your connection and select **重试搜索** to repeat the same query. Use **Load more** in the dialog or **Next page** under **Repository connections**. Other supported queries include
   - full path `group/project`
   - project URL `https://gitlab.example.com/group/project` (current instance only)
   - numeric project ID `1234`
   - a pattern containing `*`, e.g. `example-group/*` — `*` matches any length (including `/`), case-insensitive. Only non-archived projects where you are Maintainer / Owner are listed, and you can connect at most 100 at once.
3. Each result row shows its current state: **configured**, **partially configured** (with what is missing: bot access / webhook / a specific event / SSL verification / hook disabled by GitLab), **unconfigured**, or **check failed** (retry individually). Tick the projects to onboard. Selection carries across pages and searches, and "select all" applies to the current page. Search or status failures can be retried.
4. Select **接入所选项目** in the dialog or **接入所选仓库** under **Repository connections**. Check the names and count before confirming. For each project the bot will
   - add the bot account as **Developer** (never downgrades higher access; a lower direct membership is raised to Developer);
   - create or repair the webhook whose URL is `<PUBLIC_BASE_URL>/gitlab/webhook`: events fixed to Merge request, Issue, Comments and Pipeline, SSL verification enabled when `PUBLIC_BASE_URL` is https, and the webhook secret rewritten. Other hooks on the project are not deleted and no duplicates are created.
5. Results are shown per project. Failed rows list the reason and can be retried with "Retry failed projects only". Onboarding is idempotent: projects already at the target configuration are skipped.

From a successful result, open **检查首评审**. The **接入** tab shows the bot, webhook, current Agent credential, optional review view, and deployment trigger. After the connection and last credential verification are confirmed, select **前往 GitLab 合并请求** and comment `/review` on a merge request. If credential verification cannot be confirmed, **查看 GitLab 合并请求** still opens the project’s merge requests. When the project has no usable credential, **检查项目凭证** opens its settings. From a partially failed result, open **检查缺失项**, then **检查并修复接入** to retry that specific project. Review the confirmation again before applying changes.

Every project onboarded writes one `repo_connect` audit record (no secret included).

::: tip Wildcards are for this match only
The `*` pattern is not saved. Repositories created later are not onboarded automatically — run the match again.
:::

## Disconnect

In **Projects → Manage projects and groups → Repository connections**, open **查看已接入** and select **扫描已接入**. You can stop the scan or start a new one. Results stay in the current tab for the signed-in account. Select **解除接入** and check the project path. **取消** returns to the scan results without making changes. Confirming deletes this deployment's webhook, removes the bot's **direct** membership and writes a `repo_disconnect` audit record. Group access and running tasks are unaffected.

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
