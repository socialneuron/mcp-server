/**
 * SSRF Protection for the MCP Server (Node.js)
 *
 * Kept behaviourally aligned with the hosted URL-validation boundary.
 *
 * Validates URLs to prevent Server-Side Request Forgery attacks by blocking:
 * - Private IP ranges (RFC 1918)
 * - Localhost and loopback addresses
 * - Link-local addresses
 * - Cloud metadata endpoints
 * - Non-HTTP(S) protocols
 * - Dangerous port numbers
 * - URLs with embedded credentials
 */

import { promises as dnsPromises } from 'node:dns';

// Shared pure-classifier contract. These tables and the exported classifiers
// below are held in lockstep with the platform's other SSRF guards by an
// upstream parity test; transport-level validation APIs remain runtime-specific.
export const BLOCKED_IPV4_RANGES: Array<{ cidr: string; label: string }> = [
  { cidr: '0.0.0.0/8', label: 'this-network' },
  { cidr: '10.0.0.0/8', label: 'rfc1918' },
  { cidr: '100.64.0.0/10', label: 'cgnat-rfc6598' },
  { cidr: '127.0.0.0/8', label: 'loopback' },
  { cidr: '169.254.0.0/16', label: 'link-local' },
  { cidr: '172.16.0.0/12', label: 'rfc1918' },
  { cidr: '192.168.0.0/16', label: 'rfc1918' },
  { cidr: '224.0.0.0/4', label: 'multicast' },
  { cidr: '240.0.0.0/4', label: 'reserved' },
];

export const BLOCKED_IPV6_PREFIXES: Array<{ prefix: string; label: string }> = [
  { prefix: '::1/128', label: 'loopback' },
  { prefix: '::/128', label: 'unspecified' },
  { prefix: 'fe80::/10', label: 'link-local' },
  { prefix: 'fc00::/7', label: 'unique-local' },
];

// Private and reserved IP ranges that should be blocked
const BLOCKED_IP_PATTERNS: RegExp[] = [
  // IPv4 localhost/loopback
  /^127\./,
  /^0\./,
  // IPv4 private ranges (RFC 1918)
  /^10\./,
  /^172\.(1[6-9]|2[0-9]|3[0-1])\./,
  /^192\.168\./,
  // IPv4 link-local
  /^169\.254\./,
  // Cloud metadata endpoint (AWS, GCP, Azure)
  /^169\.254\.169\.254$/,
  // Shared address space (RFC 6598)
  /^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./,
  // Multicast and reserved ranges, including broadcast
  /^(22[4-9]|23[0-9])\./,
  /^(24[0-9]|25[0-5])\./,
];

const BLOCKED_IPV6_PATTERNS: RegExp[] = [
  /^::1$/i, // loopback
  /^::$/i, // unspecified
  /^fe[89ab][0-9a-f]:/i, // link-local fe80::/10
  /^fc/i, // unique local fc00::/7
  /^fd/i, // unique local fc00::/7
];

// Hostnames that should be blocked
const BLOCKED_HOSTNAMES: string[] = [
  'localhost',
  'localhost.localdomain',
  'local',
  '127.0.0.1',
  '0.0.0.0',
  '[::1]',
  '[::ffff:127.0.0.1]',
  // Cloud metadata endpoints
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
];

const ALLOWED_PROTOCOLS = ['http:', 'https:'];

// Common internal service ports that should not be accessible via SSRF
const BLOCKED_PORTS = [22, 23, 25, 110, 143, 445, 3306, 5432, 6379, 27017, 11211];

export interface SSRFValidationResult {
  isValid: boolean;
  error?: string;
  sanitizedUrl?: string;
  /** The IP address the hostname resolved to (for DNS-pinning). */
  resolvedIP?: string;
}

export function isPrivateIPv4(ip: string): boolean {
  const rawParts = ip.split('.');
  if (rawParts.length !== 4 || rawParts.some(part => !/^\d{1,3}$/.test(part))) {
    return true;
  }
  const parts = rawParts.map(part => parseInt(part, 10));
  if (parts.some(part => part > 255)) return true;
  const normalized = parts.join('.');
  return BLOCKED_IP_PATTERNS.some(pattern => pattern.test(normalized));
}

function decodeIPv4MappedTail(mapped: string): string | null {
  if (mapped.includes('.')) {
    return /^(\d{1,3}\.){3}\d{1,3}$/.test(mapped) ? mapped : null;
  }
  const match = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!match) return null;
  const high = parseInt(match[1], 16);
  const low = parseInt(match[2], 16);
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

export function isPrivateIPv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (BLOCKED_IPV6_PATTERNS.some(pattern => pattern.test(normalized))) return true;
  if (normalized.startsWith('::ffff:')) {
    const mapped = decodeIPv4MappedTail(normalized.slice(7));
    if (mapped) return isPrivateIPv4(mapped);
  }
  return false;
}

function isBlockedIP(ip: string): boolean {
  const normalized = ip.replace(/^\[/, '').replace(/\]$/, '');
  return normalized.includes(':') ? isPrivateIPv6(normalized) : isPrivateIPv4(normalized);
}

function isBlockedHostname(hostname: string): boolean {
  return BLOCKED_HOSTNAMES.includes(hostname.toLowerCase());
}

function isIPAddress(hostname: string): boolean {
  const ipv4Pattern = /^(\d{1,3}\.){3}\d{1,3}$/;
  const ipv6Pattern = /^\[?[a-fA-F0-9:]+\]?$/;
  return ipv4Pattern.test(hostname) || ipv6Pattern.test(hostname);
}

/**
 * Full async SSRF validation including DNS rebinding checks and port blocking.
 */
export async function validateUrlForSSRF(urlString: string): Promise<SSRFValidationResult> {
  try {
    const url = new URL(urlString);

    // 1. Check protocol
    if (!ALLOWED_PROTOCOLS.includes(url.protocol)) {
      return {
        isValid: false,
        error: `Invalid protocol: ${url.protocol}. Only HTTP and HTTPS are allowed.`,
      };
    }

    // 2. Block embedded credentials
    if (url.username || url.password) {
      return {
        isValid: false,
        error: 'URLs with embedded credentials are not allowed.',
      };
    }

    // 3. Check hostname
    const hostname = url.hostname.toLowerCase();

    if (isBlockedHostname(hostname)) {
      return {
        isValid: false,
        error: 'Access to internal/localhost addresses is not allowed.',
      };
    }

    if (isIPAddress(hostname) && isBlockedIP(hostname)) {
      return {
        isValid: false,
        error: 'Access to private/internal IP addresses is not allowed.',
      };
    }

    // 4. Check port
    const port = url.port ? parseInt(url.port, 10) : url.protocol === 'https:' ? 443 : 80;
    if (BLOCKED_PORTS.includes(port)) {
      return {
        isValid: false,
        error: `Access to port ${port} is not allowed.`,
      };
    }

    // 5. DNS resolution check (prevents DNS rebinding attacks)
    let resolvedIP: string | undefined;
    if (!isIPAddress(hostname)) {
      try {
        const resolver = new dnsPromises.Resolver();

        // Resolve both A and AAAA records to cover IPv4 and IPv6
        const resolvedIPs: string[] = [];
        try {
          const aRecords = await resolver.resolve4(hostname);
          resolvedIPs.push(...aRecords);
        } catch {
          // Ignore A lookup failures; host may be IPv6-only.
        }
        try {
          const aaaaRecords = await resolver.resolve6(hostname);
          resolvedIPs.push(...aaaaRecords);
        } catch {
          // Ignore AAAA lookup failures; host may be IPv4-only.
        }

        if (resolvedIPs.length === 0) {
          return {
            isValid: false,
            error: 'DNS resolution failed: hostname did not resolve to any address.',
          };
        }

        for (const ip of resolvedIPs) {
          if (isBlockedIP(ip)) {
            return {
              isValid: false,
              error: 'Hostname resolves to a private/internal IP address.',
            };
          }
        }

        // Use the first resolved IP for DNS pinning
        resolvedIP = resolvedIPs[0];
      } catch {
        // Fail-closed: if DNS resolution itself throws, block the request.
        return {
          isValid: false,
          error: 'DNS resolution failed. Cannot verify hostname safety.',
        };
      }
    }

    return { isValid: true, sanitizedUrl: url.toString(), resolvedIP };
  } catch (error) {
    return {
      isValid: false,
      error: `Invalid URL format: ${error instanceof Error ? error.message : 'Unknown error'}`,
    };
  }
}

/**
 * Quick synchronous check for basic SSRF patterns.
 * Use this for fast pre-validation before heavier async checks.
 */
export function quickSSRFCheck(urlString: string): SSRFValidationResult {
  try {
    const url = new URL(urlString);

    if (!ALLOWED_PROTOCOLS.includes(url.protocol)) {
      return { isValid: false, error: `Invalid protocol: ${url.protocol}` };
    }

    if (url.username || url.password) {
      return { isValid: false, error: 'URLs with credentials not allowed' };
    }

    const hostname = url.hostname.toLowerCase();
    if (isBlockedHostname(hostname) || (isIPAddress(hostname) && isBlockedIP(hostname))) {
      return { isValid: false, error: 'Access to internal addresses not allowed' };
    }

    return { isValid: true, sanitizedUrl: url.toString() };
  } catch {
    return { isValid: false, error: 'Invalid URL format' };
  }
}
