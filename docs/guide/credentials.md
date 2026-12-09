# Credentials (Users)

When the bot runs a task it calls a model as some agent (Codex / Claude Code / opencode), which needs a **credential**. Each person enters and manages their own; nobody else can see the secret. For a task to use a credential it must be **bound** to a project, a group, or the system level.

This page covers: entering a credential, the ways to do so (including logging in directly in the browser), and how a task picks a credential.

## Step 1: enter a credential

Go to **Personal settings → My credentials → New credential** and first pick the credential source. Codex, Claude Code, opencode, GitHub Copilot and Custom Provider are peers; after choosing a native runner, pick its credential type:

| Type | For | What you do |
| --- | --- | --- |
| **API Key** | Codex, Claude | Paste the key. No spaces, quotes or line breaks |
| **Login JSON** | People who already logged in with the CLI locally | Paste the Codex, Claude or opencode credential file |
| **Interactive login** | Codex, opencode | Just a name; click "Save and log in", then finish the login in the browser (below) |
| **GitHub Copilot** | Driving Codex / Claude with a Copilot subscription | Choose Copilot in the same "New credential" dialog and enter the device code on GitHub as prompted |
| **Custom Provider** | Connecting a compatible model gateway | Choose OpenAI Responses, OpenAI Chat Completions or Anthropic Messages; enter the endpoint including its version path (usually `/v1`) and API key, then optionally click "Test and fetch models" |

### Interactive login

If you don't want to install the CLI locally or copy JSON around, log in right in the console:

1. When creating the credential choose **Interactive login** and click "Save and log in". The credential is created with an empty directory and the login starts immediately.
2. To renew later, click "Interactive login" on the credential row. Both entry points do the same thing: the console starts a temporary container that **mounts only this credential's directory**, runs the agent's own login command inside it (`codex login --device-auth` for Codex and `opencode auth login` for opencode), and shows the terminal output in a dialog.
3. Follow the terminal prompts — usually open a link and enter a device code. You can do that on your phone; a session lasts at most 10 minutes, and if you close the browser tab you can reconnect within 30 seconds.
4. When the login succeeds click "Finish and close". The console **verifies the credential automatically** and shows the verdict on the row ("verified OK" / "last verification failed").

Limitations:
- **Claude Code cannot use interactive login.** Its `claude setup-token` only prints the token to the terminal and writes no file, so use "Login JSON" and paste `~/.claude/.credentials.json` instead.
- Only OAuth-type credentials (interactive login or login JSON) can be renewed with "Interactive login"; API keys have no login flow.
- At most 4 login sessions can run at once across the deployment.

If the start request gets no response after you click "Interactive login" (for example the gateway returns 504 or the network drops), the login session may already be running on the server. Click "Interactive login" again a moment later: the console first looks up your own running login session on this credential and reattaches its terminal, without starting the login command again and without the "this credential already has a login session in progress" error. A session that is still starting or has already ended is not reattached; the original error is shown instead. If that session is open in another tab or window, the new dialog says the login session is already open on another page and only offers "Close", which does not end the login on the other page.

On the experimental AX backend (`RUNNER_BACKEND=ax`) a few things differ; the default Docker Compose deployment is unaffected:

- Tasks that run on AX (the experimental AX backend, or a project the deployment lists in the per-project rollout `RUNNER_AX_PROJECTS`) run according to the kind of credential bound to them: ordinary Codex API-key tasks use the server's OpenAI gateway; a Copilot credential runs through the server's Copilot proxy, with only the task's own proxy token in the sandbox and no native credential file; a custom gateway credential also runs through the server's gateway route, with only the task's own proxy token in the sandbox and no upstream API key (see "Custom Provider" below).
- Interactive login and "Verify" run in an independent sandbox each instead of a local container. Only Codex and opencode are supported for now; other agents are told interactive login is not yet supported on this AX deployment and should use "Login JSON".
- While a login, a verification or a task is using a credential, it is occupied: another login, a delete or an overwrite returns "credential in use or its write result unconfirmed, try again later" until that use ends.
- If the platform cannot confirm the login sandbox stopped, the dialog says the login end is unconfirmed and the credential stays occupied. The user who started it can "Abandon login": once the platform confirms that login sandbox is deleted, the occupation is released and the credential files and previous verification stay as they were. A verification probe reports the same way ("auth probe end unconfirmed"); that occupation is released in the background on the schedule in the next item, after the probe is confirmed stopped, and verifying again before then still reports the credential in use.
- A server restart drops in-progress login dialogs; leftover login occupations and unconfirmed verification occupations are cleaned up in the background, after their sandboxes are confirmed stopped, once older than the sandbox preparation timeout + login time limit + 5 minutes; one entry that cannot be confirmed yet does not hold up the others.

Docker and AX share the occupancy of a Codex OAuth credential across tasks, terminals, interactive login and live verification. If another operation holds the credential, retry after it ends. Docker stops the previous retained container before handing over the credential and keeps its filesystem for the next task or terminal. If another task takes the credential immediately after login, use **Verify** once that task finishes.

### Verify

Any credential row has a "Verify" button. Native credentials use a probe container, Copilot performs a token exchange, and a custom provider fetches and validates its model catalog. Interactive login verifies automatically when it ends. A credential that fails verification can still be bound, so verify before binding. On Docker, native credentials other than Codex API keys, plus Copilot, run another auth preflight when a task starts and set the task to `BLOCKED_AUTH` on failure. Custom providers use task-scoped configuration and an API key instead of the agent's local credential store, so credential errors come back from the actual provider request.

The system authentication overview and verification use only the effective system binding. Without one, the runner is unconfigured and old global credentials cannot be verified as its current route. An unavailable route lookup asks you to retry.

On the experimental AX backend, if a controlled task is cancelled during its first start and the platform confirms the sandbox stopped but could not sync the auth files back, that local-login (OAuth or API key) credential shows "Sandbox stopped, auth sync unconfirmed; verify or log in again" and is not used for tasks for now. The source credential files are left as they were. Click "Verify", or for an OAuth credential run "Interactive login" again (the button is no longer greyed out for this state): only a new passing verification puts it back into use; a failed verification, an unavailable runtime, or the credential changing during verification keeps it disabled. The default Docker Compose deployment never shows this state.

New ordinary Codex API-key tasks use the server's OpenAI Responses gateway on Docker and AX. The server keeps the API key and the runner receives a task-specific proxy token. If the token cannot be issued, the task cannot start. Trigger it again later. Run preferences still select the model and reasoning effort. Eligible controlled AX tasks continue to use the controlled runtime's native credential flow. AX executions being recovered keep their original credential route. On Docker, a gateway task inheriting a previous native API-key task continues from text context. Later gateway tasks can resume a matching history when the project, work scope and credential are the same.

### GitHub Copilot

A Copilot credential belongs to no specific agent and **works for both Codex and Claude**. Connecting is the standard GitHub device-code flow; if it isn't completed before the timeout the row shows "authorisation timed out, delete and reconnect". New Copilot credentials are marked as needing a model mapping; the mapping is configured after binding the credential to a runner.

A session using a bound Copilot credential starts only after its own proxy token is issued. If issuance fails, open a new session from the task terminal or run `/session open` again on the merge request.

When Claude Code uses a bound Copilot credential for a model such as MAI Code 2, the server selects the protocol from that account’s catalog. Native Messages requests pass through byte for byte. For other models, the proxy prefers Responses and uses Chat Completions when it is the only advertised protocol. Catalog entries for older OpenAI or Azure OpenAI GPT‑3.5/4 models default to Chat Completions when their endpoints are missing. Other requests with unknown endpoints continue to use Messages. Both bridges keep text, system prompts, and tool history, and use a stable cache key scoped to the credential and task or session. Cache hits depend on Copilot. For streamed requests through the Responses bridge, final text and tool calls arrive when the turn ends. Explicit reasoning effort uses the matching level advertised by the model. When the catalog has no effort levels or reports an empty list, the model uses its default. The bridges reject tool results containing images or other non-text blocks. Claude’s ephemeral `cache_control` breakpoints and retention settings apply only to the native Messages path. When the model refuses or a content filter ends the response, Claude Code receives a refusal and runs none of that turn’s tools.

New tasks using a bound Copilot credential require a proxy token for that task. If the token cannot be issued, the task stops and reports that it can be retried.

#### Upgrade from a deployment-wide Copilot token

The legacy-token setting applies to the entire deployment. Before changing it, check the effective Copilot binding and model mapping for each runner and project that uses Copilot, including inherited group and system bindings.

1. Verify the bound credentials. Run a new task and open a new signed-in terminal session for each backend that uses Copilot. Confirm a model response through both entry points.
2. Allow existing Copilot tasks and sessions to finish. Set `PROVIDER_PROXY_LEGACY_TOKEN=off` in the server deployment and restart the server processes together. New requests then require a task or session token. Keep the existing token file for rollback.
3. Repeat the task and terminal checks on the updated deployment. If a runner loses Copilot access, check its effective binding and mapping. To restore compatibility while correcting a binding, restore the preceding server setting and restart the server processes.

In a cutover rehearsal, send the same synthetic legacy request before and after the restart. Expect HTTP 200 before the change and 401 afterward, with no additional legacy upstream call. Check the bound account's model catalog and, for projects using profile embeddings, confirm the selected embedding model and a scoped embedding response.

### Codex login through the gateway

Ordinary Docker and AX tasks can use an existing Codex OAuth binding through the gateway. Dev Agent assigns each run its own token and uses the existing ChatGPT access token and workspace upstream. The project keeps its current binding. The service renews the provider token when it is about to expire.

### ChatGPT gateway authorization

On eligible self-hosted installations, generate and retain a random `urn:uuid:` host ID for the Dev Agent instance. Run `ci-agent siwc authorize --host-id <host-id> --output grant.json` on the computer with your browser and sign in to the ChatGPT account and workspace you intend to use. In **Personal settings → My credentials → New credential**, choose **ChatGPT gateway authorization** and import that file. Remove the temporary local copy after the import succeeds. Dev Agent handles token renewal on the server.

Bind the new credential to Codex in the desired project or group. New ordinary merge request reviews on Docker and AX can use the same credential concurrently. OpenAI's [self-hosted authorization guide](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms) describes where this sign-in is available.

### Custom Provider

A custom provider also belongs to no agent up front. The console only offers protocol/runner combinations that can launch: OpenAI Responses → Codex; OpenAI Chat Completions → Codex / opencode; Anthropic Messages → Claude Code / opencode. The API key is encrypted and cannot be read back. Localhost and link-local endpoints are rejected.

A task or an interactive session (the console terminal; on Docker and AX alike) that uses a Custom Provider gets the task's or session's own proxy token. The server forwards its requests to the endpoint and keeps the API key; the key never enters the task's or session's environment. **The server itself must therefore be able to reach the endpoint.** Private company addresses (such as 10.x, 172.16–31.x, 192.168.x) are allowed. The server rejects loopback and link-local addresses and does not follow redirects. Pass-through endpoints return redacted upstream error details. The Claude-compatible bridge (`openai_chat_as_anthropic`) returns the upstream HTTP status and a message such as "网关返回 HTTP 429" (the gateway returned HTTP 429).

If a task's token cannot be issued, the real API key is never used instead: the task fails with "自定义网关的代理令牌签发失败，本次任务未启动，请稍后重试" (the custom gateway's proxy token could not be issued; try again later), and the cause is in the task log.

The server gateway accepts only task or session tokens bound to the selected credential. A container started before the upgrade receives `401 Invalid gateway credential` if it still sends the upstream API key to the server gateway. Trigger a new task or open a new session to obtain a token.

If token issuance fails, the session cannot start. When GitLab OAuth is enabled, `/session open` first posts a terminal link on the MR. The server issues the token when the user connects. If another replica already owns AX startup, a failed connection can reconnect to the existing session. Other issuance failures close the session and the terminal shows "自定义网关的代理令牌签发失败。请稍后开启新会话，或在 MR 中重新执行 /session open。" (the custom gateway proxy token could not be issued, open a new session later). Comment `/session open` again on the original MR and follow the new link. If the task terminal supports opening sessions, refresh its status and select **Reopen session**. When `/session open` starts the session process directly, the failure reply appears on the MR as "自定义网关的代理令牌签发失败，本次会话未启动，请稍后重试" (the custom gateway's proxy token could not be issued, try again later). The task log records the cause in the line "会话的每任务自定义网关代理令牌签发失败，本次会话不启动：…".

Keep the full versioned endpoint for Anthropic Messages, for example `https://gateway.example/anthropic/v1`. The server adapts it for Claude Code's SDK, which adds `/v1/messages` itself; Claude and opencode do not need separate credentials with different endpoints.

## Step 2: bind it to a target

After entering, the credential is still not used by any task. Go to **Project settings**, choose a project or group under "Scope", then select a credential for each of the Codex, Claude Code and opencode rows under **Runner credential routing**. Administrators get the same three deployment-fallback rows under "System".

- Each selector contains credentials already bound to the scope plus your own credentials that can be added. Selecting one makes it first priority for that runner at this layer.
- You need **Developer or higher** access on the target project or group. You can add only your own credentials and, by default, unbind only bindings you created. A project or group **Maintainer / Owner** can also unbind someone else's binding.
- A **group** binding applies to the group and all descendant projects, provided **the bot account itself is a member of that group** — otherwise the binding saves fine but never takes effect.
- **System-level** bindings (deployment fallback) live under "System" and additionally require you to be listed in `AGENT_AUTH_MANAGER_USERS`.
- The same Copilot credential can be selected independently for Codex and Claude Code. Each runner row shows only the final effective mapping; click "Model mapping" to edit it in a separate dialog.
- The dialog fetches the model catalog with that Copilot credential. Each slot can use a catalog entry or a manually entered model id; leaving it blank uses the displayed suggestion. The mapping belongs to that runner binding, so project, group and system scopes—and Codex and Claude Code—do not share it accidentally.
- New Copilot bindings and "Restore suggestions" do not read model mappings from the old deployment file. Both task and interactive-session launches validate against the bound account's catalog, not the old deployment account's catalog. A successful catalog response with no chat models blocks launch; a temporarily unreadable catalog keeps the existing best-effort launch behavior.
- The system auth overview checks each runner's effective mapping against its bound account. To edit a legacy wildcard Copilot mapping after upgrading, bind the account to each runner you use and set its mapping in **Runner credential routing**.
- Every injected Copilot model slot must exist in the account's catalog, including Claude's primary, Haiku, Sonnet and Opus slots. Errors name the unavailable model; change that slot to a supported model in "Model mapping".
- Custom providers use the same separate "Model mapping" dialog, but their model is required. The runner row shows only the final mapping; if the catalog is unavailable you can still enter a model id manually.
- While a mapping is being saved, Cancel and Escape cannot close the dialog. Wait for the result before switching credentials.

## How a credential is chosen

When a task starts, the first usable credential in this order is taken:

```
explicit > project binding > group bindings (nearest first) > system level > fail
```

A few points that are not obvious:

- **Bindings only, never who triggered.** If you have a credential but did not bind it to this project, the task will not use it.
- With several candidates for one runner at the same level, the credential selected in its row wins; switching raises that binding's priority.
- During upgrades that retain legacy wildcard bindings, each runner displays its own effective binding. A runner-specific binding takes precedence over a wildcard; a legacy Copilot binding active for Claude is not necessarily active for Codex.
- If the chosen credential is unusable there is no fallback to the next level; the task fails with `BLOCKED_CREDENTIAL_SCOPE` and the reason code is shown in the task detail in the console.
- Unbinding, disabling or deleting a credential **immediately stops** retained containers started with it; in-flight tasks are cancelled.
- Run preferences (agent / model / reasoning effort) are a separate chain: `command-line flag > project > group (nearest first) > system default`, field by field. If the preferred agent has no usable credential for this project, that is a **hard failure** — the bot does not silently switch to an agent that does have one.
- Run-preference copy and empty-value semantics follow the scope: project and group values inherit from farther layers, while an empty system value is shown as "use default". Codex and Claude effort values come from the tiers supported by their CLIs. The deployment-level opencode model is required in `provider/model` form, and its model and variant choices come from the latest catalog fetched by the runner. When Copilot or a custom provider is selected, the model comes from that runner binding's "Model mapping" dialog and run preferences supply only the effort.
- Native credentials, Copilot and custom providers all use the same preference chain for reasoning effort, for both tasks and interactive sessions. For example, a project set to `high` overrides a system value of `medium`; clearing the project value resumes inheritance through group and system settings.

opencode variant choices follow the model currently entered or known to be inherited. If the catalog is unknown, a local model was just cleared, or a custom provider is used, enter an upstream-supported variant manually.

Project/group pages decide whether the model is editable from the effective route, including inherited group/system bindings. A Provider route locks the model field and directs you to "Model mapping"; switching to native credentials or unbinding refreshes that decision. If the route cannot be confirmed, the preference form asks you to retry instead of treating an unknown route as native.

## Privacy

- Secrets cannot be read back after entry; the console shows only metadata, verification status and audit records.
- Codex session transcripts live in the credential directory; after rebinding to another credential native resume no longer works, which is expected.
- Every task use, denial and binding change is audited and can be viewed from the credential row's audit drawer.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Credential route cannot be confirmed | A temporarily unavailable GitLab permission lookup does not mean the binding is invalid and does not remove it. Click "Retry" later; the current route is displayed again after a successful lookup |
| Task `BLOCKED_CREDENTIAL_SCOPE` | No usable binding on the project / group / system level. Check the reason code in the task detail: `no_binding` → bind one; `owner_not_manager` → the system-level binding's owner is not in the manager list, ask an administrator; `access_check_unavailable` → the GitLab permission check stayed unavailable through several retries, the binding itself is fine, re-trigger later; an error message of "凭证门禁 / 凭证注入查询异常" (credential gate / injection lookup error, reason code `credential_lookup_error`) → the server failed to look up the credential and still failed after 3 automatic retries; the credential is not missing either, do not rebind, re-trigger later and contact an administrator if it persists |
| Task `BLOCKED_AUTH` | A native credential or Copilot failed the task-start auth preflight. Click "Verify" under "My credentials"; OAuth types can be renewed via "Interactive login", API keys must be deleted and re-entered. Custom providers do not use this local preflight; their authentication failures show the error returned by the actual provider request, so start by clicking "Verify" on the credential row |
| Group binding has no effect | The bot account is not a member of that group; have a group Owner add it |
| Row shows "disabled" | The owner sweep found your GitLab account deactivated / removed, or a migrated credential has no owner. Ask an administrator |
| "Interactive login" button is greyed out | Only OAuth-type credentials support it; read-only migrated credentials do not either |
| Verification says the runtime is unavailable | The deployment has no container runner, or an AX sandbox failed temporarily. This is not a verdict on the credential and its previous verification is unchanged; retry later |
