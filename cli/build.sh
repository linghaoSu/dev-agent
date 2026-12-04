#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
release_version=${CI_AGENT_VERSION:-0.1.0}
if ! printf '%s\n' "$release_version" | LC_ALL=C awk '
  length($0) > 64 || $0 !~ /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/ { exit 1 }
  END { if (NR != 1) exit 1 }
'; then
  printf '%s\n' 'CI_AGENT_VERSION must be a safe semantic version of at most 64 characters.' >&2
  exit 1
fi
export GOTOOLCHAIN=local
if [ "$(go env GOVERSION)" != 'go1.25.0' ]; then
  printf '%s\n' 'Build requires Go 1.25.0; toolchain downloads are disabled.' >&2
  exit 1
fi
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    printf '%s\n' 'sha256sum or shasum is required.' >&2
    return 1
  fi
}
cd "$script_dir"
# CI runs the tests in validate:cli and sets CI_AGENT_SKIP_TESTS=1 here, so the
# release build does not run them a second time. Local builds keep them.
if [ "${CI_AGENT_SKIP_TESTS:-}" != 1 ]; then
  go test ./...
fi
# A failed build must not leave an older VERSION pointing at missing files.
rm -f "$script_dir/dist/VERSION"
release_dir="$script_dir/dist/releases/$release_version"
mkdir -p "$release_dir"
work_dir=$(mktemp -d "$script_dir/dist/.build.XXXXXX")
trap 'rm -rf "$work_dir"' 0
trap 'exit 1' HUP INT TERM
: > "$release_dir/SHA256SUMS"
for target in darwin_arm64 darwin_amd64 linux_amd64 linux_arm64; do
  target_os=${target%_*}
  target_arch=${target#*_}
  CGO_ENABLED=0 GOOS="$target_os" GOARCH="$target_arch" go build \
    -buildvcs=false -trimpath -ldflags "-s -w -buildid= -X main.version=$release_version" \
    -o "$work_dir/ci-agent" .
  filename="ci-agent_${release_version}_${target}.tar.gz"
  go run -buildvcs=false ./cmd/package-release "$work_dir/ci-agent" "$release_dir/$filename"
  checksum=$(sha256_file "$release_dir/$filename")
  printf '%s  %s\n' "$checksum" "$filename" >> "$release_dir/SHA256SUMS"
done
# The installer is version independent: it reads dist/VERSION from the same
# server at install time, so a copy saved from an older web image keeps
# working after a newer image replaces the release directory.
cp "$script_dir/install.sh" "$release_dir/install.sh"
chmod 755 "$release_dir/install.sh"
cp "$release_dir/install.sh" "$script_dir/dist/install.sh"
checksum=$(sha256_file "$release_dir/install.sh")
printf '%s  %s\n' "$checksum" install.sh >> "$release_dir/SHA256SUMS"
# Written last: its presence is what marks a complete build (docker/web.Dockerfile
# and the console read it to decide whether the CLI can be offered).
printf '%s\n' "$release_version" > "$script_dir/dist/VERSION"
printf '%s\n' "Built darwin/arm64, darwin/amd64, linux/amd64 and linux/arm64 packages in $release_dir"
