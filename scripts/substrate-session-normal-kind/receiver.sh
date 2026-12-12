#!/bin/sh
set -eu

test "$GITHUB_ACTIONS" = true
test -n "$SMOKE_NONCE"
umask 077
cat /run/session-proof-api/ca.pem /run/session-proof-trust/ca.pem > /tmp/session-proof-trust.pem
export NODE_EXTRA_CA_CERTS=/tmp/session-proof-trust.pem
for attempt in $(seq 1 75); do
  if node -e 'const conn=require("node:net").connect(5432,"127.0.0.1");
    conn.once("connect",()=>conn.end()); conn.once("error",()=>process.exit(1));'; then break; fi
  sleep 1
done
pnpm --filter @ci-agent/server exec prisma migrate deploy --schema prisma/schema.prisma
pnpm exec tsx scripts/substrate-session-normal-kind/driver.mts
test -s /proof/substrate-session-normal-kind.json
# Keep the receiver alive until the hosted workflow copies the result from its private volume.
exec sleep 900
