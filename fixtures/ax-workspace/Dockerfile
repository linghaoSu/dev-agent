FROM node:26-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
COPY --chown=node:node . /fixture/
USER node
ENTRYPOINT ["node", "/fixture/guest.mjs"]
