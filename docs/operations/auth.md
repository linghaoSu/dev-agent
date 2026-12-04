# Authentication and credentials

Dev Agent uses three identities. Start troubleshooting with the one that owns the failed operation.

| Identity | Used for | First check |
| --- | --- | --- |
| GitLab user | Console access and authorized project actions | The OAuth callback uses the deployed public URL. The user can open the same project in GitLab. |
| GitLab bot | Reading project context and posting task status or review results | The bot token is active and its account has the required project access. |
| Agent provider | Running the selected agent and model | The project has the right credential binding and the credential validates with that provider. |

Follow [Get started](../guide/getting-started) for OAuth scopes and callback setup. Use the effective settings shown for the task to locate the binding that actually applied. Verify the credential as the appropriate scoped user. A successful console login only establishes the GitLab user identity.

For support, capture the authentication stage, provider, task state and a redacted message. Keep tokens, cookies, OAuth authorization codes, and internal URLs in your deployment's restricted records.
