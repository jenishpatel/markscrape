import dns from "node:dns/promises";
import net from "node:net";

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
 * Checks if an IPv6 address falls into private, loopback, or link-local ranges.
 */
function isPrivateIPv6(ip: string): boolean {
  const normalized = ip.toLowerCase();

  // Loopback ::1
  if (normalized === "::1" || normalized === "0000:0000:0000:0000:0000:0000:0000:0001") {
    return true;
  }

  // Unspecified ::
  if (normalized === "::" || normalized === "0000:0000:0000:0000:0000:0000:0000:0000") {
    return true;
  }

  // Unique local addresses (fc00::/7) -> starts with fc or fd
  if (/^f[cd][0-9a-f]{2}:/i.test(normalized)) {
    return true;
  }

  // Link-local unicast (fe80::/10) -> starts with fe8, fe9, fea, feb
  if (/^fe[89ab][0-9a-f]:/i.test(normalized)) {
    return true;
  }

  // Multicast (ff00::/8)
  if (/^ff[0-9a-f]{2}:/i.test(normalized)) {
    return true;
  }

  // IPv4-mapped IPv6 (::ffff:192.168.1.1)
  if (normalized.startsWith("::ffff:")) {
    const ipv4Part = normalized.slice(7);
    if (net.isIPv4(ipv4Part)) {
      return isPrivateIPv4(ipv4Part);
    }
  }

  return false;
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

  const hostname = parsedUrl.hostname.toLowerCase();

  // 3. Reject immediate obvious localhost/internal hostnames
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new SSRFError(`Access to local/internal domain '${hostname}' is prohibited.`);
  }

  // 4. If hostname is directly an IP address
  if (net.isIP(hostname)) {
    if (net.isIPv4(hostname) && isPrivateIPv4(hostname)) {
      throw new SSRFError(`Direct access to private IPv4 address '${hostname}' is prohibited.`);
    }
    if (net.isIPv6(hostname) && isPrivateIPv6(hostname)) {
      throw new SSRFError(`Direct access to private IPv6 address '${hostname}' is prohibited.`);
    }
    return parsedUrl;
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
