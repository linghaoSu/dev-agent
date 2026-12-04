#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${KIND_CLUSTER_NAME:-}" == ax-data-cache ]]
network=ax-selenium-worker-private
docker network create --internal "$network"
docker run -d --network "$network" --name ax-selenium-worker-page \
  node:26-bookworm-slim node -e '
    require("node:http").createServer((request, response) => {
      response.setHeader("Content-Type", "text/html");
      response.end("<title>Browser proof</title><div id=proof style=width:96px;height:64px;background:blue>worker-browser-proof</div>");
    }).listen(80, "0.0.0.0");'
docker run -d --network "$network" --name ax-selenium-worker-grid --shm-size=2g \
  -e SE_VNC_NO_PASSWORD=true -e SE_VNC_VIEW_ONLY=true selenium/standalone-chrome:4.27.0
grid_ip="$(docker inspect --format '{{(index .NetworkSettings.Networks "ax-selenium-worker-private").IPAddress}}' ax-selenium-worker-grid)"
[[ "$grid_ip" =~ ^172\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ -z "$(docker port ax-selenium-worker-grid)" ]]
grid="$grid_ip:4444"
vnc="$grid_ip:7900"
for i in {1..40}; do
  if curl -fsS --max-time 2 "http://$grid/status" | jq -e '.value.ready' >/dev/null; then break; fi
  sleep 1
done
curl -fsS --max-time 2 "http://$grid/status" | jq -e '.value.ready' >/dev/null
video_dir="$RUNNER_TEMP/selenium-worker-videos"
mkdir -m 0777 "$video_dir"
docker run -d --network "$network" --name ax-selenium-worker-recorder \
  -e DISPLAY_CONTAINER_NAME=ax-selenium-worker-grid -e SE_NODE_GRID_URL=http://ax-selenium-worker-grid:4444 \
  -e SE_VIDEO_FILE_NAME=auto -e SE_VIDEO_RECORD_STANDALONE=true \
  -e SE_HUB_HOST=ax-selenium-worker-grid -e SE_HUB_PORT=4444 \
  -v "$video_dir:/videos" selenium/video:ffmpeg-7.1-20241225
bind="$(docker network inspect kind --format '{{(index .IPAM.Config 0).Gateway}}')"
[[ "$bind" =~ ^172\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
{
  printf 'FIXTURE_BROWSER_HOST=%s\nFIXTURE_BROWSER_GRID=http://%s/wd/hub\nFIXTURE_BROWSER_VNC=ws://%s/websockify\n' "$bind" "$grid" "$vnc"
  printf 'FIXTURE_BROWSER_VIDEO_DIR=%s\n' "$video_dir"
  printf 'FIXTURE_BROWSER_WORKER_ID=%s\n' "$(docker inspect --format '{{.Id}}' ax-selenium-worker-grid)"
} >> "$GITHUB_ENV"
