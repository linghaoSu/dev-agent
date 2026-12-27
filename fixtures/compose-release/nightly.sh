#!/usr/bin/env bash
# Keep real Compose interpolation and release verification. Replace only the network, clock and deployment host.
set -euo pipefail
export NIGHTLY_FIXTURE=$(mktemp -d)
trap 'rm -rf -- "$NIGHTLY_FIXTURE"' EXIT
export docker_bin=$(command -v docker)
mkdir "$NIGHTLY_FIXTURE/scripts"
cp -R deploy "$NIGHTLY_FIXTURE/"
cp scripts/github-release-manifest.sh scripts/deploy-wait-idle.sh "$NIGHTLY_FIXTURE/scripts/"
cd "$NIGHTLY_FIXTURE"
export PATH="$NIGHTLY_FIXTURE:$PATH"
cat > date <<'EOF'
#!/usr/bin/env bash
if [[ $1 == +%Y%m%d ]]; then
  [[ $TZ == Asia/Shanghai ]] || exit 1
  echo "$day"
else exec /usr/bin/date "$@"; fi
EOF
cat > curl <<'EOF'
#!/usr/bin/env bash
set -eu
while (( $# )); do
  case "$1" in
    -o) shift; output=$1 ;;
    http*) url=$1 ;;
  esac
  shift
done
case "$url" in
  https://api.github.com/repos/linghaoSu/dev-agent/releases\?*)
    cp "$NIGHTLY_FIXTURE/releases" "$output"
    echo "${http:-200}" ;;
  https://api.github.com/repos/linghaoSu/dev-agent/commits/v0.0.0-nightly."$day")
    jq '{sha:.commit}' "$NIGHTLY_FIXTURE/manifest" > "$output"
    echo 200 ;;
  https://github.com/linghaoSu/dev-agent/releases/download/v0.0.0-nightly."$day"/deployment-manifest.json)
    if [[ -n ${manifest_error:-} ]]; then echo "$manifest_error"; exit 22; fi
    cp "$NIGHTLY_FIXTURE/manifest" "$output" ;;
  http://127.0.0.1:8080/) echo "${health:-200}" ;;
  *) exit 1 ;;
esac
EOF
cat > docker <<'EOF'
#!/usr/bin/env bash
set -eu
case "$*" in
  --config*"buildx imagetools inspect "*) ;;
  compose*"config --format json"|compose*"config --no-path-resolution --format json") exec "$docker_bin" "$@" ;;
  compose*"ps --all -q server") if [[ -n ${live_server:-} ]]; then echo existing-server; fi ;;
  "inspect --format {{json .Mounts}} -- existing-server") cat "$NIGHTLY_FIXTURE/live-mounts" ;;
  compose*"ps --status running -q postgres")
    if [[ -n ${db_running:-} ]]; then echo postgres; fi ;;
  compose*"ps --status running -q "*) echo "${!#}" ;;
  "inspect --format {{.Config.Image}} -- "*)
    if [[ ${!#} == server ]]; then echo private-fixture
    elif [[ ${!#} == redis ]]; then echo docker.io/library/redis:7-alpine
    else jq -r --arg role "${!#}" '.images[if $role == "docker-capture" then "server" else $role end]' "$NIGHTLY_FIXTURE/manifest"; fi ;;
  "network inspect -- dev-agent_default") [[ -z ${deny_network:-} ]] ;;
  compose*"run --rm --no-deps --pull never -T -w /app/apps/server server node --import tsx src/runtime/substrate/check-receiver.ts")
    echo check >> "$NIGHTLY_FIXTURE/receiver-checks"
    echo private-fixture >&2
    if [[ -n ${receiver_exit:-} ]]; then exit "$receiver_exit"; fi
    [[ -z ${deny_receiver:-} ]] ;;
  "volume ls -q --filter name=^dev-agent_postgres-data$")
    if [[ -n ${existing_volume:-} ]]; then echo dev-agent_postgres-data; fi ;;
  compose*"ps --all -q postgres") if [[ -n ${stopped_postgres:-} ]]; then echo postgres; fi ;;
  "run --rm --network none --read-only --pull missing --entrypoint sh --mount type=volume,source=dev-agent_postgres-data,target=/var/lib/postgresql/data,readonly,volume-nocopy ghcr.io/linghaosu/dev-agent-postgres@sha256:"*" -ec "*)
    [[ ${existing_volume:-} == empty ]] ;;
  "run --rm -i --pull never --platform linux/amd64 --read-only --network none "*)
    # Simulate the signed Server parser. The actual approval checks run in addon-pilot.test.ts.
    server=$(jq -er '.images.server' "$NIGHTLY_FIXTURE/manifest")
    grep -Fxq "$server" "$NIGHTLY_FIXTURE/pulled"
    [[ "$*" == *"--log-driver none "*"--entrypoint node $server --import tsx "*"parseCodingAgentAddons"* ]]
    [[ "$*" != *'--mount'* && "$*" != *'CODING_AGENT_ADDONS'* && "$*" != *'private-fixture'* ]]
    echo private-fixture >&2
    jq -se --slurpfile approved "$NIGHTLY_FIXTURE/approved" '
      def pins: map(.pilot.enabled = false);
      length == 1 and (.[0] | pins) == ($approved[0].CODING_AGENT_ADDONS | fromjson | pins)
    ' >/dev/null ;;
  compose*"exec -T postgres psql "*"SET default_transaction_read_only = on"*"to_regclass"*)
    if [[ -n ${db_error:-} ]]; then echo 'private-fixture' >&2; exit 1; fi
    echo "${db_schema:-1|1|1|1|1}" ;;
  compose*"exec -T postgres psql "*"SET default_transaction_read_only = on"*"count(*)"*"rolled_back_at IS NULL"*)
    [[ "$*" != *projectId* && "$*" != *" t.id"* ]]
    if [[ -n ${unreleased:-} ]]; then [[ "$*" == *"SubstrateActorRun"*"state <> 'released'"* ]]; fi
    if [[ -n ${new_work:-} && -f "$NIGHTLY_FIXTURE/guide-events" ]]; then echo '1|0|0|0|0'
    else echo "${db_counts:-0|0|0|0}|${unreleased:-0}"; fi ;;
  "pull "*)
    if [[ ${!#} == "${missing:-}" ]]; then echo private-fixture >&2; exit 1; fi
    if [[ ${!#} == "${interrupt_pull:-}" ]]; then
      echo "${!#}" > "$NIGHTLY_FIXTURE/interrupted"
      kill -TERM "$BASHPID"
    fi
    echo "${!#}" >> "$NIGHTLY_FIXTURE/pulled" ;;
  "image inspect "*)
    [[ ${!#} != "${missing:-}" ]] && grep -Fxq "${!#}" "$NIGHTLY_FIXTURE/pulled" || exit 1
    echo linux/amd64 ;;
  compose*"pull redis") if [[ -n ${receipt_changed:-} ]]; then echo '{}' > .substrate-prewarm.json; fi ;;
  compose*"up "*"--pull never"*) echo up >> "$NIGHTLY_FIXTURE/events" ;;
  compose*"run "*"--pull never"*"prisma migrate deploy") echo migrate >> "$NIGHTLY_FIXTURE/events" ;;
  compose*" pull") echo pull >> "$NIGHTLY_FIXTURE/guide-events" ;;
  compose*" up -d --wait postgres redis"|compose*" up -d --wait") echo up >> "$NIGHTLY_FIXTURE/guide-events" ;;
  compose*" run --rm --no-deps server pnpm --filter @ci-agent/server exec prisma migrate deploy")
    echo migrate >> "$NIGHTLY_FIXTURE/guide-events" ;;
  compose*"check-control.ts --discover-atespace")
    if [[ -f "$NIGHTLY_FIXTURE/discovery-interruption" ]]; then rm "$NIGHTLY_FIXTURE/discovery-interruption"; exit 1; fi
    if [[ -n ${deny_discovery:-} ]]; then exit 1; fi
    if [[ -z ${no_listing:-} ]]; then echo demo; fi ;;
  compose*"check-control.ts"*"--guide")
    if [[ -f "$NIGHTLY_FIXTURE/deny-once" ]]; then
      rm "$NIGHTLY_FIXTURE/deny-once"
      echo 'Substrate GetActor failed (PERMISSION_DENIED).' >&2
      exit 1
    fi
    [[ -z ${deny_control:-} ]] ;;
  compose*"check-control.ts"*)
    if [[ -n ${track_probe:-} ]]; then echo probe >> "$NIGHTLY_FIXTURE/guide-events"; fi
    [[ -z ${deny_control:-} ]] ;;
  compose*"check-egress.ts --targets")
    echo "Server -> Control  gateway.example.invalid:443 (TLS gRPC)"
    if [[ -n ${change_settings:-} ]]; then echo "# changed" >> .env; fi ;;
  compose*"check-egress.ts --routes") echo 'Configured Codex routes for new tasks.' ;;
  compose*"check-egress.ts --callback") echo 'Anonymous callback rejected (HTTP 401).' ;;
  compose*"exec -T server curl "*"/healthz") [[ -z ${deny_server:-} ]]; echo "${server_health:-200}" ;;
  compose*"port web 80") echo 127.0.0.1:8080 ;;
  *) exit 2 ;;
esac
EOF
chmod +x docker curl date
export day=20270101
seed=$(printf '%064d' 0)
sed -E 's/^(GITLAB_.*|POSTGRES_PASSWORD)=$/&fixture/;s|^DATABASE_URL=$|&postgresql://ci_agent:fixture@postgres:5432/ci_agent|; /^CODING_AGENT_ADDONS=/d' deploy/.env.example > deploy/.env
for name in server web postgres runner; do
  sed -i "s|^${name^^}_IMAGE=.*|${name^^}_IMAGE=ghcr.io/linghaosu/dev-agent-$name@sha256:$seed|" deploy/.env
done
docker_addon=registry.example.invalid/ink@sha256:$(printf '%064d' 1)
substrate_addon=registry.example.invalid/ink-review@sha256:$(printf '%064d' 2)
printf "CODING_AGENT_ADDONS='[{\"id\":\"addon-ink\",\"displayName\":\"Ink\",\"login\":[\"apikey\"],\"image\":\"%s\",\"substrateAnthropicImage\":\"%s\"}]'\n" \
  "$docker_addon" "$substrate_addon" >> deploy/.env
cp deploy/.env initial
# Reuse a synthetic host layout for same-host upgrades and receiver checks.
cp deploy/docker-compose.yml original-compose
sed -i "s|/opt/fe-agent|$PWD/receiver-data|g" deploy/docker-compose.yml
"$docker_bin" compose --project-name dev-agent --env-file deploy/.env -f deploy/docker-compose.yml config --format json |
  jq '{mounts:[.services.server.volumes[] | {Source:.source,Destination:.target,Type:.type}],redis:.services.redis.image}' > receiver-layout
mkdir -p receiver-data
while read -r source; do mkdir -p "$source"; done < <(jq -r --arg root "$PWD/receiver-data/" '.mounts[].Source | select(startswith($root))' receiver-layout)
publish() {
  local commit=$(printf '%040d' "$day") pin=$(printf '%064d' "$day")
  jq -n --arg tag "v0.0.0-nightly.$day" --arg commit "$commit" --arg pin "$pin" '
    {version:1, repository:"linghaoSu/dev-agent", tag:$tag, commit:$commit,
      images: (["server","web","postgres","runner"] | map({key:.,value:("ghcr.io/linghaosu/dev-agent-" + . + "@sha256:" + $pin)}) | from_entries)}
  ' > manifest
  jq --arg digest "sha256:$(sha256sum < manifest | cut -d" " -f1)" '
    [{id:7,url:"https://api.github.com/repos/linghaoSu/dev-agent/releases/7",tag_name:.tag,
      prerelease:true,draft:false,published_at:"2027-01-01T04:00:00Z",
      assets:[{name:"deployment-manifest.json",state:"uploaded",digest:$digest}]}]
  ' manifest > releases
  jq --arg image "$substrate_addon" '{tag,commit,workers:{"worker-a":[$image],"worker-b":[$image]}}' manifest > deploy/.substrate-prewarm.json
}
run() { bash deploy/release.sh nightly > log 2>&1 || { cat log >&2; return 1; }; }
reject() { if run; then echo 'Unexpected rollout'; exit 1; fi; grep -Fq "$1" log; }
echo '[]' > releases
run
grep -F 'No published' log
http=403 reject 'access denied'
http=404 reject 'unknown (HTTP 404)'
echo '{}' > releases
reject 'Invalid release list'
publish
echo ' ' >> manifest
reject 'digest mismatch'
publish
if bash deploy/release.sh nightly --expect-manifest "sha256:$seed" > log 2>&1; then exit 1; fi
grep -Fq 'Published nightly differs from the verified candidate' log
cmp initial deploy/.env
test ! -e events
for image in "$(jq -r .images.runner manifest)" "$docker_addon"; do
  missing=$image reject 'No rollout or migration'
  cmp initial deploy/.env
  test ! -e events
  test ! -e deploy/.nightly/pending
done
: > pulled
interrupt_pull=$docker_addon reject 'No rollout or migration'
grep -Fxq "$docker_addon" interrupted
cmp initial deploy/.env
test ! -e events
test ! -e deploy/.nightly/pending
: > pulled
rm deploy/.substrate-prewarm.json
reject 'Require deploy/.substrate-prewarm.json'
diff -u <({ jq -r '.images[]' manifest; echo "$docker_addon"; } | sort) <(sort pulled)
jq --arg image "$substrate_addon" '{tag,commit,workers:{"worker-a":[$image],"worker-b":[]}}' manifest > deploy/.substrate-prewarm.json
reject 'Require deploy/.substrate-prewarm.json'
publish
receipt_changed=1 reject 'prewarm receipt changed'
test "$(wc -l < pulled)" == 5

# Identical Docker pins pull once. Swapping two cluster roles must fail even with the same digests.
gemini=registry.example.invalid/agy-review@sha256:$(printf '%064d' 3)
jq -n --arg docker "$docker_addon" --arg ink "$substrate_addon" --arg agy "$gemini" '
  {CODING_AGENT_ADDONS: ([{id:"addon-ink",image:$docker,substrateAnthropicImage:$ink},
     {id:"addon-agy",image:$docker,substrateGeminiImage:$agy}]|tojson)}' > plan
jq --arg ink "$substrate_addon" --arg agy "$gemini" '
  {tag,commit,workers:{"worker-a":[{addon:"addon-agy",role:"substrateGeminiImage",image:$agy},
    {addon:"addon-ink",role:"substrateAnthropicImage",image:$ink}]}}' manifest > good
prepare_roles() { (cd deploy && bash pull-release.sh ../manifest ../plan); }
jq '.workers["worker-a"] |= (.[0].image as $first | .[0].image = .[1].image | .[1].image = $first)' good > deploy/.substrate-prewarm.json
if prepare_roles; then exit 1; fi
jq '.workers["worker-a"] |= map(.image)' good > deploy/.substrate-prewarm.json
if prepare_roles; then exit 1; fi
cp good deploy/.substrate-prewarm.json
prepare_roles
terminal=registry.example.invalid/agy-terminal@sha256:$(printf '%064d' 4)
jq --arg image "$terminal" '.CODING_AGENT_ADDONS |= (fromjson |
  .[1] += {operations:["review"],substrateGeminiSession:{projectId:17,projectPath:"demo/sample",image:$image}} | tojson)' plan > next
mv next plan
if prepare_roles; then exit 1; fi
jq --arg image "$terminal" '.workers["worker-a"] += [{addon:"addon-agy",role:"substrateGeminiSession",image:$image,
  labels:{"io.dev-agent.agy-session":"v1","io.dev-agent.agy-cli.version":"1.6.4"}}]' good > good-terminal
jq '.workers["worker-a"][2].labels["io.dev-agent.agy-cli.version"]="0.0.0"' good-terminal > deploy/.substrate-prewarm.json
if prepare_roles; then exit 1; fi
cp good-terminal deploy/.substrate-prewarm.json
prepare_roles
cp plan terminal-plan
jq '.CODING_AGENT_ADDONS |= (fromjson | .[1].operations=["session"] | tojson)' plan > next
mv next plan
if prepare_roles; then exit 1; fi
test "$(wc -l < pulled)" == 5
test ! -e events
cmp initial deploy/.env

# A withdrawn pilot can still own a pinned run. Both native roles are required
# on each worker, while the two pilots share one additional Docker reference.
candidate=registry.example.invalid/pilot@sha256:$(printf '%064d' 5)
candidate_ink=registry.example.invalid/ink-next@sha256:$(printf '%064d' 6)
candidate_agy=registry.example.invalid/agy-next@sha256:$(printf '%064d' 7)
jq --arg docker "$candidate" --arg ink "$candidate_ink" --arg agy "$candidate_agy" '
  .CODING_AGENT_ADDONS |= (fromjson |
    {projectId:17, projectPath:"demo/sample", image:$docker, commit:("a"*40), enabled:true} as $pilot |
    .[0] += {displayName:"Ink", serviceId:"ink", login:["apikey"],
      pilot:($pilot + {substrateAnthropicImage:$ink, approval:("b"*64)})} |
    .[1] += {displayName:"private-fixture", serviceId:"gemini", login:["apikey"],
      pilot:($pilot + {substrateGeminiImage:$agy, approval:("c"*64)})} | tojson)
' terminal-plan > approved
jq --arg ink "$candidate_ink" --arg agy "$candidate_agy" '
  .workers["worker-a"] += [
    {addon:"addon-ink",role:"pilot.substrateAnthropicImage",image:$ink},
    {addon:"addon-agy",role:"pilot.substrateGeminiImage",image:$agy}] |
  .workers["worker-b"] = .workers["worker-a"]' good-terminal > good-pilot
cp good-pilot deploy/.substrate-prewarm.json
jq '.CODING_AGENT_ADDONS |= (fromjson | .[1].pilot.approval=("d"*64) | tojson)' approved > plan
if prepare_roles > log 2>&1; then exit 1; fi
grep -Fq 'Server could not verify' log
if grep -Fq private-fixture log; then exit 1; fi
jq '.CODING_AGENT_ADDONS |= (fromjson | .[1].pilot.image = .[1].substrateGeminiSession.image | tojson)' approved > plan
if prepare_roles > log 2>&1; then exit 1; fi
grep -Fq 'Invalid release or add-on' log
test "$(wc -l < pulled)" == 5
sed '/^CODING_AGENT_ADDONS=/d' initial > deploy/.env
printf "CODING_AGENT_ADDONS='%s'\n" "$(jq -r '.CODING_AGENT_ADDONS' approved)" >> deploy/.env
cp deploy/.env pilot-before
missing=$candidate reject 'No rollout or migration'
if grep -Fq private-fixture log; then exit 1; fi
jq '.workers["worker-b"] |= .[:-1]' good-pilot > deploy/.substrate-prewarm.json
reject 'Require deploy/.substrate-prewarm.json'
cmp pilot-before deploy/.env
test ! -e events
test ! -e deploy/.nightly/pending
cp initial deploy/.env
jq '.CODING_AGENT_ADDONS |= (fromjson | map(.pilot.enabled = false) | tojson)' approved > plan
jq '.workers["worker-a"][4].role = "substrateGeminiImage"' good-pilot > deploy/.substrate-prewarm.json
if prepare_roles; then exit 1; fi
cp good-pilot deploy/.substrate-prewarm.json
prepare_roles
cp approved plan
prepare_roles
# A Docker-only change to each pilot needs no duplicate native receipt.
jq '.CODING_AGENT_ADDONS |= (fromjson |
  .[0].pilot.substrateAnthropicImage = .[0].substrateAnthropicImage |
  .[1].pilot.substrateGeminiImage = .[1].substrateGeminiImage | tojson)' approved > plan
cp plan approved
cp good-terminal deploy/.substrate-prewarm.json
prepare_roles
diff -u <({ jq -r '.images[]' manifest; echo "$docker_addon"; echo "$candidate"; } | sort) <(sort pulled)
publish
db_running=1 db_counts='2|1|0|1' reject '2 pending/running tasks, 1 open sessions, 0 pending hover backfills, 1 unfinished migrations'
test ! -e events
test ! -e deploy/.nightly/pending
cmp initial deploy/.env
for day in 20270101 20270102 20270103; do
  publish
  : > pulled
  run
  grep -Fx "v0.0.0-nightly.$day" deploy/.nightly/current
  grep -Fx "RUNNER_IMAGE=$(jq -r .images.runner manifest)" deploy/.env
  if bash deploy/release.sh nightly --expect-manifest "sha256:$seed" > log 2>&1; then exit 1; fi
  grep -Fq 'Running nightly differs from the verified candidate' log
  bash deploy/release.sh nightly --expect-manifest "$(jq -r '.[0].assets[0].digest' releases)" | grep -Fq 'Already deployed'
  run
  grep -F 'Already deployed' log
  diff -u <({ jq -r '.images[]' manifest; echo "$docker_addon"; } | sort) <(sort pulled)
done
test "$(grep -c '^migrate$' events)" == 3
day=20270104
publish
health=503 reject 'Web returned HTTP 503'
reject 'interrupted rollout'
test "$(grep -c '^migrate$' events)" == 4

# Reuse the isolated host and manifest for both interactive paths.
cat > git <<'EOF'
#!/usr/bin/env bash
[[ "$*" == "rev-parse HEAD" ]] || exit 1
jq -er .commit "$NIGHTLY_FIXTURE/manifest"
EOF
chmod +x git
guide() { printf '%s\n' "$@" | bash deploy/release.sh guide "v0.0.0-nightly.$day" > guide.log 2>&1; }
if guide docker check up; then exit 1; fi
grep -Fq 'interrupted rollout' guide.log
mv deploy/.nightly/pending archived
mv deploy/.env previous
if guide docker "$PWD/previous" check up; then exit 1; fi
grep -Fq 'custom runner images' guide.log
test ! -e deploy/.env
sed -i '/^CODING_AGENT_ADDONS=/d' previous
printf "\nTASK_QUEUE_CONCURRENCY=3\nCUSTOM_OPTION='private-fixture'\n" >> previous
cp previous deploy/old.env
if guide docker "$PWD/deploy/old.env" check up; then exit 1; fi
grep -Fq 'separate directory' guide.log
cmp previous deploy/old.env
test ! -e deploy/.env
cp previous original
cp previous relative
echo 'CREDENTIALS_ROOT_HOST=./private' >> relative
if guide docker "$PWD/relative" check up; then exit 1; fi
grep -Fq 'relative mounts' guide.log
test ! -e deploy/.env
sed '/^GITLAB_USER_TOKEN_ENCRYPTION_KEY=/d' previous > damaged
if guide docker "$PWD/damaged" check up; then exit 1; fi
grep -Fq 'Restore the original database and secret settings' guide.log
test ! -e deploy/.env

if bash deploy/release.sh upgrade "v0.0.0-nightly.$day" "$PWD/private-fixture-missing" > upgrade.log 2>&1; then exit 1; fi
grep -Fq 'previous settings file exists and is readable' upgrade.log
if grep -Fq 'private-fixture' upgrade.log; then exit 1; fi
cp previous invalid
printf "\nBROKEN='private-fixture\n" >> invalid
if bash deploy/release.sh upgrade "v0.0.0-nightly.$day" "$PWD/invalid" > upgrade.log 2>&1; then exit 1; fi
grep -Fq 'check deploy/.env syntax' upgrade.log
if grep -Fq 'private-fixture' upgrade.log; then exit 1; fi
test ! -e deploy/.env

# Simulate editing the upgrade copy while the guide waits for confirmation.
sed '/^GITLAB_OAUTH_CLIENT_SECRET=/d' previous > incomplete
cp incomplete untouched
# An incompatible installation must not collect new inputs or write beside the old settings.
mkdir -p prior/deploy/.nightly
cp incomplete prior/deploy/.env
touch prior/deploy/.nightly/pending
if bash deploy/release.sh upgrade "v0.0.0-nightly.$day" "$PWD/prior/deploy/.env" > guide.log 2>&1; then exit 1; fi
grep -Fq 'interrupted rollout in the previous checkout' guide.log
cmp prior/deploy/.env untouched
test ! -e deploy/.env
rm prior/deploy/.nightly/pending
mkdir -p prior/next/deploy
cp deploy/release.sh prior/next/deploy/
if bash prior/next/deploy/release.sh upgrade "v0.0.0-nightly.$day" "$PWD/prior/deploy/.env" > guide.log 2>&1; then exit 1; fi
grep -Fq 'separate directory' guide.log
test ! -e prior/next/deploy/.env
cmp prior/deploy/.env untouched
printf '\nCREDENTIALS_ROOT_HOST=./private\n' >> prior/deploy/.env
cp prior/deploy/.env before-layout
if guide docker "$PWD/prior/deploy/.env" ''; then exit 1; fi
grep -Fq 'relative mounts' guide.log
if grep -Eq 'GITLAB_OAUTH_CLIENT_SECRET|private editor|private-fixture' guide.log; then exit 1; fi
cmp prior/deploy/.env before-layout
test ! -e deploy/.env
mkfifo answers
GITLAB_OAUTH_CLIENT_SECRET=unrelated bash deploy/release.sh guide "v0.0.0-nightly.$day" < answers > guide.log 2>&1 &
guide_pid=$!
exec 7>answers
printf 'docker\n%s\n' "$PWD/incomplete" >&7
for attempt in {1..100}; do
  if grep -Fq 'Type check' guide.log; then break; fi
  sleep 0.1
done
grep -Fxq 'GITLAB_OAUTH_CLIENT_SECRET' guide.log
if grep -Eq 'GITLAB_OAUTH_CLIENT_ID|GITLAB_FE_PR_TOKEN|private-fixture|unrelated' guide.log; then exit 1; fi
staged=(deploy/.release.*/upgrade.env)
test "${#staged[@]}" = 1
test "$(stat -c %a "${staged[0]}")" = 600
echo 'GITLAB_OAUTH_CLIENT_SECRET=private-fixture' >> "${staged[0]}"
printf 'check\n\n' >&7
exec 7>&-
wait "$guide_pid"
cmp incomplete untouched
test "$(grep -c 'Upgrade preview: previous settings file' guide.log)" = 1
grep -Fq 'File comparison outside the four pins: changed.' guide.log
grep -Eq 'unknown -> [1-9][0-9]*\. Verify prior mounts manually' guide.log
grep -Fq 'Service rollback:' guide.log
grep -Fq 'Switching images does not undo migrations.' guide.log
grep -Fxq 'GITLAB_OAUTH_CLIENT_SECRET=private-fixture' deploy/.env
grep -Fxq 'TASK_QUEUE_CONCURRENCY=3' deploy/.env
grep -Fxq "CUSTOM_OPTION='private-fixture'" deploy/.env
if grep -Fq 'private-fixture' guide.log; then exit 1; fi
test ! -e "${staged[0]}"
test ! -e guide-events
rm deploy/.env
guide docker "$PWD/previous" check ''
cmp previous original
grep -Fq 'No Server container to compare' guide.log
if grep -Eq 'GITLAB_OAUTH_|GITLAB_FE_PR_TOKEN|private-fixture' guide.log; then exit 1; fi
grep -Fx "SERVER_IMAGE=$(jq -r .images.server manifest)" deploy/.env
rm deploy/.env
# A removed Server cannot supply the old mount metadata. Never let a one-off
# container recreate an absent credential or workspace bind as an empty directory.
cp previous disconnected
mkdir -m 700 saved-connection
echo 'COMPOSE_FILE=docker-compose.yml:examples/substrate-external.compose.yml' >> disconnected
echo "SUBSTRATE_CONFIG_DIR=$PWD/saved-connection" >> disconnected
echo "CREDENTIALS_ROOT_HOST=$PWD/private-fixture" >> disconnected
cp disconnected saved-disconnected
if track_probe=1 bash deploy/release.sh upgrade "v0.0.0-nightly.$day" "$PWD/disconnected" > guide.log 2>&1; then exit 1; fi
grep -Fq 'Missing credential or workspace directory' guide.log
if grep -Fq 'private-fixture' guide.log; then exit 1; fi
cmp disconnected saved-disconnected
test ! -e private-fixture
test ! -e deploy/.env
rmdir receiver-data/workspaces
if guide docker "$PWD/previous" check up; then exit 1; fi
grep -Fq 'Missing credential or workspace directory' guide.log
cmp previous original
test ! -e deploy/.env
test ! -e guide-events
# Leave the directory missing for a real first-install path.
if manifest_error=404 guide 1 new ''; then exit 1; fi
grep -Fq 'Copy the tag from a published release' guide.log
if manifest_error=000 guide 1 new ''; then exit 1; fi
grep -Fq 'Check DNS, the proxy and TLS trust' guide.log
if manifest_error=403 guide 1 new ''; then exit 1; fi
grep -Fq 'Restore anonymous access' guide.log
test ! -e deploy/.env
guide 1 new ''
test "$(stat -c %a deploy/.env)" = 600
if guide docker check up; then exit 1; fi
sed -Ei 's/^(GITLAB_[A-Z_]+)=$/&private-fixture/' deploy/.env
cp deploy/.env configured
echo "CREDENTIALS_ROOT_HOST=$PWD/private-fixture" >> deploy/.env
"$docker_bin" compose --project-name dev-agent --env-file deploy/.env -f deploy/docker-compose.yml config --format json |
  jq '[.services.server.volumes[] | {Source:.source,Destination:.target,Type:.type}]' > live-mounts
if live_server=1 guide docker check up; then exit 1; fi
grep -Fq 'Missing credential or workspace directory' guide.log
if grep -Fq 'private-fixture' guide.log; then exit 1; fi
cp configured deploy/.env
if live_server=1 guide docker check up; then exit 1; fi
grep -Fq 'mounts changed' guide.log
test ! -e guide-events
echo 'CREDENTIALS_ROOT_HOST=./private' >> deploy/.env
if guide docker check up; then exit 1; fi
grep -Fq 'relative mounts' guide.log
cp configured deploy/.env
sed -i 's|^SERVER_IMAGE=.*|SERVER_IMAGE=fixture:custom|' deploy/.env
if guide docker check up; then exit 1; fi
grep -Fq 'manual upgrade path' guide.log
cp configured deploy/.env
guide docker check
grep -Fq 'Compose preflight passed' guide.log
grep -Fq 'Skip initialization' guide.log
grep -Fq 'No existing Compose database volume' guide.log
grep -Fq 'redis:7-alpine' guide.log
grep -Fq 'prisma migrate deploy' guide.log
while read -r image; do grep -Fq "$image" guide.log; done < <(jq -r '.images[]' manifest)
existing_volume=empty guide docker check ''
grep -Fq 'Empty Compose database volume' guide.log
if existing_volume=empty stopped_postgres=1 guide docker check up; then exit 1; fi
grep -Fq 'Start the existing PostgreSQL service' guide.log
if existing_volume=1 guide docker check up; then exit 1; fi
grep -Fq 'Start the existing PostgreSQL service' guide.log
if db_running=1 db_error=1 guide docker check up; then exit 1; fi
grep -Fq 'Cannot verify the Compose database' guide.log
if grep -Fq 'private-fixture' guide.log; then exit 1; fi
db_running=1 db_schema='0|0|0|0|0' guide docker check ''
grep -Fq 'Fresh database' guide.log
db_running=1 db_schema='1|1|1|1|0' guide docker check ''
if grep -Fq 'unreleased Substrate runs' guide.log; then exit 1; fi
db_running=1 unreleased=2 guide docker check ''
grep -Fq '2 unreleased Substrate runs. Keep the original Control address and Atespace' guide.log
if db_running=1 db_counts='0|1|0|0' guide docker check up; then exit 1; fi
grep -Fq 'close open sessions' guide.log
if db_running=1 db_counts='0|0|0|1' bash deploy/release.sh check "v0.0.0-nightly.$day" > guide.log 2>&1; then exit 1; fi
grep -Fq 'reconcile failed migrations' guide.log
cmp configured deploy/.env
test ! -e guide-events

# A staged replacement checks the installed stack without pulling or migrating.
mkdir receiver-data/workspaces
jq .mounts receiver-layout > live-mounts
jq -er .redis receiver-layout >> pulled
cp pulled prepared-images
cp events before-receiver

# Use the same Server mount metadata as the receiver. Staging must not change the running stack.
mv deploy/.env pre-inspection
sed -E "s/@sha256:[0-9a-f]{64}/@sha256:$seed/" previous > private-fixture-old
cp private-fixture-old saved-old
live_server=1 db_running=1 bash deploy/release.sh upgrade "v0.0.0-nightly.$day" "$PWD/private-fixture-old" > upgrade.log 2>&1
target=$(jq -er '.images.server | split("@")[1]' manifest)
test "$(grep -Ec "^  (SERVER|WEB|RUNNER|POSTGRES) sha256:$seed -> $target$" upgrade.log)" = 4
grep -Fq 'File comparison outside the four pins: unchanged.' upgrade.log
grep -Eq '^  ([1-9][0-9]*) -> \1, added=0\.$' upgrade.log
grep -Fq 'Required recovery point before switching:' upgrade.log
grep -Fq 'Record its time and SHA-256.' upgrade.log
grep -Fq 'Database rollback requires restoring the pre-upgrade backup in isolation.' upgrade.log
if grep -Eq 'private-fixture|receiver-data|CUSTOM_OPTION|ghcr[.]io' upgrade.log || grep -Fq "$PWD" upgrade.log; then exit 1; fi
cmp private-fixture-old saved-old
cmp events before-receiver
test ! -e guide-events
mv pre-inspection deploy/.env

receiver() {
  live_server=1 db_running=1 bash deploy/release.sh "$1" "v0.0.0-nightly.$day" --receiver > receiver.log 2>&1
}
receiver_next() {
  test "$(grep -c '^NEXT ' receiver.log)" = 1
  grep -Fq "NEXT [$1]" receiver.log
  grep -Fxq "Recheck: bash deploy/release.sh check v0.0.0-nightly.$day --receiver" receiver.log
}
receiver check
grep -Fq 'Running server image reference differs' receiver.log
grep -Fq 'MATCH [deployment operator] web' receiver.log
grep -Fq 'verify fresh Docker and Substrate reviews using isolated receiver data' receiver.log
test "$(wc -l < receiver-checks)" == 1
if grep -Fq private-fixture receiver.log; then exit 1; fi
if missing=$(jq -r .images.runner manifest) receiver up; then exit 1; fi
grep -Fq 'MISSING [release operator]' receiver.log
receiver_next 'release operator'
if deny_network=1 receiver up; then exit 1; fi
grep -Fq 'MISSING [network operator]' receiver.log
receiver_next 'network operator'
if receiver_exit=21 receiver check; then exit 1; fi
receiver_next 'deployment operator'
if receiver_exit=22 receiver up; then exit 1; fi
receiver_next 'cluster operator'
grep -Fq 'scoped GetActor access' receiver.log
if receiver_exit=23 receiver up; then exit 1; fi
receiver_next 'network operator'
grep -Fq 'Server route' receiver.log
if deny_receiver=1 receiver up; then exit 1; fi
if grep -Fq private-fixture receiver.log; then exit 1; fi
if unreleased=1 deny_network=1 receiver up; then exit 1; fi
grep -Fq 'Keep the original Control address and Atespace' receiver.log
receiver_next 'database operator'
if db_counts='0|0|0|1' receiver up; then exit 1; fi
grep -Fq 'reconcile failed migrations' receiver.log
cmp prepared-images pulled
cmp before-receiver events
cmp configured deploy/.env
receiver up
diff -u <(cat before-receiver; printf 'up\nmigrate\nup\n') events
cmp prepared-images pulled
mv original-compose deploy/docker-compose.yml

if db_running=1 new_work=1 guide docker check up; then exit 1; fi
grep -Fq '1 pending/running tasks' guide.log
diff -u <(echo pull) guide-events
rm guide-events
guide docker check up
diff -u <(printf '%s\n' pull up migrate up) guide-events
grep -Fq 'Server healthy. Web HTTP 200.' guide.log
if deny_server=1 guide docker check up; then exit 1; fi
if grep -Fq 'Server healthy' guide.log; then exit 1; fi
if server_health=302 guide docker check up; then exit 1; fi
grep -Fq 'Server returned HTTP 302' guide.log
if health=503 guide docker check up; then exit 1; fi
grep -Fq 'Web returned HTTP 503' guide.log
rm guide-events
mkdir -m 700 credentials
echo fixture-token > credentials/token
cp credentials/token original-token
connection=(2 check 'gateway.example.invalid:443 control.example.invalid' "$PWD/credentials")
# An interruption can leave a saved connection without the Compose overlay.
echo '{"example":"private-fixture"}' > credentials/config.json
cp credentials/config.json saved-config
if guide "${connection[@]}" connect up; then exit 1; fi
grep -Fq 'finish the manual connection' guide.log
if grep -Fq 'private-fixture' guide.log; then exit 1; fi
cmp saved-config credentials/config.json
cmp configured deploy/.env
rm credentials/config.json
echo "SUBSTRATE_CONFIG_DIR=$PWD/credentials" >> deploy/.env
if guide 2 check up; then exit 1; fi
grep -Fq 'no external Compose override' guide.log
cp configured deploy/.env
echo 'COMPOSE_FILE=docker-compose.yml:examples/substrate-external.compose.yml' >> deploy/.env
if guide 2 check up; then exit 1; fi
grep -Fq 'Restore the original SUBSTRATE_CONFIG_DIR' guide.log
cp configured deploy/.env
if deny_discovery=1 guide 2 check control.example.invalid:443 "$PWD/credentials" connect up; then exit 1; fi
grep -Fq 'approved certificate DNS name after host:port' guide.log
if grep -Eq 'Verified TLS|fixture-token' guide.log; then exit 1; fi
test ! -e credentials/config.json
cmp configured deploy/.env
guide 2 check control.example.invalid:443 "$PWD/absent" edit control.example.invalid:443 "$PWD/credentials" connect ''
grep -Fq 'existing absolute private credential directory' guide.log
grep -Fq 'Verified TLS for control.example.invalid' guide.log
jq -e '.authority == "control.example.invalid" and .atespace == "demo"' credentials/config.json >/dev/null
rm credentials/config.json
cp configured deploy/.env
guide 2 check 192.0.2.1:443 "$PWD/credentials" control.example.invalid ''
grep -Fq 'No certificate DNS name follows from an IP' guide.log
grep -Fq 'Verified TLS for control.example.invalid' guide.log
test ! -e credentials/config.json
guide "${connection[@]}" ''
grep -Fq 'Control returned one Atespace (demo)' guide.log
if no_listing=1 deny_control=1 guide "${connection[@]}" demo connect up; then exit 1; fi
grep -Fq 'No unique Atespace' guide.log
cmp configured deploy/.env
test ! -e credentials/config.json
touch discovery-interruption deny-once
no_listing=1 guide "${connection[@]}" retry demo connect retry connect ''
grep -Fq 'Control discovery failed' guide.log
grep -Fq 'PERMISSION_DENIED' guide.log
grep -Fq 'SUBSTRATE_CONFIG_DIR -> /run/secrets/substrate' guide.log
if grep -Fq "$PWD/credentials" guide.log; then exit 1; fi
cmp original-token credentials/token
test "$(grep -c '^SUBSTRATE_CONFIG_DIR=' deploy/.env)" = 1
test -z "$(find credentials -name '.config.*' -print -quit)"
jq -e '.atespace == "demo" and .authority == "control.example.invalid" and .tokenFile' credentials/config.json >/dev/null
grep -Fq 'Server -> Control' guide.log
grep -Fq '/internal/substrate/' guide.log
grep -Fq 'targets --callback checks Server -> Web ingress only' guide.log
grep -Fq 'Actor -> cluster gateway -> Web ingress' guide.log
grep -Fq -- '--receiver requires this probe' guide.log
bash deploy/release.sh targets --routes | grep -Fq 'Configured Codex routes'
bash deploy/release.sh targets --callback | grep -Fq 'Anonymous callback rejected'
cp deploy/.env before-recheck
cp credentials/config.json saved-config
touch deny-once
guide substrate check retry ''
grep -Fq 'recheck the saved connection' guide.log
grep -Fq 'Compose preflight passed' guide.log
cmp before-recheck deploy/.env
cmp saved-config credentials/config.json
cmp original-token credentials/token
if db_running=1 db_counts='0|1|0|0' guide substrate check up; then exit 1; fi
grep -Fq 'close open sessions' guide.log
db_running=1 unreleased=2 guide substrate check ''
grep -Fq '2 unreleased Substrate runs. Keep the original Control address and Atespace' guide.log
if guide docker check up; then exit 1; fi
if change_settings=1 guide substrate check up; then exit 1; fi
grep -Fq 'deploy/.env changed' guide.log
test ! -e guide-events
cp deploy/.env connected
guide substrate check up
cmp connected deploy/.env
diff -u <(printf '%s\n' pull up migrate up) guide-events
grep -Fq 'signed callback' guide.log
if grep -Eq 'fixture-token|private-fixture' guide.log; then exit 1; fi
