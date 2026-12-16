import { isIP } from "node:net";
import { permittedTestIp } from "./project-test-ip.ts";
import type { PrismaClient } from "@prisma/client";

export type ProjectTestEgressDb = Pick<PrismaClient, "projectTestEgress" | "$transaction">;

const reserved = [
  "localhost", "local", "internal", "svc", "home.arpa", "metadata.google", "metadata.azure",
  "localtest.me", "lvh.me", "api.openai.com", "chatgpt.com", "registry.npmjs.org",
];

// Only the unambiguous dotted RFC1918 form of these wildcard DNS services.
// DNS ownership and resolution still require the platform administrator's trust.
function embeddedAddress(host: string): string | undefined {
  if (!/(^|\.)(nip|sslip)\.io$/.test(host)) return undefined;
  const match = /^(?:[a-z][a-z-]*\.)*(\d+\.\d+\.\d+\.\d+)\.(?:nip|sslip)\.io$/.exec(host);
  if (!match || isIP(match[1]) !== 4 || !/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(match[1])) return "";
  return match[1];
}

function covers(pattern: string, host: string): boolean {
  return pattern === host || (pattern.startsWith("*.") && host.includes(".") &&
    host.slice(host.indexOf(".") + 1) === pattern.slice(2));
}

function port(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

export function parseTestEgressOrigins(input: unknown, reservedHosts: readonly string[] = [],
  cidrs: readonly string[] = []): string[] | undefined {
  if (!Array.isArray(input) || input.length > 8) return undefined;
  const result = new Map<string, { hostname: string; port: string }>();
  const blocked = [...reserved, ...reservedHosts.map((host) => host.toLowerCase().replace(/\.$/, ""))];
  for (const value of input) {
    if (typeof value !== "string" || value.length > 268 || value.trim() !== value) return undefined;
    const raw = value.startsWith("*.") ? "https://" + value : value;
    const match = /^https?:\/\/(\*\.)?([a-z0-9.-]+)(?::(\*|[1-9][0-9]{0,4}))?\/?$/i.exec(raw);
    if (!match) return undefined;
    const host = match[2].toLowerCase();
    const pattern = (match[1] ?? "") + host;
    const labels = host.split(".");
    if (isIP(host) && (match[1] || match[3] === "*" || !permittedTestIp(host, cidrs, blocked))) return undefined;
    if (pattern.length > 253 || labels.length < 2 ||
        labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) ||
          ["metadata", "kubernetes", "localhost"].includes(label))) return undefined;
    const address = embeddedAddress(host);
    if (address === "" || (match[1] && address) ||
        blocked.some((name) => covers(pattern, name) || covers(name, host) || host.endsWith("." + name) ||
          (host === embeddedAddress(name)) || (address && (address === name || address === embeddedAddress(name))))) return undefined;
    const all = match[3] === "*";
    const url = URL.parse(all ? raw.replace(/:\*\/?$/, "") : raw);
    if (!url || url.hostname !== pattern) return undefined;
    const origin = all ? url.origin + ":*" : url.origin;
    const destinationPort = all ? "*" : port(url);
    if (result.has(origin)) continue;
    // An ambiguous transport at one destination port cannot be installed.
    for (const other of result.values()) {
      if (!covers(pattern, other.hostname) && !covers(other.hostname, pattern)) continue;
      if (all || other.port === "*" || destinationPort === other.port) return undefined;
    }
    result.set(origin, { hostname: pattern, port: destinationPort });
  }
  return [...result.keys()];
}

export async function readProjectTestEgress(
  db: Pick<PrismaClient, "projectTestEgress">,
  projectId: number,
): Promise<string[]> {
  const row = await db.projectTestEgress.findUnique({ where: { projectId }, select: { origins: true } });
  return row?.origins ?? [];
}
