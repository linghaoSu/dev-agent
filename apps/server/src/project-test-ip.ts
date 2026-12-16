import { isIPv4 } from "node:net";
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

export function permittedTestIp(ip: string, cidrs: readonly string[], excluded: readonly string[]): boolean {
  if (!isIPv4(ip) || excluded.includes(ip) || !cidrs.length) return false;
  const n = integer(ip);
  const addresses = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []);
  if (addresses.some((entry) => entry.address === ip)) return false;
  return cidrs.some(cidr => {
    const range = privateRange(cidr);
    if (!range) return false;
    const offset = n - range.base;
    return range.size <= 2 ? offset >= 0 && offset < range.size : offset > 0 && offset < range.size - 1;
  });
}
