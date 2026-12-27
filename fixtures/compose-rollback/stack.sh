#!/usr/bin/env bash
# Shared by the isolated rollback and nightly jobs. Source from the checkout root.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && -n ${RUNNER_TEMP:-} ]]
unset DOCKER_CONTEXT
export DOCKER_HOST=unix:///var/run/docker.sock
test -z "$(docker ps -aq --filter label=com.docker.compose.project=dev-agent)"
test -z "$(docker volume ls -q --filter label=com.docker.compose.project=dev-agent)"
root=$PWD
fixture=$RUNNER_TEMP/review-fixture
mkdir "$fixture"
git init -q "$fixture/work"
echo 'export const sum = (a, b) => a - b;' > "$fixture/work/sum.js"
git -C "$fixture/work" add sum.js
git -C "$fixture/work" -c user.name=Fixture -c user.email=fixture@example.test commit -qm fixture
revision=$(git -C "$fixture/work" rev-parse HEAD)
cp fixtures/docker-coding-agent-addon/verify-substrate.mjs docker/substrate-claude-review.mjs "$fixture/"
install -m 755 fixtures/docker-coding-agent-addon/dev-agent-addon "$fixture/dev-agent-addon"
printf '%s\n' '#!/bin/sh' 'exec node /fixture/substrate-claude-review.mjs "$@" --addon' > "$fixture/ci-agent-claude-review"
chmod 755 "$fixture/ci-agent-claude-review"
for dir in "$@"; do
  cp -R deploy/. "$dir/deploy/"
  cp scripts/github-release-manifest.sh scripts/deploy-wait-idle.sh "$dir/scripts/"
done

compose() { (cd deploy && docker compose --project-name dev-agent --env-file .env "$@"); }
sql() { compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U ci_agent -d ci_agent -c "$1"; }
migrations() { sql 'SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL'; }
tasks() { sql "SELECT id FROM \"Task\" WHERE status = 'COMPLETED' ORDER BY id"; }
active_stack() {
  sha256sum deploy/.env
  compose ps -q | sort
  migrations
  tasks
}
check_baseline() {
  test "$(active_stack)" = "$baseline_state"
  verify_images
  compose exec -T server curl -qfsS --noproxy '*' --max-time 10 -o /dev/null http://127.0.0.1:8787/healthz
  curl -qfsS --noproxy '*' --max-time 10 -o /dev/null http://127.0.0.1:8080/
}
verify_images() {
  local service key image
  for service in postgres web server docker-capture; do
    key=${service^^}
    if [[ $service == docker-capture ]]; then key=SERVER; fi
    image=$(sed -n "s/^${key}_IMAGE=//p" deploy/.env)
    test "$(docker inspect --format '{{.Image}}' "$(compose ps -q "$service")")" = "$(docker image inspect --format '{{.Id}}' "$image")"
  done
}
up() {
  bash deploy/release.sh up "v0.0.0-dev.$(git rev-parse HEAD)"
  verify_images
}
review() {
  compose exec -T -w /app/apps/server -e "FIXTURE_ROOT=$fixture" -e "FIXTURE_REVISION=$revision" \
    -e "FIXTURE_SUBSTRATE_IMAGE=$(cat "$RUNNER_TEMP/$1.image")" server \
    node --import tsx --input-type=module - < "$root/fixtures/compose-rollback/review.mjs"
}

cd "$root/baseline"
bash deploy/release.sh init "v0.0.0-dev.$(git rev-parse HEAD)"
sed -i 's|^GITLAB_URL=.*|GITLAB_URL=https://gitlab.example.invalid|;s/^GITLAB_OAUTH_CLIENT_.*=$/&fixture/;s/^GITLAB_FE_PR_TOKEN.*=$/&fixture/' deploy/.env
up
