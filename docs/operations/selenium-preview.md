# Browser verification and preview

Deploy an optional Selenium Grid when agents need to reproduce browser behavior. Use `SELENIUM_REMOTE_URL` for the WebDriver endpoint reachable from the runner. Use `SELENIUM_PREVIEW_URL` for the preview endpoint when you provide a live preview service. The runner and the viewer may be on different networks.

## Verify from a test task

1. Confirm Grid readiness from the runner with `ci-agent-selenium status`.
2. Start an authorized test page with `ci-agent-selenium start https://example.com`.
3. Confirm the test task can navigate and that the intended viewer can open any configured preview. Check connectivity and authorization separately.
4. Close the browser session after the test. Keep screenshots and recordings in the intended artifact scope.

Reuse your deployment's access controls for preview and recordings. See [Environment variables](./environment-variables) for the runner settings.
