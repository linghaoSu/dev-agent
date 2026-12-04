/**
 * Default commit identity for agent writes. Kept out of `config.ts` because the
 * AX workspace command (bundled into the AX runner image from
 * `apps/server/src` alone) needs only these, not the server's configuration
 * and the workspace packages it imports.
 */
export const DEFAULT_AGENT_GIT_USER_NAME = "dev-agent-bot";
export const DEFAULT_AGENT_GIT_USER_EMAIL = "dev-agent@users.noreply.github.com";
