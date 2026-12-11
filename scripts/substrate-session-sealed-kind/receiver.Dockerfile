FROM node:26-alpine
WORKDIR /source
COPY . .
RUN apk add --no-cache git \
    && npm install --global pnpm@10.33.4 \
    && pnpm install --frozen-lockfile \
    && pnpm --filter @ci-agent/server prisma:generate
CMD ["sh", "scripts/substrate-session-sealed-kind/receiver.sh"]
