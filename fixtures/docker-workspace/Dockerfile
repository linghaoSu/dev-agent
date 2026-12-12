FROM node:26-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends git util-linux && rm -rf /var/lib/apt/lists/*
COPY --chmod=755 lifecycle-process.mjs interactive-child.mjs /fixture/
