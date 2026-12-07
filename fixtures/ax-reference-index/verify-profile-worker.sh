# Run inside run.sh so the exact preparer route and client identity remain live.
verify_profile_worker() (
  set -euo pipefail
  local receipt=$1 node port postgres forward
  [[ "${GITHUB_ACTIONS:-}" == true && "${KUBECTL_CONTEXT:-}" == kind-ax-reference-oci ]]
  [[ "${AX_PREPARER_TLS_ADDRESS:-}" =~ ^127[.]0[.]0[.]1:[0-9]+$ && -d "${AX_PREPARER_TLS_DIR:-}" ]]
  cd "$GITHUB_WORKSPACE"

  bash scripts/github-build-image.sh postgres dev-agent-postgres:ax-project-profile
  postgres=$(docker run -d --rm -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=fixture dev-agent-postgres:ax-project-profile)
  forward=""
  trap 'if [[ -n "$forward" ]]; then kill "$forward" 2>/dev/null || true; fi; docker stop "$postgres" >/dev/null' EXIT
  for attempt in {1..60}; do
    if docker exec "$postgres" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
    [[ "$attempt" -lt 60 ]]
    sleep 1
  done
  port=$(docker port "$postgres" 5432/tcp)
  export DATABASE_URL="postgresql://postgres:fixture@127.0.0.1:${port##*:}/postgres"
  printf '::add-mask::%s\n' "$DATABASE_URL"
  pnpm --filter @ci-agent/server prisma:generate
  pnpm --filter @ci-agent/server exec prisma migrate deploy

  kubectl --context "$KUBECTL_CONTEXT" -n ate-system port-forward svc/atenet-router --address 127.0.0.1 :80 > "$receipt/profile-reader-forward.log" 2>&1 &
  forward=$!
  for attempt in {1..30}; do
    port=$(sed -nE 's/^Forwarding from 127[.]0[.]0[.]1:([0-9]+) -> [0-9]+$/\1/p' "$receipt/profile-reader-forward.log")
    if [[ "$port" =~ ^[0-9]+$ ]]; then break; fi
    kill -0 "$forward" || break
    sleep 1
  done
  if [[ ! "$port" =~ ^[0-9]+$ ]]; then
    cat "$receipt/profile-reader-forward.log" >&2
    return 1
  fi
  export AX_GUEST_ADDRESS="127.0.0.1:$port"
  node=$(kind get nodes --name "$KIND_CLUSTER_NAME" | head -n1)
  AX_ISSUE_PLAN_HOST=$(docker inspect --format '{{(index .NetworkSettings.Networks "kind").Gateway}}' "$node")
  export AX_ISSUE_PLAN_HOST

  local control=localhost:5001/ax-reference-profile-control:fixture
  bash scripts/github-build-ax-image.sh ax-control "$control" "$GITHUB_SHA"
  docker push "$control"
  AX_ROLLOUT_CONTROL_IMAGE=$(docker image inspect --format '{{index .RepoDigests 0}}' "$control")
  export AX_ROLLOUT_CONTROL_IMAGE
  export AX_ROLLOUT_NATIVE_BASE=ghcr.io/linghaosu/dev-agent-ax-runner@sha256:7d6a0220f59474132c1d695801f858fa8d438cbb6c5941b93a54b8c6dbfccd4b
  export AX_ROLLOUT_REDIS_IMAGE=docker.io/library/redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe
  export FIXTURE_AX_PROJECT_REFERENCE=1 AX_REFERENCE_FIXTURE_ROOT="$receipt"

  local combined=.substrate-source/internal/e2e/suites/combinedvolumes
  cp fixtures/ax-reference-component-set/operator-template_test.go fixtures/ax-reference-index/profile-worker_test.go "$combined/"
  bash fixtures/ax-controlled-rollout/with-control-plane.sh bash -euc '
    export AX_OPERATOR_FIXTURE_IMAGE="$AX_RUNNER_IMAGE" NO_DEV_ENV=true KO_DOCKER_REPO=localhost:5001 BUCKET_NAME=ate-snapshots
    cd .substrate-source
    hack/run-e2e.sh ./internal/e2e/suites/combinedvolumes -run "^TestOperatorProjectProfileWorker$" -count=1
  ' 2>&1 | tee "$receipt/profile-worker.txt"
  grep -F 'AX project tasks used the pinned commit, saved both results and released both Actors' "$receipt/profile-worker.txt"
)
