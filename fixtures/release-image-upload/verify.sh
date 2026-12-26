#!/usr/bin/env bash
set -euo pipefail
umask 077

dir=$(mktemp -d "${RUNNER_TEMP:?}/image-upload.XXXXXXXX")
name="image-upload-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
registry_host="$name.test"
repository="$registry_host:18474/probe"
image="$repository:fixture"
trust="/usr/local/share/ca-certificates/$name.crt"
docker_certs="/etc/docker/certs.d/$registry_host:18474"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  sudo rm -f "$trust" "$docker_certs/ca.crt"
  sudo rmdir "$docker_certs" 2>/dev/null || true
  sudo sed -i "/^127[.]0[.]0[.]1 $name[.]test\$/d" /etc/hosts
  sudo update-ca-certificates >/dev/null
  rm -rf "$dir"
}
trap cleanup EXIT

skopeo --version
printf '127.0.0.1 %s\n' "$registry_host" | sudo tee -a /etc/hosts >/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 \
  -addext "subjectAltName=DNS:$registry_host,IP:127.0.0.1" -keyout "$dir/key" -out "$dir/cert" 2>/dev/null
chmod 0444 "$dir/key" "$dir/cert"
sudo install -m 0644 "$dir/cert" "$trust"
sudo mkdir -p "$docker_certs"
sudo install -m 0644 "$dir/cert" "$docker_certs/ca.crt"
sudo update-ca-certificates >/dev/null
docker run -d --name "$name" --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:18474:5000 \
  --mount "type=bind,src=$dir/cert,dst=/cert.crt,readonly" \
  --mount "type=bind,src=$dir/key,dst=/key,readonly" \
  -e REGISTRY_HTTP_TLS_CERTIFICATE=/cert.crt -e REGISTRY_HTTP_TLS_KEY=/key \
  registry:2.8.3 >/dev/null
ready=false
for attempt in {1..30}; do
  if curl --fail --silent --cacert "$dir/cert" https://127.0.0.1:18474/v2/ >/dev/null; then
    ready=true
    break
  fi
  sleep 1
done
test "$ready" = true

mkdir "$dir/context" "$dir/bin"
printf 'FROM scratch\nCOPY sample.txt /sample.txt\n' > "$dir/context/Dockerfile"
printf 'synthetic upload fixture\n' > "$dir/context/sample.txt"
docker build --network none --platform linux/amd64 -t "$image" "$dir/context"
config=$(docker image inspect --format '{{.Id}}' "$image")
export IMAGE_UPLOAD_REAL_DOCKER
IMAGE_UPLOAD_REAL_DOCKER=$(command -v docker)
export IMAGE_UPLOAD_READBACK_MARKER="$dir/readback"
export IMAGE_UPLOAD_STALL_MARKER="$dir/stall"
cat > "$dir/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
if [[ "${1:-}" == push ]]; then
  if [[ ! -e "$IMAGE_UPLOAD_STALL_MARKER" ]]; then
    touch "$IMAGE_UPLOAD_STALL_MARKER"
    exec /bin/sleep 60
  fi
  echo 'unknown blob' >&2
  exit 1
fi
if [[ "${1:-} ${2:-} ${3:-}" == 'buildx imagetools inspect' && ! -e "$IMAGE_UPLOAD_READBACK_MARKER" ]]; then
  touch "$IMAGE_UPLOAD_READBACK_MARKER"
  echo 'ERROR: manifest not found' >&2
  exit 1
fi
exec "$IMAGE_UPLOAD_REAL_DOCKER" "$@"
DOCKER
# Shorten only the first push. Use the real deadline and retry path.
cat > "$dir/bin/timeout" <<'TIMEOUT'
#!/usr/bin/env bash
set -eu
if [[ ! -e "$IMAGE_UPLOAD_STALL_MARKER" && "$4 $5" == "docker push" ]]; then
  test "$3" = 8m
  exec /usr/bin/timeout "$1" "$2" 2s "${@:4}"
fi
exec /usr/bin/timeout "$@"
TIMEOUT
printf '#!/usr/bin/env bash\nexit 0\n' > "$dir/bin/sleep"
chmod 0700 "$dir/bin/docker" "$dir/bin/sleep" "$dir/bin/timeout"
LC_ALL=C PATH="$dir/bin:$PATH" bash scripts/github-push-image.sh "$image" 2>"$dir/errors" | tee "$dir/receipt"
cat "$dir/errors" >&2
grep -Fq 'sending signal TERM' "$dir/errors"
digest=$(sed -nE 's/.*digest: (sha256:[a-f0-9]{64}) size: [0-9]+$/\1/p' "$dir/receipt")
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
PATH="$dir/bin:$PATH" bash scripts/github-inspect-image.sh "$repository@$digest"
test -e "$IMAGE_UPLOAD_READBACK_MARKER"
docker pull "$repository@$digest"
test "$(docker image inspect --format '{{.Id}}' "$repository@$digest")" = "$config"
printf 'Upload recovery round trip verified at %s\n' "$digest"
