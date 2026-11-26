import dns from "node:dns/promises";
import net from "node:net";
import ipaddr from "ipaddr.js";

export class SSRFError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SSRFError";
  }
}

/**
 * Checks if an IPv4 address falls into private, loopback, link-local, or reserved ranges.
 */
function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => isNaN(p) || p < 0 || p > 255)) {
    return true; // Malformed IP treated as unsafe
  }

  const [a, b] = parts;

  // 0.0.0.0/8 (Current network)
  if (a === 0) return true;

  // 10.0.0.0/8 (Private)
  if (a === 10) return true;

  // 100.64.0.0/10 (Shared address / CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true;

  // 127.0.0.0/8 (Loopback)
  if (a === 127) return true;

  // 169.254.0.0/16 (Link-local / AWS / Cloud Metadata 169.254.169.254)
  if (a === 169 && b === 254) return true;

  // 172.16.0.0/12 (Private)
  if (a === 172 && b >= 16 && b <= 31) return true;

  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && parts[2] === 0) return true;

  // 192.0.2.0/24 (Documentation)
  if (a === 192 && b === 0 && parts[2] === 2) return true;

  // 192.168.0.0/16 (Private LAN)
  if (a === 192 && b === 168) return true;

  // 198.18.0.0/15 (Benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;

  // 198.51.100.0/24 (Documentation)
  if (a === 198 && b === 51 && parts[2] === 100) return true;

  // 203.0.113.0/24 (Documentation)
  if (a === 203 && b === 0 && parts[2] === 113) return true;

  // 224.0.0.0/4 (Multicast)
  if (a >= 224 && a <= 239) return true;

  // 240.0.0.0/4 (Reserved)
  if (a >= 240) return true;

  return false;
}

/**
 * Checks if an IPv6 address falls into any IANA special-purpose range.
 * Uses ipaddr.js for robust parsing and range matching.
 */
function isPrivateIPv6(ip: string): boolean {
  try {
    const addr = ipaddr.parse(ip);
    if (addr.kind() !== "ipv6") return false;
    // toNormalizedString so we always have full colon-hex form
    const normalized = addr.toNormalizedString();

    // Check using ipaddr.js range matching
    const BLOCKED_RANGES = [
      "loopback",          // ::1
      "unspecified",       // ::
      "uniqueLocal",       // fc00::/7
      "linkLocal",         // fe80::/10
      "multicast",         // ff00::/8
      "ipv4Mapped",        // ::ffff:0:0/96 — handled below
      "rfc6145",           // ::ffff:0:0:0/96 (IPv4-translated)
      "rfc6052",           // 64:ff9b::/96 (NAT64)
      "6to4",              // 2002::/16
      "teredo",            // 2001::/32
    ] as const;

    for (const range of BLOCKED_RANGES) {
      if ((addr as any).range() === range) return true;
    }

    // ipv4Mapped: ::ffff:<ipv4> — check the embedded IPv4 part
    if (normalized.startsWith("::ffff:")) {
      const hex = normalized.slice(7).replace(/:/g, "");
      if (hex.length === 8) {
        const ipv4 = `${parseInt(hex.slice(0, 2), 16)}.${parseInt(hex.slice(2, 4), 16)}.${parseInt(hex.slice(4, 6), 16)}.${parseInt(hex.slice(6, 8), 16)}`;
        return isPrivateIPv4(ipv4);
      }
      // dotted-decimal form ::ffff:192.168.1.1
      const dottedMatch = normalized.slice(7).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      if (dottedMatch) return isPrivateIPv4(normalized.slice(7));
    }

    // Discard prefix (100::/64) and Documentation prefix (2001:db8::/32)
    if (
      addr.match(ipaddr.parseCIDR("100::/64")) ||
      addr.match(ipaddr.parseCIDR("2001:db8::/32"))
    ) {
      return true;
    }

    return false;
  } catch {
    return true; // Unparseable IPv6 treated as unsafe
  }
}

/**
 * Validates a target URL against SSRF attacks.
 * Verifies protocol is http/https and resolves all DNS records to ensure no internal/private IP is targeted.
 */
export async function validateTargetUrl(rawUrl: string): Promise<URL> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new SSRFError("Malformed or invalid URL format.");
  }

  // 1. Enforce strict protocol whitelist
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new SSRFError(`Forbidden protocol '${parsedUrl.protocol}'. Only 'http:' and 'https:' are permitted.`);
  }

  // 2. Reject credentials in URL (e.g., http://user:pass@host)
  if (parsedUrl.username || parsedUrl.password) {
    throw new SSRFError("URLs containing user authentication credentials are not permitted.");
  }

  // Strip RFC-6874 brackets from IPv6 literals (e.g. [::1] -> ::1)
  const rawHostname = parsedUrl.hostname;
  const hostname = (rawHostname.startsWith("[") && rawHostname.endsWith("]")
    ? rawHostname.slice(1, -1)
    : rawHostname
  ).toLowerCase();

  // 3. Reject immediate obvious localhost/internal hostnames
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new SSRFError(`Access to local/internal domain '${hostname}' is prohibited.`);
  }

  // 4. If hostname is directly an IP address (check both IPv4 and IPv6 literal)
  if (net.isIPv4(hostname)) {
    if (isPrivateIPv4(hostname)) {
      throw new SSRFError(`Direct access to private IPv4 address '${hostname}' is prohibited.`);
    }
    return parsedUrl;
  }
  if (net.isIPv6(hostname)) {
    if (isPrivateIPv6(hostname)) {
      throw new SSRFError(`Direct access to private IPv6 address '${hostname}' is prohibited.`);
    }
    return parsedUrl;
  }
  // Also try ipaddr.js to catch unusual formats (hex-encoded IPv4-mapped, etc.)
  try {
    const addr = ipaddr.parse(hostname);
    if (addr.kind() === "ipv4" && isPrivateIPv4(addr.toString())) {
      throw new SSRFError(`Direct access to private IPv4 address '${hostname}' is prohibited.`);
    }
    if (addr.kind() === "ipv6" && isPrivateIPv6(addr.toNormalizedString())) {
      throw new SSRFError(`Direct access to private IPv6 address '${hostname}' is prohibited.`);
    }
    // It parsed as an IP — no need to do DNS
    return parsedUrl;
  } catch (e) {
    if (e instanceof SSRFError) throw e;
    // Not an IP literal — fall through to DNS resolution
  }

  // 5. Resolve DNS records and verify every returned address
  try {
    const records = await dns.lookup(hostname, { all: true });

    if (!records || records.length === 0) {
      throw new SSRFError(`Unable to resolve DNS records for hostname '${hostname}'.`);
    }

    for (const record of records) {
      if (record.family === 4 && isPrivateIPv4(record.address)) {
        throw new SSRFError(
          `Domain '${hostname}' resolved to restricted private IP (${record.address}). Access is blocked.`
        );
      }
      if (record.family === 6 && isPrivateIPv6(record.address)) {
        throw new SSRFError(
          `Domain '${hostname}' resolved to restricted IPv6 address (${record.address}). Access is blocked.`
        );
      }
    }
  } catch (err: any) {
    if (err instanceof SSRFError) throw err;
    throw new SSRFError(`DNS lookup failed for '${hostname}': ${err.message}`);
  }

  return parsedUrl;
}
