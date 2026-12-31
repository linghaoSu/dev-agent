FROM node:26-bookworm
RUN npm install -g t3@0.1.18 @openai/codex@0.180.0 && t3 --version && codex --version
RUN mkdir /workspace && chown node:node /workspace
USER node
WORKDIR /workspace
RUN git init -b main && git -c user.name=Fixture -c user.email=bot@example.invalid commit --allow-empty -m fixture
CMD ["sleep", "infinity"]
