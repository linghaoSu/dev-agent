# Browser verification and preview

## Built-in Playwright for Docker and AX Issue tasks

Set `PLAYWRIGHT_BROWSER_POLICY` to choose Playwright for approved Issue implementations in the listed GitLab projects. The value identifies the forward proxy reachable by the browser publisher and the exact HTTP or HTTPS origins allowed for each numeric project ID.

```dotenv
PLAYWRIGHT_BROWSER_POLICY='{"proxyUrl":"http://browser-proxy.example:3128","projectOrigins":{"123":["https://preview.example"]}}'
```

Set `RUNNER_DOCKER_NETWORK=none` on a Docker deployment that enables this policy. Browser requests reach the forward proxy over a task-owned Unix socket. The agent must already have a supported way to reach its model and Git endpoints under this network configuration. Configure the proxy to enforce its own destination policy. With GitLab OAuth enabled, the task detail exposes the live, read-only view while the task owns a browser. A signed-in viewer can open the shared link. Completed recordings remain available through task details according to existing project permissions.

For ordinary native AX Issue implementations, use an AX runner pinned by image digest and allow the separate publisher Actor to reach the configured proxy. Each active browser uses an AX worker slot in addition to the Agent's slot. Use a deployment proxy address that the server and AX publisher can both reach in a mixed deployment. AX tasks using task control have a separate execution path.

## Selenium Grid

Deploy an optional Selenium Grid when agents need to reproduce browser behavior. Use `SELENIUM_REMOTE_URL` for the WebDriver endpoint reachable from the runner. Use `SELENIUM_PREVIEW_URL` for the preview endpoint when you provide a live preview service. The runner and the viewer may be on different networks.

## Verify from a test task

1. Confirm Grid readiness from the runner with `ci-agent-selenium status`.
2. Start an authorized test page with `ci-agent-selenium start https://example.com`.
3. Confirm the test task can navigate and that the intended viewer can open any configured preview. Check connectivity and authorization separately.
4. Close the browser session after the test. Keep screenshots and recordings in the intended artifact scope.

Reuse your deployment's access controls for preview and recordings. See [Environment variables](./environment-variables) for the runner settings.
