# Authentication and credentials

Dev Agent uses three identities. Start troubleshooting with the one that owns the failed operation.

| Identity | Used for | First check |
| --- | --- | --- |
| GitLab user | Console access and authorized project actions | The OAuth callback uses the deployed public URL. The user can open the same project in GitLab. |
| GitLab bot | Reading project context and posting task status or review results | The bot token is active and its account has the required project access. |
| Agent provider | Running the selected agent and model | The project has the right credential binding and the credential validates with that provider. |

Follow [Get started](../guide/getting-started) for OAuth scopes and callback setup. Use the effective settings shown for the task to locate the binding that actually applied. Verify the credential as the appropriate scoped user. A successful console login only establishes the GitLab user identity.

For support, capture the authentication stage, provider, task state and a redacted message. Keep tokens, cookies, OAuth authorization codes, and internal URLs in your deployment's restricted records.

## Move a legacy native credential to a binding

If a runner still has a deployment-wide login file or API key, have the credential owner add it in **Personal settings → My credentials**. For OAuth, use a fresh login where the runner supports it. This avoids running two copies of a rotating login session. See [Credentials](../guide/credentials) for the available methods.

Legacy clients that send `source: "apiKey"` or `source: "oauth"` to `PUT /api/auth-sources/:agent` receive HTTP 410. Use the owner's credential flow to enter new native credentials.

Verify the new credential, then select it under **Runner credential routing** at the project or group that uses that runner. Use a system binding only for credentials intended for deployment-wide fallback.

The system authentication overview reports the effective system binding. A credential file left in a legacy directory does not make the runner appear configured there.

In **Runner credential routing**, confirm the selected credential and its owner at the intended scope. Run an ordinary task there and confirm the runner, credential label and source layer in the task details.

Once all affected scopes have been verified, remove the obsolete secret from the legacy directory. For a Claude Code API key, remove the old `env.ANTHROPIC_API_KEY` or `apiKeyHelper` entry from `settings.json` and keep the file's remaining settings.
