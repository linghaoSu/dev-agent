export const browserResourceFile = "test-resources.json";
export const browserResourceLimit = 32;
export const browserResourceBytes = 8 * 1024;

export function isBrowserResourceName(name) {
  return typeof name === "string" && name.length <= 64 &&
    /^[\p{L}\p{N}]{1,24}(?:[ _-][\p{L}\p{N}]{1,24})*$/u.test(name);
}

function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.toISOString() === value;
}

export function parseBrowserResources(value) {
  if (!Array.isArray(value) || !value.length || value.length > browserResourceLimit) return;
  const names = new Set();
  for (const resource of value) {
    if (!resource || typeof resource !== "object" || Array.isArray(resource) ||
        Object.keys(resource).some(key => !["name", "createdAt", "cleanedAt"].includes(key))) return;
    const { name, createdAt, cleanedAt } = resource;
    if (!isBrowserResourceName(name) || names.has(name) || !timestamp(createdAt) ||
        (cleanedAt !== undefined && (!timestamp(cleanedAt) || cleanedAt < createdAt))) return;
    names.add(name);
  }
  return value;
}
