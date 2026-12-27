# Authentication and credentials

Dev Agent uses three identities. Start troubleshooting with the one that owns the failed operation.

| Identity | Used for | First check |
| --- | --- | --- |
| GitLab user | Console access and authorized project actions | The OAuth callback uses the deployed public URL. The user can open the same project in GitLab. |
| GitLab bot | Reading project context and posting task status or review results | The bot token is active and its account has the required project access. |
| Agent provider | Running the selected agent and model | The project has the right credential binding and the credential validates with that provider. |

Follow [Get started](../guide/getting-started) for OAuth scopes and callback setup. Use the effective settings shown for the task to locate the binding that actually applied. Verify the credential as the appropriate scoped user. A successful console login only establishes the GitLab user identity.

For support, capture the authentication stage, provider, task state and a redacted message. Keep tokens, cookies, OAuth authorization codes, and internal URLs in your deployment's restricted records.

## Revoking access

| Console action | Effect | Audit action |
| --- | --- | --- |
| Cancel a task | Stops that task and revokes its temporary proxy tokens. The account credential and bindings remain available. | `cancel` and, if applicable, `task_token_revoke` |
| Remove a binding | Removes the selected scope. Temporary tokens issued under that credential are revoked across scopes. Other tasks and retained containers using it can stop. | `credential_unbind` |
| Delete an account credential | Removes the stored credential and all its bindings, and requests revocation of its temporary tokens. Revoke the key or OAuth grant separately at the provider. | `credential_delete` |

Open the task audit timeline or the credential's **Audit** drawer to check the operator and timestamp. A `task_token_revoke` event refers to a task ID for cancellation or to a credential ID for account-wide cleanup. An `ok` result confirms a token was revoked. A `failed` result means revocation is unconfirmed. Check the affected task and its running container before retrying. No event is added when there were no tokens to revoke. Token values and hashes stay out of the audit trail.

## Codex OAuth refresh

For a task using the native Codex Responses gateway, look up the task ID in server logs under `Native Codex OAuth authorization failed`. A 503 with `oauth_writer_busy` means a credential writer still holds the reservation. Check for an active login or verification before retrying. A 503 with `oauth_refresh_timeout` means the exchange exceeded its deadline or both connection attempts timed out. Check egress to the OAuth issuer. A 401 with `oauth_refresh_rejected` means the issuer rejected renewal. Ask the credential owner to verify their login.

## Move a legacy native credential to a binding

If a runner still has a deployment-wide login file or API key, have the credential owner add it in **Personal settings → My credentials**. For OAuth, use a fresh login where the runner supports it. This avoids running two copies of a rotating login session. See [Credentials](../guide/credentials) for the available methods.

Legacy clients that send `source: "apiKey"` or `source: "oauth"` to `PUT /api/auth-sources/:agent` receive HTTP 410. Use the owner's credential flow to enter new native credentials.

Verify the new credential, then select it under **Runner credential routing** at the project or group that uses that runner. Use a system binding only for credentials intended for deployment-wide fallback.

The system authentication overview reports the effective system binding. A credential file left in a legacy directory does not make the runner appear configured there.

In **Runner credential routing**, confirm the selected credential and its owner at the intended scope. Run an ordinary task there and confirm the runner, credential label and source layer in the task details.

Once all affected scopes have been verified, remove the obsolete secret from the legacy directory. For a Claude Code API key, remove the old `env.ANTHROPIC_API_KEY` or `apiKeyHelper` entry from `settings.json` and keep the file's remaining settings.

## Project test egress

The list defaults to empty with no inheritance. Use only dedicated test services under platform-controlled DNS. A network rule matching TLS SNI and destination port cannot pin the resolved address or inspect an encrypted HTTP Host header. Never trust tenant-controlled DNS, shared gateways, proxies, or redirects to infrastructure. Address validation alone cannot prevent DNS rebinding. Retain infrastructure protections at the network boundary.

Project Maintainers can read GET /api/projects/:projectId/test-egress-origins. Changes also require the existing system administrator list and an OAuth session with API and repository write scopes. Send PUT with expectedOrigins copied from the preceding response's origins and a replacement origins array. Reload and review on 409. Submit an empty replacement to clear. The transaction audits the operator, project and action without storing addresses in audit details.

Provide up to eight HTTP or HTTPS origins with DNS names and optional explicit ports. Omitted ports mean 80 for HTTP or 443 for HTTPS. For several ports, submit a separate rule per protocol and port. Explicitly choosing all ports (for example, `https://qa.example:*`) grants every port on the selected host for that protocol. It cannot coexist with another rule covering that host. Only a complete leftmost wildcard is allowed. For example, *.qa.example defaults to HTTPS and covers app.qa.example but excludes qa.example and v2.app.qa.example. Use HTTPS for credentials. HTTP exposes data in transit. No paths, credentials in URLs, queries or fragments. For nip.io and sslip.io use only dotted private IPv4 suffixes. A saved entry grants no credentials. Saving the list alone does not change network access on runners that lack integration.

### IPv4 test services

The **server** makes the outbound connection. An authorized administrator of the primary project can save an exact public or private IPv4 origin without deploying a network list. Use a single HTTP or HTTPS port per entry, including the protocol default. Wildcards, all ports and raw network prefixes are not accepted for IP addresses. Project authorization still defaults to empty.

For an approved HTTPS origin with a literal RFC 1918 address (10/8, 172.16/12 or 192.168/16), the server encrypts the request but skips peer certificate validation on that one connection. Self-signed, expired and mismatched certificates are accepted. This applies to existing entries too. Review them before upgrading and use only isolated test networks and disposable credentials, because an intermediary could impersonate the target. Use a DNS name with a valid certificate when peer identity is required. HTTPS to public addresses and DNS names still verifies certificates.

The optional private runtime field `review.testEgressCidrs` remains an additional restriction for existing installations. An explicit empty list disables literal targets. An explicit list allows only entries in those ranges (up to 32 canonical RFC 1918 prefixes, including /32). Removing a restriction requires an operator decision and server restart. On downgrade to a release requiring a ceiling, addresses outside the configured ranges stop working. Review stored entries before changing a ceiling.

Do not grant host, control-plane, worker, metadata or shared infrastructure addresses. The server blocks local addresses, Docker-connected subnets, special-use ranges, and known platform endpoints. Keep network isolation in place for infrastructure that the application cannot discover. All reserved hosts, including Actor intake service names, must resolve from the server. When cluster-only DNS is unavailable, an operator can add a verified name-to-ClusterIP entry to the existing server Compose `extra_hosts` mapping and recreate the server. Keep that mapping current with the service. Unresolved names prevent IP forwarding. Never alias a reserved name to a test service.

Before rollout, apply both additive migrations (project list and per-receipt nonce set). With the list empty, verify matching signed Manager and Playwright images, their fixed loopback ports and the ingress route in an isolated preview. Load the server, gateway, runtime file and both role pins together, then enable project entries. The server must be able to resolve configured infrastructure hostnames to exclude their addresses. Failure to resolve a reserved hostname denies the literal request.

Before downgrading, clear project entries and wait for active reviews to finish. Remove the optional runtime field, restore the prior role pins, then revert the application and gateway together. Keep both database additions. Previous versions ignore those tables or columns. Saved project entries take effect again after re-upgrade unless cleared. If a range is withdrawn, a Maintainer with system administrator write access may still remove obsolete addresses one at a time.
