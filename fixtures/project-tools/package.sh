#!/usr/bin/env bash
# Synthetic linter with an actual dynamic library and system configuration.
set -euo pipefail
root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
mkdir -p "$root"/{DEBIAN,etc,usr/local/{bin,lib}}
cat > "$root/DEBIAN/control" <<'CONTROL'
Package: fixture-lint
Version: 1.0
Architecture: amd64
Maintainer: Fixture <fixture@example.invalid>
Description: Project tool integration fixture
CONTROL
echo enabled > "$root/etc/fixture-lint.conf"
echo 'const char *release(void) { return "1.0"; }' |
  cc -fPIC -shared -x c - -o "$root/usr/local/lib/libfixture.so"
cc -o "$root/usr/local/bin/golangci-lint" -L"$root/usr/local/lib" -Wl,-rpath,/usr/local/lib -x c - -lfixture <<'C'
#include <stdio.h>
#include <string.h>
extern const char *release(void);
int main(int argc, char **argv) {
  char line[256];
  FILE *config = fopen("/etc/fixture-lint.conf", "r");
  if (!config || !fgets(line, sizeof line, config) || strcmp(line, "enabled\n")) return 2;
  if (argc == 2 && !strcmp(argv[1], "version")) {
    puts(release());
    return 0;
  }
  FILE *source = fopen("main.go", "r");
  while (source && fgets(line, sizeof line, source)) {
    if (strstr(line, "return 2")) {
      puts("main.go ok");
      return 0;
    }
  }
  fputs("main.go: expected return 2\n", stderr);
  return 1;
}
C
dpkg-deb --build --root-owner-group "$root" "${1:?output file}"
