#!/bin/sh
set -eu

for attempt in $(seq 1 75); do
  if node -e 'const conn=require("node:net").connect(5432,"127.0.0.1");
    conn.once("connect",()=>conn.end()); conn.once("error",()=>process.exit(1));'; then break; fi
  sleep 1
done
pnpm --filter @ci-agent/server exec prisma migrate deploy --schema prisma/schema.prisma
exec pnpm exec tsx scripts/substrate-session-sealed-kind/receiver.mts
