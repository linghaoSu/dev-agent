#!/usr/bin/env bash
# Keep real Compose interpolation and release verification. Replace only the network, clock and deployment host.
set -euo pipefail
export NIGHTLY_FIXTURE=$(mktemp -d)
trap 'rm -rf -- "$NIGHTLY_FIXTURE"' EXIT
export docker_bin=$(command -v docker)
mkdir "$NIGHTLY_FIXTURE/scripts"
cp -R deploy "$NIGHTLY_FIXTURE/"
cp scripts/github-release-manifest.sh "$NIGHTLY_FIXTURE/scripts/"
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
  compose*"config --format json") exec "$docker_bin" "$@" ;;
  "pull "*)
    echo "${!#}" >> "$NIGHTLY_FIXTURE/pulled"
    [[ ${!#} != "${missing:-}" ]] ;;
  "image inspect "*) echo linux/amd64 ;;
  compose*"pull redis") ;;
  compose*"up "*"--pull never"*) echo up >> "$NIGHTLY_FIXTURE/events" ;;
  compose*"run "*"--pull never"*"prisma migrate deploy") echo migrate >> "$NIGHTLY_FIXTURE/events" ;;
  compose*"exec -T server curl "*) ;;
  compose*"port web 80") echo 127.0.0.1:8080 ;;
  *) exit 2 ;;
esac
EOF
chmod +x docker curl date
export day=20270101
seed=$(printf '%064d' 0)
sed -E 's/^(GITLAB_.*|POSTGRES_PASSWORD|DATABASE_URL)=$/&fixture/; /^CODING_AGENT_ADDONS=/d' deploy/.env.example > deploy/.env
for name in server web postgres runner; do
  sed -i "s|^${name^^}_IMAGE=.*|${name^^}_IMAGE=ghcr.io/linghaosu/dev-agent-$name@sha256:$seed|" deploy/.env
done
docker_addon=registry.example.invalid/ink@sha256:$(printf '%064d' 1)
substrate_addon=registry.example.invalid/ink-review@sha256:$(printf '%064d' 2)
printf "CODING_AGENT_ADDONS='[{\"id\":\"addon-ink\",\"displayName\":\"Ink\",\"login\":[\"apikey\"],\"image\":\"%s\",\"substrateAnthropicImage\":\"%s\"}]'\n" \
  "$docker_addon" "$substrate_addon" >> deploy/.env
cp deploy/.env initial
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
for image in "$(jq -r .images.runner manifest)" "$docker_addon"; do
  missing=$image reject 'No rollout or migration'
  cmp initial deploy/.env
  test ! -e events
  test ! -e deploy/.nightly/pending
done
rm deploy/.substrate-prewarm.json
reject 'Require deploy/.substrate-prewarm.json'
jq --arg image "$substrate_addon" '{tag,commit,workers:{"worker-a":[$image],"worker-b":[]}}' manifest > deploy/.substrate-prewarm.json
reject 'Require deploy/.substrate-prewarm.json'
test ! -e events
cmp initial deploy/.env
for day in 20270101 20270102 20270103; do
  publish
  : > pulled
  run
  grep -Fx "v0.0.0-nightly.$day" deploy/.nightly/current
  grep -Fx "RUNNER_IMAGE=$(jq -r .images.runner manifest)" deploy/.env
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
