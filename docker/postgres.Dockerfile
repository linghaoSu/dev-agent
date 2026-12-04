# PostgreSQL 16 (the same alpine image deploy/docker-compose.yml ran before)
# plus the pgvector extension, for the project profile's output filter
# (docs/design/project-profile-design.md §2.2.10).
#
# Same base image, same libc, same data directory layout: switching an existing
# deployment to this image is a container restart, no dump/restore or REINDEX.
# The server only uses the extension when it is available, so the stock image
# keeps working (the filter is then shown as unavailable).
#
# The tag is content-addressed by this file (see build:postgres in
# .gitlab-ci.yml and scripts/postgres-image-tag.sh): edit it and a new tag is
# built; leave it alone and CI reuses the published one.
ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/postgres:16-alpine

ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org
ARG GITHUB_RELEASE_PROXY_URL=
ARG PGVECTOR_VERSION=0.8.1

RUN set -eux; \
  sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories; \
  apk add --no-cache --virtual .pgvector-build build-base curl; \
  origin_url="https://github.com/pgvector/pgvector/archive/refs/tags/v${PGVECTOR_VERSION}.tar.gz"; \
  if [ -n "${GITHUB_RELEASE_PROXY_URL}" ]; then url="${GITHUB_RELEASE_PROXY_URL%/}/${origin_url}"; else url="$origin_url"; fi; \
  tmp="$(mktemp -d)"; \
  curl --http1.1 --fail --location --show-error --silent \
    --connect-timeout 20 --max-time 300 \
    --retry 5 --retry-all-errors --retry-delay 5 --retry-max-time 600 \
    --output "$tmp/pgvector.tar.gz" "$url"; \
  tar -xzf "$tmp/pgvector.tar.gz" --strip-components=1 -C "$tmp"; \
  cd "$tmp"; \
  # No JIT bitcode: the official image's LLVM toolchain is not installed here,
  # and pgvector does not need it. OPTFLAGS="" keeps the build portable
  # (no -march=native from the CI host).
  make OPTFLAGS="" with_llvm=no; \
  make OPTFLAGS="" with_llvm=no install; \
  cd /; \
  rm -rf "$tmp"; \
  apk del .pgvector-build; \
  test -f "/usr/local/share/postgresql/extension/vector.control"; \
  ls /usr/local/lib/postgresql/vector.so

LABEL io.dev-agent.pgvector.version="${PGVECTOR_VERSION}"
