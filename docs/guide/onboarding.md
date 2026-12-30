# Try the first review

You're about to review a change in `studio/atlas-ui`. Open the choices that match your situation. The project and credentials are fictional. This exercise accepts no secrets, makes no GitLab changes and leaves your review history untouched.

## Find your project

If the task queue is empty, open **Projects** in the sidebar. If a filter hid the tasks, clear the filter first.

![Projects link in the task queue](../design/console/in-place/start.webp)

::: details I can maintain this project
Open **Connect project** and search by full path. Confirm the selected repository before adding the bot and configuring its webhook. For a connected project, go straight to the **Connection** tab.

![Confirm the repository and permissions](../design/console/in-place/connect.webp)
:::

::: details I can't find the project or lack permission
Check the GitLab instance and your account. If you still need help, replace the sample path in this request and share it with a maintainer.

```text
Please connect studio/atlas-ui. I lack the access to configure the webhook. Could you check the bot's permissions and event delivery?
```

Leave out credentials and login details. You can continue this exercise while you wait.
:::

## What's missing from the checklist?

Three checks have passed. The bot and webhook are ready, but the default agent has no usable credential.

![The checklist links to project credentials](../design/console/in-place/missing.webp)

::: details My group has already configured a credential
Open **Project settings → Credentials** and check the effective source for the default agent. If the project inherits a verified credential, skip to the review below.
:::

::: details I need to provide a credential
Open **My credentials** from project settings or **Credentials** from your account menu. GitLab identifies you. The agent uses a separate model credential.

![Credentials in the account menu](../design/console/in-place/account.webp)

For Codex, choose **Interactive login**, authorize in the browser and return to the terminal to verify.

![Codex interactive login](../design/console/in-place/login.webp)

The screenshot shows an AGY source configured for Gemini API keys. When the operator enables **Interactive sign-in**, you can also authorize with Google. Paste the code only into the sign-in terminal, select a plan if prompted, then finish verification.

![The AGY credential source and its supported method](../design/console/in-place/agy.webp)
:::

::: details My credential is verified, but the project still needs one
Verification checks your personal credential. Return to the same project, locate the agent and check which credential is active. If a binding is missing, confirm the project and who will use your quota. **Add credential** saves your selection immediately.

![Select the credential in project settings](../design/console/in-place/binding.webp)

![Check the active credential](../design/console/in-place/bound.webp)
:::

## Check the review result

The project now shows **4/4**. Does that mean the review has finished?

::: details Check your answer
All four checks mean you can start a review. In a real project, commenting `/review` on an approved draft MR uses model quota and posts a reply. In the task queue, match the project, MR, commit and actual backend. Confirm the corresponding review reached GitLab.

In the last guide step, enter the fragment from your `/review` comment link in this project (such as `#note_741`) or its number (`741`). Select **Check target**. The bot’s reply has a separate ID. If the comment is missing, check the project, Reporter access and recent GitLab webhook deliveries for the Note event before repeating the command.

Redeliveries must point to the same review task. Once queued, the task opens so you can check its progress. Without a comment ID, select a task, check its MR and commit, leave the field blank and select **Check target**. The guide reads the GitLab receipt again before finishing.

![Open GitLab merge requests once the project is ready](../design/console/in-place/review.webp)
:::

Return to the original console to [connect your repository](./connect-repository.md) or [manage credentials](./credentials.md).

## Record a first review on a clean installation

Use a disposable host with no prior deployment, a clean browser profile and an approved test project. Follow the [installation guide](../operations/deploy.md) for the chosen tag. Record the tag, backend, role and cache state. Keep names, tokens, private URLs and service logs out of the record.

| Checkpoint | Hands-on / waiting time | Actions and recovery |
| --- | --- | --- |
| Open the release notes, initialize, check and start | — / — | Confirm both Server and Web return HTTP 200. On failure, follow the failed prerequisite in the guide before retrying. |
| Sign in and locate the project | — / — | Clear filters. If the project is missing, check the account and send the guide’s access request to the maintainer. |
| Check the bot, webhook and agent | — / — | Have the responsible maintainer or credential owner correct the failed item. Recheck that item on **Connection**. |
| Request one draft review and confirm its GitLab reply | — / — | Stop if no task appears. Check delivery before resubmitting. Match the MR, commit and backend with the reply. |
| Return with the same account and reopen the receipt | — / — | Check access again. A read-only member can check an existing result or request access without submitting a review. |

Record clicks, errors and the recovery entry point for the first visit and return separately, for administrators and members. Leave unobserved cells blank. Within each comparable first-run sample, rank completed steps by hands-on plus waiting time. For the two longest, repeat the same input after a fix and compare the error, recovery actions and time. An incomplete run establishes the stopping point only.

### Automated samples

Keep these GitHub Actions samples separate from the manual record. They use different hosts and synthetic inputs.

- **Compose release installation** → `published-guide-<tag>/published-guide.json` measures a clean Docker install from release notes to both health checks. Routes and receiver checks follow. The separate `nightly-receipt.json` reports synthetic Docker and Substrate task times after upgrade under `firstTasks.syntheticDurationMs`.
- **CI and release images** → `console-visual-artifacts/onboarding/` records desktop actions against synthetic responses. Compare the same role and backend on both visits. The setup case records the failing check and its recovery. A missing sample or skipped job leaves that path unverified.
