import { prepareCacheVolume } from "./hover-cache-entry.mjs";

const volume = "/run/ci-agent-vue-cache";
await prepareCacheVolume(process.env.CI_AGENT_VUE_CACHE === volume ? volume : undefined);
await import("./actor.mjs");
