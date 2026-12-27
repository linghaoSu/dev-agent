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

The AGY example accepts a Gemini API key. Enter a real key only in the credential form on your trusted console.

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

If there's no task, check the command, bot access and webhook delivery before trying again. If there's a task, inspect its execution and reporting status.

![Open GitLab merge requests once the project is ready](../design/console/in-place/review.webp)
:::

Return to the original console to [connect your repository](./connect-repository.md) or [manage credentials](./credentials.md).
