import { existsSync } from "node:fs";
import { BlockList, isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";

function integer(ip: string): number {
  return ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
}

function privateRange(cidr: string) {
  const pair = /^([\d.]+)\/([1-9]|[12]\d|3[0-2])$/.exec(cidr);
  if (!pair || !isIPv4(pair[1]) || pair[0] !== cidr) return;
  const [, ip, length] = pair;
  const minimum = ip.startsWith("10.") ? 8 : ip.startsWith("192.168.") ? 16
    : /^172\.(?:1[6-9]|2\d|3[01])\./.test(ip) ? 12 : 33;
  if (Number(length) < minimum) return;
  const size = 2 ** (32 - Number(length));
  const base = integer(ip);
  if (base % size === 0) return { base, size };
}

export function validTestCidr(cidr: string): boolean {
  return Boolean(privateRange(cidr));
}

// Only ordinary unicast addresses. Exclude local, link-local, shared address
// space (including metadata), special, documentation and multicast ranges.
const protectedIps = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) protectedIps.addSubnet(address, bits);
protectedIps.addAddress("168.63.129.16"); // Azure platform virtual address
const container = existsSync("/.dockerenv");

export function permittedTestIp(ip: string, cidrs: readonly string[] | undefined, excluded: readonly string[]): boolean {
  if (!isIPv4(ip) || protectedIps.check(ip) || excluded.includes(ip)) return false;
  const n = integer(ip);
  const addresses = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []);
  if (addresses.some(entry => {
    if (entry.address === ip) return true;
    if (!container || entry.family !== "IPv4") return false;
    // Never route through the server's directly attached Docker networks.
    const mask = integer(entry.netmask);
    return (integer(entry.address) & mask) === (n & mask);
  })) return false;
  // Omission enables project approval. An explicit ceiling (even []) stays binding.
  if (cidrs === undefined) return true;
  return cidrs.some(cidr => {
    const range = privateRange(cidr);
    if (!range) return false;
    const offset = n - range.base;
    return range.size <= 2 ? offset >= 0 && offset < range.size : offset > 0 && offset < range.size - 1;
  });
}
