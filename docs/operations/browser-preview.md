# Browser verification and preview

## Built-in Playwright for Docker reviews and Issue tasks

Set `PLAYWRIGHT_BROWSER_POLICY` to choose Playwright for MR reviews and approved Issue implementations in the listed GitLab projects. The value identifies the forward proxy reachable by the browser publisher and the exact HTTP or HTTPS origins allowed for each numeric project ID.

```dotenv
PLAYWRIGHT_BROWSER_POLICY='{"proxyUrl":"http://browser-proxy.example:3128","projectOrigins":{"123":["https://preview.example"]}}'
```

In a browser-enabled task, run `ci-agent-playwright status` first. Match the scheme, host and port of the MR preview URL against `allowedOrigins`, then use `ci-agent-playwright open <url>` to visit the page. A local HTTP 200 from the workspace only confirms that the server is up. The browser needs a permitted entry point.

### MR reviews

The deployment policy limits the projects and network destinations available to Playwright. In **Review settings → Browser visual verification**, enable a matching [review rule](../guide/console#browser-visual-verification) for Docker or Substrate. Verification defaults to off. A project can inherit rules from a group or the system. To test the full path on a temporary project, select **All MRs**. An empty rule set, a disabled scope or `/review --no-integration` leaves the browser off. `--integration` does not override these settings.

For assignment, update and `/review` tasks, install a Runner with Playwright and the task-private Codex Responses transport. Set `BROWSER_ARTIFACT_ROOT` and bind a Codex API key or ChatGPT OAuth credential through the server gateway, or a scoped Copilot model supporting Responses. The server checks the open MR, source and target project IDs and exact head against GitLab. Forks, unverified heads, unsupported credentials and `/review --no-integration` run without a browser.

The agent uses a separate checkout and a disposable container with network mode `none`. The retained checkout and container remain available for subsequent MR sessions. Allow the server to reach the forward proxy. Browser traffic is limited to the project's approved origins. The read-only MR preview requires GitLab OAuth and project Reporter access on each request.

Verify with a same-project `/review --integration` on an approved test origin. Confirm the task records a browser action, a Reporter can open the preview and a signed-in nonmember cannot. Repeat with `--no-integration` and confirm no browser is offered. Open an MR session afterward to check workspace continuity.

### Direct Issue implementations

Docker keeps this option off by default. An operator can add `directIssueOrigins` to the existing `PLAYWRIGHT_BROWSER_POLICY`. Each project can select one HTTPS origin already in its own `projectOrigins` list. This example uses a synthetic project.

```dotenv
PLAYWRIGHT_BROWSER_POLICY='{"proxyUrl":"http://browser-proxy.example:3128","projectOrigins":{"123":["https://preview.example"]},"directIssueOrigins":{"123":"https://preview.example"}}'
```

Enable GitLab OAuth and set `BROWSER_ARTIFACT_ROOT`. Use a Runner with task-private Responses transport and a bound Codex API key or ChatGPT OAuth credential through the server gateway. The initiator needs write authorization and project Developer access. Both the original task and the current Issue must carry `copilot/planned`. The Issue must be open, non-confidential and in the same project. Its current labels must match an enabled Issue label rule. **All MRs** has no effect here. The worker checks access and rules again before launch and stops a prepared browser task if access was withdrawn.

The browser runs in a separate container and can visit the selected deployed site. It cannot reach a loopback server in the Docker implementation workspace. **Browser evidence describes the deployed version only.** Verify unpublished edits separately. The server still commits from the original task directory and opens a Draft MR. Live frames and recordings require project Reporter access.

To opt out, remove the project from `directIssueOrigins` and reload the deployment configuration. New direct Issue tasks run without a browser. Keep `projectOrigins` unchanged to preserve MR review and approved Issue policies.

### Approved Issue implementations

Docker launches an approved Issue implementation with network mode `none` when the policy lists the project and Codex uses a bound API key, a scoped Copilot model that supports Responses, or a bound native ChatGPT OAuth credential with direct server model egress. Install a Runner image that includes the task-private model transport. Native OAuth requires `SERVER_EGRESS_PROXY` to be unset and direct TLS access from the server to `chatgpt.com:443` and `auth.openai.com:443`. The tunnel validates the TLS hostname against those destinations and preserves the stock client's TLS session. Other Docker browser configurations require `RUNNER_DOCKER_NETWORK=none` and a model connection that works in that network mode.

Browser requests reach the forward proxy over a separate task-owned Unix socket. Configure the proxy to enforce its destination policy. With GitLab OAuth enabled, the task detail exposes the live, read-only view while the task owns a browser. A signed-in viewer can open the shared link. Completed recordings remain available through task details according to existing project permissions.

### Verify a Playwright deployment

Use an approved disposable Issue implementation and a test page on an origin allowed by the project's browser policy.

1. In the running task, have the agent run `ci-agent-playwright open https://preview.example/check`. Substitute your allowed test URL. Check the navigation result, perform a visible action on the page, and leave the browser open for the live check.
2. Open the live preview from task details. Share the link with a signed-in viewer other than the task initiator. Check that the viewer sees the changed page and has no browser input. Open the link and its frame URL in a signed-out window and verify that neither exposes the preview.
3. Have the agent run `ci-agent-playwright end` and let the task finish. In task details, confirm that the screenshot and operation timeline match the run and that the recording plays. Recording access follows task-detail permissions.
4. Repeat with a separate task and cancel it after the live frame appears. Confirm that the browser is reclaimed and live frames stop. Any finalized recording should remain playable by a viewer who has task-detail access.

## Verify a preview after an approved MR fix

For projects with separate deployment and Playwright jobs, configure the server with the numeric GitLab project ID and two distinct job names from the same MR pipeline.

```dotenv
MR_FIX_PREVIEW_CHECKS='{"123":{"deployJob":"deploy_to_test","playwrightJob":"preview-e2e"}}'
```

After implementing an approved plan, both Docker and native Substrate wait up to ten minutes. The new commit must match the remote source branch, the current MR and its head pipeline. The browser job must start after successful deployment and publish a nonempty JUnit suite named after the job. All cases must pass. The server checks the branch and pipeline again before reporting the commit, pipeline ID and test count. Missing jobs, skipped tests or timeouts fail verification. Check the remote branch before retrying because the push may have succeeded.

Use a trusted pipeline definition to fix the deployment target and checks. Have the test confirm which revision is actually served, then compare the rendered page against the live same-origin API. Keep disposable login credentials in a trusted test environment. Never supply them to untrusted MR code. The server reads GitLab job metadata and test reports. The tests themselves are responsible for verifying the page and the API.

Use same-project MRs, individually named unsharded jobs and pipelines on the source SHA. Both verification modes reject a commit with no file changes against the approved revision. Leaving the setting unset keeps the usual behavior. Direct `--no-plan` runs are unaffected.

### Resume verification after a push

When GitLab confirms the new MR head, the source branch and the changed files, a failed check leaves the task failed. Wait for the deployment and failure report to finish. Select **Retry preview only** in the task. This checks the published revision once, without starting a coding agent, approving the plan again or pushing another commit. An older preview stays failed. A different MR head, generation or approval requires a fresh check of the current plan. On success, the same task reports the verified revision and test count.

### Run Playwright outside the branch pipeline

To pilot this on one MR, add a positive numeric `mergeRequestIid` to that project's socket policy. The source branch must still match. Other MRs keep their normal behavior. Omit the field to apply the branch check to the whole project.

For an authenticated check, use a dedicated test branch with restricted write access and a verifier on a trusted host. This alternative works without a GitLab browser job. Configure each project for one mode. Only the exact listed source branches may start approved implementations in this mode.

```dotenv
MR_FIX_PREVIEW_CHECKS='{"123":{"sourceBranches":["fix/preview"],"previewUrl":"https://preview.example/project-{iid}/","playwrightSocket":"/run/ci-agent-fix-preview/check.sock"}}'
```

Have the trusted build place `<meta name="ci-commit-sha" content="FULL_SHA">` in the HTML head, substituting the 40 lowercase hexadecimal characters of the source commit. Deploy the HTML and its assets together. Keep the build and checks under operator control. A marker supplied by arbitrary branch code cannot establish trust.

Install the pinned browser on the verifier host with Node 26. Run the verifier as an unprivileged user with the Chromium sandbox enabled. Give only the verifier and the server access to the socket directory. In Compose, bind that directory read-only into `server`. Keep the checks file and secrets off the server, task containers and branch pipeline.

```sh
npm ci --prefix docker/playwright-runtime
node docker/playwright-runtime/node_modules/playwright-core/cli.js install chromium
node scripts/fix-preview-playwright.mjs /run/ci-agent-fix-preview/check.sock /private/checks.mjs
```

Use an operator-owned checks module such as the following synthetic example. Include only the necessary same-origin paths. Add an optional `async login(page)` to establish a short-lived test session after the first version match. Verify the exact login page before entering credentials. Restrict host egress to the trusted origin, and never log session data or enable tracing.

Concurrent attempts share the module. Keep responses and page references local to each attempt. For example, create `const state = { seen: 0 }` inside `login(page)`, increment it in a page response listener for the expected API and return it. Only that attempt's check and comparison callbacks receive the value, even across a shell reload. Checks taking just `page` still work. A failed check reports its stage and a fixed reason, so inspect the named step on the verifier without copying browser data into the task.

```js
export default {
  123: {
    previewUrl: "https://preview.example/project-{iid}/",
    paths: ["/api/items/"],
    apiPath: "/api/items/",
    async check(page) {
      const response = page.waitForResponse(r => new URL(r.url()).pathname === "/api/items/")
      await page.getByRole("button", { name: "Filter" }).click()
      await response
      await page.getByTestId("results-ready").waitFor()
      return 1
    },
    async compare(page, state, response) {
      const { items, total } = await response.json()
      const names = await page.getByRole("listitem").allTextContents()
      const shown = await page.getByTestId("total").textContent()
      return {
        empty: items.length === 0,
        fieldsMatch: names.length === items.length && names.every((name, i) => name === items[i].name),
        ...(Number.isSafeInteger(total) && { totalMatches: shown === String(total) }),
      }
    },
  },
}
```

For a shared application shell, put the marker in the child application's HTML. Add `revisionPath: "/ui/project-{iid}/"` to the project in the checks module. The verifier probes that exact same-origin path anonymously without following redirects. After login it reopens the entry page, which must load matching HTML from that path via fetch or XHR. Keep filtering and API assertions in the check so they run after the reload. The shell alone cannot pass.

Concurrent checks on one verifier can share the status of a single anonymous `revisionPath` request for the same project, MR, source branch, commit and preview settings. Each caller passes its own authorization check first. The verifier discards the status when the request ends. A redirect, cookie, private response or network error makes each waiting task check independently. Cancelling a task leaves other checks running. Each task keeps its own login, page, authenticated version check and API comparison. GitLab requests remain separate.

Leave `reuseLoginLanding` unset or `false` for the default post-login reload. Only enable it with `true` if single sign-on returns to the exact preview path and both the revision and API requests start after `login` returns. Configure `revisionPath`, `login`, `apiPath` and `compare` together. Return from `login` when the browser commits the redirect, for example with `await page.waitForURL(isPreview, { waitUntil: "commit" })`. Wait for the application and its data in `check`. A different permitted landing path still triggers a reload. Restart the verifier after editing the module. Changing this option changes the step fingerprint, so use a new task to evaluate the change.

For diagnostics on the verifier host, the Unix socket response includes an optional `x-preview-timings` JSON header (v1). Each recorded step has an integer duration in milliseconds. Skipped steps are omitted. The fields cover request validation and authorization (`bindingMs`), browser context (`browserMs`), anonymous revision probe (`probeMs`), page setup (`setupMs`), first navigation (`navigateMs`), login (`loginMs`), second navigation (`reloadMs`), page check (`checkMs`), API comparison (`compareMs`) and final version check (`revisionMs`). Comparison time includes waiting for the response to finish and running the comparison callback. It can overlap the API request timing in the task overview.

On HTTP 422, `failed` names the step without the `Ms` suffix. A timeout error or the verifier's two-minute deadline adds `timeout: true`. A manual retry has a 90-second budget including GitLab reads. If the caller disconnects first, it receives no diagnostic header. Keep raw browser errors, URLs and credentials out of logs.

The worker reads the pushed branch and MR again before each attempt. A missing or stale marker keeps verification pending for up to ten minutes without calling `login`. The verifier uses a fresh browser context, blocks third-party requests and checks each navigation redirect against the permitted paths. An out-of-scope navigation, changed head or failed check fails the task. The success response retains the matching SHA and positive check count. A successful check with no explicit return counts as one.

### Inspect preview results in the task overview

To compare the page with an API, configure both `apiPath` and `compare` in the trusted checks module. Use an exact same-origin pathname within `paths`, optionally containing `{iid}`, without a query string. After `check` finishes, the verifier passes the last matching fetch or XHR response of this attempt to `compare(page, state, response)`. Keep the existing page assertions and wait for the UI to update before reading results.

When upgrading checks that use `login`, move any filtering or reload that fetches business data into `check`. Only requests started after `login` returns qualify, even when an earlier response finishes later. Without a fresh request the API check fails. Projects without `login` continue to use responses from the current visit.

Return booleans only. Set `empty` to indicate an empty result. Return `fieldsMatch` and `totalMatches` for the comparisons you can perform. Omit `totalMatches` when the API supplies no total. The check fails if both comparisons are unavailable, the result is empty, the API is unavailable, or any comparison fails. The verifier rechecks the page version. Response bodies, business values and login details stay on the verifier.

The overview shows the approved commit, fix commit, preview build and comparison results. `API #2` identifies the second authorized path. Select **Show failed step** to inspect the original task's timings. Queue time runs from creation until first start. Preparation includes time waiting for the build. API time may overlap page loading. Skipped steps are distinct from zero milliseconds. Missing measurements from legacy verifiers and pipelines appear as unavailable.

For a pending build or version mismatch, use **Retry preview only** after the matching commit is deployed. For a 404, access denial or empty data, check the authorized route, account permissions or sample data respectively. Updated checks compare the target and scope to the original attempt and stop if either changed.

The verifier launches Chromium on demand. Each request owns a new context. Closing the connection or reaching the two-minute limit closes that context. After one minute without a context the verifier stops Chromium. Concurrent checks can finish independently.

Only the trusted server may write to the Unix socket. It checks project access, source branch, MR and commit before requesting a check. For a narrower trial, add an optional `authorize({ projectId, iid, taskId, sourceBranch, sha, previewUrl, signal })` to the operator-owned module. Return `true` only for a matching active grant. The verifier checks it before opening a context. The abort signal expires with the request. Keep any grant lookup outside the checkout.

## Migrate to Playwright and read historical recordings {#migration}

Task browsers use Playwright exclusively. Selenium sessions cannot be resumed or re-enabled after upgrading.

1. Before upgrading, drain running browser tasks. In **Task details → Recordings**, confirm that completed MP4s play. Back up the task records and `BROWSER_ARTIFACT_ROOT` together. The new server does not import raw files from a shared recorder.
2. Stop the old browser and recording containers for this deployment. Remove the old Grid override from Compose arguments and `COMPOSE_FILE`, then remove the old endpoint and recorder settings and the live preview proxy route. Keep the task artifact directory mounted at its existing path.
3. Configure the Docker policy above or the Playwright template on Substrate. Repeat the same test on each enabled backend. Check a page interaction, read-only preview, WebM playback after completion and browser cleanup on cancellation.

After upgrading, open **Recordings** on the original task to play an archived MP4. Access still depends on task permissions, retention and the file being available. Playback does not require a live browser.
