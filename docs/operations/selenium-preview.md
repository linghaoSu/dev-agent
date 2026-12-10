# Browser verification and preview

## Built-in Playwright for Docker and AX Issue tasks

Set `PLAYWRIGHT_BROWSER_POLICY` to choose Playwright for approved Issue implementations in the listed GitLab projects. The value identifies the forward proxy reachable by the browser publisher and the exact HTTP or HTTPS origins allowed for each numeric project ID.

```dotenv
PLAYWRIGHT_BROWSER_POLICY='{"proxyUrl":"http://browser-proxy.example:3128","projectOrigins":{"123":["https://preview.example"]}}'
```

Docker launches an approved Issue implementation with network mode `none` when the policy lists the project and Codex uses a bound API key, a scoped Copilot model that supports Responses, or a bound native ChatGPT OAuth credential with direct server model egress. Install a Runner image that includes the task-private model transport. Native OAuth requires `SERVER_EGRESS_PROXY` to be unset and direct TLS access from the server to `chatgpt.com:443` and `auth.openai.com:443`. The tunnel validates the TLS hostname against those destinations and preserves the stock client's TLS session. Other Docker browser configurations require `RUNNER_DOCKER_NETWORK=none` and a model connection that works in that network mode.

Browser requests reach the forward proxy over a separate task-owned Unix socket. Configure the proxy to enforce its destination policy. With GitLab OAuth enabled, the task detail exposes the live, read-only view while the task owns a browser. A signed-in viewer can open the shared link. Completed recordings remain available through task details according to existing project permissions.

In a mixed deployment, list each policy project by numeric ID in `RUNNER_AX_PROJECTS` to enable Playwright only for AX while retaining the current Docker network. Within such an AX-listed project, a task that already has a Docker route uses Playwright only when the deployment's Docker network is `none`.

For ordinary native AX Issue implementations, use an AX runner pinned by image digest. When `AX_SOCKS_PROXY_FILE` is set, the separate publisher Actor uses that SOCKS endpoint, with HTTP requests and HTTPS tunnels limited to the project's browser origins. With a `socks5://` endpoint, AX uses IPv4 addresses resolved by the server when available and preserves the original HTTP host and TLS hostname. A `socks5h://` endpoint resolves hostnames at the proxy. Allow the Actor to reach the SOCKS endpoint and configure that endpoint to allow the required frontend destinations. With no SOCKS file configured, the publisher uses the forward proxy in `PLAYWRIGHT_BROWSER_POLICY`. Each active browser uses an AX worker slot in addition to the Agent's slot. Issue planning and browser-backed implementations continue to use ordinary AX execution when task takeover is enabled.

### Verify a Playwright deployment

Use an approved disposable Issue implementation and a test page on an origin allowed by the project's browser policy. To compare Docker and AX, use the same page and actions on both runners and confirm the runtime shown in each task's details.

1. In the running task, have the agent run `ci-agent-playwright open https://preview.example/check`. Substitute your allowed test URL. Check the navigation result, perform a visible action on the page, and leave the browser open for the live check.
2. Open the live preview from task details. Share the link with a signed-in viewer other than the task initiator. Check that the viewer sees the changed page and has no browser input. Open the link and its frame URL in a signed-out window and verify that neither exposes the preview.
3. Have the agent run `ci-agent-playwright end` and let the task finish. In task details, confirm that the screenshot and operation timeline match the run and that the recording plays. Recording access follows task-detail permissions.
4. Repeat with a separate task and cancel it after the live frame appears. Confirm that the browser is reclaimed and live frames stop. Any finalized recording should remain playable by a viewer who has task-detail access.

## Selenium Grid

Deploy an optional Selenium Grid when agents need to reproduce browser behavior. Use `SELENIUM_REMOTE_URL` for the WebDriver endpoint reachable from the runner. Use `SELENIUM_PREVIEW_URL` for the preview endpoint when you provide a live preview service. The runner and the viewer may be on different networks.

### Verify a Selenium Grid deployment

1. Confirm Grid readiness from the runner with `ci-agent-selenium status`.
2. Start an authorized test page with `ci-agent-selenium start https://example.com`.
3. Confirm the test task can navigate and that the intended viewer can open any configured preview. Check connectivity and authorization separately.
4. Close the browser session after the test. Keep screenshots and recordings in the intended artifact scope.

Reuse your deployment's access controls for preview and recordings. See [Environment variables](./environment-variables) for the runner settings.
