FROM node:26-bookworm-slim
WORKDIR /source
COPY . .
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@10.33.4 \
    && pnpm install --frozen-lockfile \
    && pnpm --filter @ci-agent/server prisma:generate
CMD ["pnpm", "exec", "tsx", "scripts/substrate-profile-reference-kind/receiver.mts"]
