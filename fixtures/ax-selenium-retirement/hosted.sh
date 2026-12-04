#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true ]]
receipt="$RUNNER_TEMP/ax-selenium-retirement"
videos="$RUNNER_TEMP/ax-selenium-retirement-videos"
mkdir -p "$receipt"
mkdir -m 0777 "$videos"
network=ax-selenium-retirement
pg=
cleanup() {
  if [[ -n "$pg" ]]; then docker rm -f "$pg" >/dev/null 2>&1 || true; fi
  for name in retirement-recorder retirement-grid; do
    if docker inspect "$name" >/dev/null 2>&1; then docker rm -f "$name" >/dev/null; fi
  done
  if docker network inspect "$network" >/dev/null 2>&1; then docker network rm "$network" >/dev/null; fi
}
trap cleanup EXIT
docker network create --internal "$network"
grid_image=selenium/standalone-chrome:4.27.0
recorder_image=selenium/video:ffmpeg-7.1-20241225
docker run -d --network "$network" --name retirement-grid --shm-size=2g "$grid_image"
address="$(docker inspect --format '{{(index .NetworkSettings.Networks "ax-selenium-retirement").IPAddress}}' retirement-grid)"
[[ "$address" =~ ^172(\.[0-9]+){3}$ && -z "$(docker port retirement-grid)" ]]
for i in {1..40}; do
  if curl -fsS --max-time 2 "http://$address:4444/status" | jq -e '.value.ready' >/dev/null; then break; fi
  sleep 1
done
curl -fsS --max-time 2 "http://$address:4444/status" | jq -e '.value.ready' >/dev/null
docker run -d --network "$network" --name retirement-recorder \
  -e DISPLAY_CONTAINER_NAME=retirement-grid -e SE_NODE_GRID_URL=http://retirement-grid:4444 \
  -e SE_VIDEO_FILE_NAME=auto -e SE_VIDEO_RECORD_STANDALONE=true \
  -e SE_HUB_HOST=retirement-grid -e SE_HUB_PORT=4444 \
  -v "$videos:/videos" "$recorder_image"
docker inspect --format '{{index .RepoDigests 0}}' "$grid_image" "$recorder_image" > "$receipt/images.txt"
bash scripts/github-build-image.sh postgres dev-agent-postgres:selenium-retirement
pg=$(docker run -d --publish 127.0.0.1::5432 -e POSTGRES_PASSWORD=fixture dev-agent-postgres:selenium-retirement)
for i in {1..40}; do
  if docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres >/dev/null
pg_port=$(docker port "$pg" 5432/tcp)
[[ "$pg_port" =~ ^127\.0\.0\.1:[0-9]+$ ]]
export DATABASE_URL="postgresql://postgres:fixture@127.0.0.1:${pg_port##*:}/postgres"
echo "::add-mask::$DATABASE_URL"
pnpm --filter @ci-agent/server prisma:generate
pnpm --filter @ci-agent/server exec prisma migrate deploy
RETIREMENT_GRID="http://$address:4444/wd/hub" RETIREMENT_VIDEO_DIR="$videos" RETIREMENT_RECEIPT_DIR="$receipt" \
  pnpm exec tsx fixtures/ax-selenium-retirement/retirement.mts
test -s "$receipt/receipts.json"
