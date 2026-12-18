import { isIP } from "node:net";

/**
 * Client address from the trusted ingress header: the last hop, which the proxy appended, never
 * the leftmost value a client can forge (RND 6.8). Returns `undefined` when absent or invalid.
 */
export function clientIpFromHeader(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const hops = value.split(",");
  const last = hops[hops.length - 1]?.trim();
  if (!last) return undefined;
  const unbracketed = last.replace(/^\[(.*)\]$/, "$1");
  return isIP(unbracketed) === 0 ? undefined : unbracketed;
}

function expandIpv6(ip: string): string[] | undefined {
  const [head = "", tail] = ip.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  if (tail === undefined && left.length !== 8) return undefined;
  const fill = 8 - left.length - right.length;
  if (fill < 0) return undefined;
  return [...left, ...Array.from({ length: fill }, () => "0"), ...right];
}

/**
 * Rate-limit key for an address. IPv6 clients can rotate inside their /64, so they are keyed by
 * the /64 prefix (QA #32). IPv4-mapped IPv6 addresses are keyed as IPv4.
 */
export function ipRateLimitKey(ip: string): string {
  if (isIP(ip) === 4) return `v4:${ip}`;
  const canonical = new URL(`http://[${ip.split("%")[0]}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (mapped?.[1] && mapped[2]) {
    const octets = [mapped[1], mapped[2]].flatMap((word) => {
      const n = Number.parseInt(word, 16);
      return [n >> 8, n & 255];
    });
    return `v4:${octets.join(".")}`;
  }
  const groups = expandIpv6(canonical);
  if (!groups) return `raw:${ip}`;
  return `v6:${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}
