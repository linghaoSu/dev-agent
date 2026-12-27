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
  compose*"config --format json"|compose*"config --no-path-resolution --format json") exec "$docker_bin" "$@" ;;
  "pull "*)
    echo "${!#}" >> "$NIGHTLY_FIXTURE/pulled"
    [[ ${!#} != "${missing:-}" ]] ;;
  "image inspect "*) echo linux/amd64 ;;
  compose*"pull redis") ;;
  compose*"up "*"--pull never"*) echo up >> "$NIGHTLY_FIXTURE/events" ;;
  compose*"run "*"--pull never"*"prisma migrate deploy") echo migrate >> "$NIGHTLY_FIXTURE/events" ;;
  compose*" pull") echo pull >> "$NIGHTLY_FIXTURE/guide-events" ;;
  compose*" up -d --wait postgres redis"|compose*" up -d --wait") echo up >> "$NIGHTLY_FIXTURE/guide-events" ;;
  compose*" run --rm --no-deps server pnpm --filter @ci-agent/server exec prisma migrate deploy")
    echo migrate >> "$NIGHTLY_FIXTURE/guide-events" ;;
  compose*"check-control.ts --discover-atespace") if [[ -z ${no_listing:-} ]]; then echo demo; fi ;;
  compose*"check-control.ts"*) [[ -z ${deny_control:-} ]] ;;
  compose*"check-egress.ts --targets")
    echo "Server -> Control  gateway.example.invalid:443 (TLS gRPC)"
    if [[ -n ${change_settings:-} ]]; then echo "# changed" >> .env; fi ;;
  compose*"exec -T server curl "*) [[ -z ${deny_server:-} ]] ;;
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
cp previous original
cp previous relative
echo 'CREDENTIALS_ROOT_HOST=./private' >> relative
if guide docker "$PWD/relative" check up; then exit 1; fi
grep -Fq 'relative mounts' guide.log
test ! -e deploy/.env
guide docker "$PWD/previous" check ''
cmp previous original
grep -Fx "SERVER_IMAGE=$(jq -r .images.server manifest)" deploy/.env
rm deploy/.env
guide 1 new ''
test "$(stat -c %a deploy/.env)" = 600
if guide docker check up; then exit 1; fi
sed -Ei 's/^(GITLAB_[A-Z_]+)=$/&private-fixture/' deploy/.env
cp deploy/.env configured
guide docker check
grep -Fq 'Compose preflight passed' guide.log
cmp configured deploy/.env
test ! -e guide-events
guide docker check up
diff -u <(printf '%s\n' pull up migrate up) guide-events
grep -Fq 'Server healthy. Web HTTP 200.' guide.log
if deny_server=1 guide docker check up; then exit 1; fi
if grep -Fq 'Server healthy' guide.log; then exit 1; fi
if health=503 guide docker check up; then exit 1; fi
grep -Fq 'Web returned HTTP 503' guide.log
rm guide-events
mkdir -m 700 credentials
echo fixture-token > credentials/token
connection=(2 check gateway.example.invalid:443 "$PWD/credentials" control.example.invalid)
guide "${connection[@]}" ''
grep -Fq 'Single visible Atespace: demo' guide.log
if no_listing=1 deny_control=1 guide "${connection[@]}" demo connect up; then exit 1; fi
grep -Fq 'No unique Atespace' guide.log
cmp configured deploy/.env
test ! -e credentials/config.json
guide "${connection[@]}" connect ''
jq -e '.atespace == "demo" and .authority == "control.example.invalid" and .tokenFile' credentials/config.json >/dev/null
grep -Fq 'Server -> Control' guide.log
grep -Fq '/internal/substrate/' guide.log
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
