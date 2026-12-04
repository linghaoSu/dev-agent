# Deploy Dev Agent with Compose

Use a fresh test database for the first deployment. Select one GitHub release and
download its `deployment-manifest.json`. Verify the repository, release tag, source
commit, and immutable image references before configuring your environment.

The manifest's server image is the public base. Build the full server in your own
remote CI before the first deployment. Check out the commit named by the verified
manifest in that CI job:

```sh
manifest=/path/to/verified/deployment-manifest.json
test "$(git rev-parse HEAD)" = "$(jq -er .commit "$manifest")"
base=$(jq -er .images.server "$manifest")
derived=registry.example.test/your-team/dev-agent-server:with-annotations
bash scripts/build-server-with-plannotator.sh "$base" "$derived"
bash scripts/verify-server-with-plannotator.sh "$derived"
docker push "$derived"
docker buildx imagetools inspect "$derived"
```

Use the digest returned by your registry for the derived server. Replace the
example registry and authenticate to your own registry using your normal CI
setup. Keep the derived image and its build cache inside that deployment's
registry, or build directly on the deployment host with a local tag and pull only
the other named Compose services (`postgres` and `web`). The derived build requires access to the pinned upstream
Bun release, Plannotator source and npm dependencies. The public base and
its build never fetch or include Plannotator or Bun.

1. Copy `deploy/.env.example` to `deploy/.env`. Set `SERVER_IMAGE` to the
   derived server digest. Use the manifest digests for `WEB_IMAGE`, `RUNNER_IMAGE`,
   and `POSTGRES_IMAGE`. If interactive annotation is unnecessary, you can use
   the manifest's server base directly. Tasks and built-in approval still work
   with that base. Use the derived image to enable interactive annotation.
2. Set a PostgreSQL password and `DATABASE_URL` to the Compose PostgreSQL service,
   for example `postgresql://ci_agent:<url-escaped-password>@postgres:5432/ci_agent`.
3. Set `PUBLIC_BASE_URL` and configure the GitLab OAuth application, webhook secret,
   bot access and token encryption key for your own instance. Keep `deploy/.env`
   local and set restrictive file permissions. If credentials are unavailable,
   create a disposable integration project first.
4. Pull the release images with `docker compose --project-name dev-agent --env-file deploy/.env -f deploy/docker-compose.yml pull` when using a private registry. If the derived server was built directly on this host, use `pull postgres web` instead.
   Apply migrations with
   `docker compose --project-name dev-agent --env-file deploy/.env -f deploy/docker-compose.yml run --rm server pnpm --filter @ci-agent/server exec prisma migrate deploy`.
   Start the stack with
   `docker compose --project-name dev-agent --env-file deploy/.env -f deploy/docker-compose.yml up -d`.
   Confirm the web console and server health before configuring a webhook.

### Verify annotations in a disposable deployment

Use one authorized test project, a disposable database, and the derived digest
from the job above. Retain the base and derived digests in the private report.
The runtime smoke checks the actual Plannotator process with the network disabled.
For browser and lifecycle coverage, run the following from the deployed web
console, using two separate pending plans:

1. Open the first plan and choose the annotation action. Select a sentence in
   the document, add a unique comment, then submit it for revision. Verify that
   the plan's revision action was recorded exactly once and that its revision
   contains the selected text and comment.
2. Open the second pending plan, approve it from the annotation UI, and verify
   that its approval was recorded exactly once for the correct plan. Refresh
   both pages to verify the decisions persisted.
3. Record the build SHA, base/derived digests, browser result, and the two
   decision outcomes. Leave the test deployment intact until these results can
   be checked. Keep private links and reports off public release assets.


AX is optional. Use the independently verified AX image digest and supply
the AX endpoint, guest endpoint, AteSpace, TLS settings and an explicit project
allow-list for your own cluster. Do not reuse a previously created actor for a
new image. A private deployment system may verify and consume the release
manifest outside this GitHub repository.

For a deployment that selects Claude Code or Cursor, see
[operator-built agent images](agent-addons.md) before changing runner digests.


For integration tests, use a disposable GitLab project. Set both its numeric
`E2E_GITLAB_PROJECT_ID` and its full `E2E_GITLAB_PROJECT_PATH` in the test
environment. Test mutations and cleanup check the live project path before
changing branches, merge requests, or issues. The default workflow exercises
the application and browser contracts without a live GitLab project.
