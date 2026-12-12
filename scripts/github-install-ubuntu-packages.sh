#!/usr/bin/env bash
set -euo pipefail

# On GitHub's ubuntu-24.04 runners, unrelated vendor repositories can fail
# during update. Use the runner's signed Ubuntu sources for both commands.
sources=/etc/apt/sources.list.d/ubuntu.sources
if [[ ! -s "$sources" ]]; then
  echo "Missing Ubuntu package sources at $sources" >&2
  exit 1
fi
empty_dir=$(mktemp -d)
trap 'rmdir "$empty_dir"' EXIT
options=(-o "Dir::Etc::sourcelist=$sources" -o "Dir::Etc::sourceparts=$empty_dir")
sudo apt-get "${options[@]}" --no-list-cleanup update
sudo apt-get "${options[@]}" install -y "$@"
