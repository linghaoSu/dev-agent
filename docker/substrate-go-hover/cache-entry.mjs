import { prepareCacheVolume } from "./hover-cache-entry.mjs";

const volume = "/run/ci-agent-go-cache";
await prepareCacheVolume(process.env.CI_AGENT_GO_CACHE === volume ? volume : undefined);
await import("./actor.mjs");
